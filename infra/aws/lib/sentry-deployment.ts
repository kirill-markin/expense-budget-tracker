import type { DockerImageAssetOptions } from "aws-cdk-lib/aws-ecr-assets";
import { Secret, type ISecret } from "aws-cdk-lib/aws-secretsmanager";
import type { Construct } from "constructs";
import { parseSentryConfig, parseSentryReleaseMetadata, type SentryReleaseMetadata } from "@expense-budget-tracker/sentry-policy";

type SentryImageOptions = Pick<DockerImageAssetOptions, "buildArgs" | "buildSecrets">;
type SentryProjectDeployment = Readonly<{
  runtime: Readonly<Record<string, string>>;
  image: SentryImageOptions;
}>;
type SentryBackendDeployment = SentryProjectDeployment & Readonly<{ dsnSecretArn?: string }>;

export type SentryDeployment = Readonly<{
  web: SentryProjectDeployment;
  backend: SentryBackendDeployment;
}>;

const disabledProject: SentryProjectDeployment = { runtime: {}, image: {} };

function projectEndpoint(dsn: string): string {
  const { origin, pathname } = new URL(dsn);
  return origin + pathname;
}

export function readSentryDeployment(env: NodeJS.ProcessEnv): SentryDeployment {
  const dsnSecretArn = env.SENTRY_BACKEND_DSN_SECRET_ARN?.trim();
  if (!dsnSecretArn && env.SENTRY_BACKEND_DSN?.trim()) {
    throw new Error("Hosted backend Sentry requires SENTRY_BACKEND_DSN_SECRET_ARN. Set it to the complete AWS Secrets Manager secret ARN.");
  }
  const metadataInput = { environment: env.SENTRY_ENVIRONMENT, release: env.SENTRY_RELEASE };
  const webConfig = parseSentryConfig({ ...metadataInput, dsn: env.SENTRY_WEB_DSN });
  const webMetadata = webConfig ? runtimeMetadata(webConfig) : {};
  const backendMetadata = dsnSecretArn ? runtimeMetadata(parseSentryReleaseMetadata(metadataInput)) : {};
  return {
    web: webConfig ? {
      runtime: { ...webMetadata, SENTRY_DSN: webConfig.dsn },
      image: imageOptions(env, "SENTRY_WEB_PROJECT", { ...webMetadata, NEXT_PUBLIC_SENTRY_DSN: webConfig.dsn }),
    } : disabledProject,
    backend: dsnSecretArn ? {
      dsnSecretArn,
      runtime: backendMetadata,
      image: imageOptions(env, "SENTRY_BACKEND_PROJECT", backendMetadata),
    } : disabledProject,
  };
}

export function bindSentryBackend(scope: Construct, backend: SentryBackendDeployment): Readonly<{
  dsnSecret: ISecret | undefined;
  lambdaEnvironment: Readonly<Record<string, string>>;
}> {
  if (!backend.dsnSecretArn) return { dsnSecret: undefined, lambdaEnvironment: {} };

  const dsnSecret = Secret.fromSecretCompleteArn(scope, "SentryBackendDsnSecret", backend.dsnSecretArn);
  const { SENTRY_RELEASE: _release, ...lambdaMetadata } = backend.runtime;
  return {
    dsnSecret,
    // CloudFormation resolves the reference when it sets the Lambda environment.
    lambdaEnvironment: { ...lambdaMetadata, SENTRY_DSN: dsnSecret.secretValue.unsafeUnwrap() },
  };
}

function runtimeMetadata(config: SentryReleaseMetadata): Readonly<Record<string, string>> {
  return {
    SENTRY_ENVIRONMENT: config.environment,
    ...(config.release === undefined ? {} : { SENTRY_RELEASE: config.release }),
  };
}

function imageOptions(
  env: NodeJS.ProcessEnv,
  projectVariable: "SENTRY_WEB_PROJECT" | "SENTRY_BACKEND_PROJECT",
  buildArgs: Readonly<Record<string, string>>,
): SentryImageOptions {
  if (!env.SENTRY_AUTH_TOKEN?.trim()) return { buildArgs };

  const org = env.SENTRY_ORG?.trim();
  const project = env[projectVariable]?.trim();
  const url = env.SENTRY_URL?.trim();
  if (!org || !project || !url || !buildArgs.SENTRY_RELEASE) {
    throw new Error(`Sentry upload requires SENTRY_ORG, ${projectVariable}, SENTRY_URL and SENTRY_RELEASE.`);
  }
  return {
    buildArgs: { ...buildArgs, SENTRY_ORG: org, SENTRY_PROJECT: project, SENTRY_URL: url },
    // CDK adds the secret ID and forwards this Docker descriptor verbatim.
    buildSecrets: { SENTRY_AUTH_TOKEN: "type=env,env=SENTRY_AUTH_TOKEN" },
  };
}

export function verifySentryReleaseProjects(env: NodeJS.ProcessEnv, release: unknown): void {
  if (typeof release !== "object" || release === null || !("version" in release) ||
      release.version !== env.SENTRY_RELEASE || !("projects" in release) || !Array.isArray(release.projects)) {
    throw new Error("Sentry did not return the expected release and project list.");
  }

  const metadataInput = { environment: env.SENTRY_ENVIRONMENT, release: env.SENTRY_RELEASE };
  const webDsn = parseSentryConfig({ ...metadataInput, dsn: env.SENTRY_WEB_DSN })?.dsn;
  const backendDsn = parseSentryConfig({ ...metadataInput, dsn: env.SENTRY_BACKEND_DSN })?.dsn;
  if (webDsn && backendDsn && projectEndpoint(webDsn) === projectEndpoint(backendDsn)) {
    throw new Error("SENTRY_WEB_DSN and SENTRY_BACKEND_DSN must point to distinct Sentry projects.");
  }
  const projects = [
    { name: "SENTRY_WEB_DSN", dsn: webDsn, slug: env.SENTRY_WEB_PROJECT?.trim() },
    { name: "SENTRY_BACKEND_DSN", dsn: backendDsn, slug: env.SENTRY_BACKEND_PROJECT?.trim() },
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
