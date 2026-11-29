import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  createSentryBeforeSend,
  createSentryErrorTransport,
  parseSentryConfig,
  type SentryArtifact,
  type SentryEventPolicyOptions,
} from "@expense-budget-tracker/sentry-policy";

function readAuthArtifacts(): readonly SentryArtifact[] {
  const dist = new URL("../", import.meta.url);
  const files: string[] = globSync("**/*.js", { cwd: dist });
  if (files.length === 0) {
    throw new Error("Sentry for auth requires compiled files. Run the auth build and start dist/index.js.");
  }
  return files.map((file: string): SentryArtifact => {
    const absolutePath: string = fileURLToPath(new URL(file, dist));
    const code: string = readFileSync(absolutePath, "utf8");
    const debugId: string | undefined = /\n\/\/# debugId=([a-f0-9-]{36})\s*$/u.exec(code)?.[1];
    if (!debugId) throw new Error(`Missing Sentry Debug ID for ${file}. Run the auth build before starting auth.`);
    return { codeFile: `app:///apps/auth/dist/${file}`, aliases: [absolutePath], debugId };
  });
}

export async function initAuthSentry(): Promise<((error: Error) => void) | undefined> {
  const config = parseSentryConfig({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.SENTRY_ENVIRONMENT,
    release: process.env.SENTRY_RELEASE,
  });
  if (!config) return undefined;

  const artifacts = readAuthArtifacts();
  const policy: SentryEventPolicyOptions = { service: "auth", metadata: config, artifacts: () => artifacts };
  const Sentry = await import("@sentry/node");
  Sentry.init({
    ...config,
    debug: false,
    defaultIntegrations: false,
    enableRuntimeChannelInjection: false,
    includeServerName: false,
    spotlight: false,
    sendClientReports: false,
    tracesSampleRate: 0,
    traceLifecycle: "static",
    beforeSendLog: () => null,
    beforeSendMetric: () => null,
    dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
    beforeSend: createSentryBeforeSend(policy),
    transport: createSentryErrorTransport(Sentry.makeNodeTransport, policy),
  });

  return (error: Error): void => { Sentry.captureException(error); };
}
