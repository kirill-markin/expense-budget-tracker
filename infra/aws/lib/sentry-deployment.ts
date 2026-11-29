import type { DockerImageAssetOptions } from "aws-cdk-lib/aws-ecr-assets";
import { parseSentryConfig } from "@expense-budget-tracker/sentry-policy";

type SentryImageOptions = Pick<DockerImageAssetOptions, "buildArgs" | "buildSecrets">;
type SentryProjectDeployment = Readonly<{
  runtime: Readonly<Record<string, string>>;
  image: SentryImageOptions;
}>;

export type SentryDeployment = Readonly<{
  web: SentryProjectDeployment;
  backend: SentryProjectDeployment;
  lambdaRuntime: Readonly<Record<string, string>>;
}>;

function projectEndpoint(dsn: string): string {
  const { origin, pathname } = new URL(dsn);
  return origin + pathname;
}

export function readSentryDeployment(env: NodeJS.ProcessEnv): SentryDeployment {
  const web = readProjectDeployment(env, "SENTRY_WEB_DSN", "SENTRY_WEB_PROJECT");
  const backend = readProjectDeployment(env, "SENTRY_BACKEND_DSN", "SENTRY_BACKEND_PROJECT");
  const webDsn = web.runtime.SENTRY_DSN;
  const backendDsn = backend.runtime.SENTRY_DSN;
  if (webDsn && backendDsn && projectEndpoint(webDsn) === projectEndpoint(backendDsn)) {
    throw new Error("SENTRY_WEB_DSN and SENTRY_BACKEND_DSN must point to distinct Sentry projects.");
  }
  const { SENTRY_RELEASE: _release, ...lambdaRuntime } = backend.runtime;
  return { web, backend, lambdaRuntime };
}

export function verifySentryReleaseProjects(env: NodeJS.ProcessEnv, release: unknown): void {
  if (typeof release !== "object" || release === null || !("version" in release) ||
      release.version !== env.SENTRY_RELEASE || !("projects" in release) || !Array.isArray(release.projects)) {
    throw new Error("Sentry did not return the expected release and project list.");
  }

  const { web, backend } = readSentryDeployment(env);
  const projects = [
    { name: "SENTRY_WEB_DSN", dsn: web.runtime.SENTRY_DSN, slug: env.SENTRY_WEB_PROJECT?.trim() },
    { name: "SENTRY_BACKEND_DSN", dsn: backend.runtime.SENTRY_DSN, slug: env.SENTRY_BACKEND_PROJECT?.trim() },
  ];
  for (const { name, dsn, slug } of projects) {
    if (!dsn) continue;
    const { hostname, port, pathname } = new URL(dsn);
    const projectId = pathname.slice(1);
    const matchesRelease = release.projects.some((project: unknown) =>
      typeof project === "object" && project !== null &&
      "slug" in project && project.slug === slug &&
      "id" in project && (typeof project.id === "string" || Number.isSafeInteger(project.id)) &&
      String(project.id) === projectId);
    if (port || !/^(?:o[1-9]\d*\.)?ingest\.de\.sentry\.io$/u.test(hostname) || !matchesRelease) {
      throw new Error(`${name} must use the EU ingest endpoint for its configured Sentry release project.`);
    }
  }
}

function readProjectDeployment(
  env: NodeJS.ProcessEnv,
  dsnVariable: "SENTRY_WEB_DSN" | "SENTRY_BACKEND_DSN",
  projectVariable: "SENTRY_WEB_PROJECT" | "SENTRY_BACKEND_PROJECT",
): SentryProjectDeployment {
  const config = parseSentryConfig({
    dsn: env[dsnVariable], environment: env.SENTRY_ENVIRONMENT, release: env.SENTRY_RELEASE,
  });
  if (!config) return { runtime: {}, image: {} };

  const metadata = {
    SENTRY_ENVIRONMENT: config.environment,
    ...(config.release === undefined ? {} : { SENTRY_RELEASE: config.release }),
  };
  const buildArgs = {
    ...metadata,
    ...(dsnVariable === "SENTRY_WEB_DSN" ? { NEXT_PUBLIC_SENTRY_DSN: config.dsn } : {}),
  };
  const runtime = { ...metadata, SENTRY_DSN: config.dsn };
  if (!env.SENTRY_AUTH_TOKEN?.trim()) return { runtime, image: { buildArgs } };

  const org = env.SENTRY_ORG?.trim();
  const project = env[projectVariable]?.trim();
  const url = env.SENTRY_URL?.trim();
  if (!org || !project || !url || !config.release) {
    throw new Error(`Sentry upload requires SENTRY_ORG, ${projectVariable}, SENTRY_URL and SENTRY_RELEASE.`);
  }
  return {
    runtime,
    image: {
      buildArgs: { ...buildArgs, SENTRY_ORG: org, SENTRY_PROJECT: project, SENTRY_URL: url },
      // CDK adds the secret ID and forwards this Docker descriptor verbatim.
      buildSecrets: { SENTRY_AUTH_TOKEN: "type=env,env=SENTRY_AUTH_TOKEN" },
    },
  };
}
