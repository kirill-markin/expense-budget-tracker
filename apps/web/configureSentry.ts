import { globSync } from "node:fs";
import { resolve } from "node:path";
import { parseSentryConfig } from "@expense-budget-tracker/sentry-policy";
import { withSentryConfig } from "@sentry/nextjs/config";
import type { NextConfig } from "next";

export function configureSentry(nextConfig: NextConfig, service: "web" | "admin"): NextConfig {
  const browserDsn = service === "web" && process.env.NEXT_PUBLIC_SENTRY_DSN?.trim();
  const release = process.env.SENTRY_RELEASE?.trim();
  const authToken = process.env.SENTRY_AUTH_TOKEN?.trim();
  const env: NextConfig["env"] = {
    ...nextConfig.env,
    SENTRY_BUILD_RELEASE: release ?? "",
    ...(service === "web" && { SENTRY_BUILD_ENVIRONMENT: process.env.SENTRY_ENVIRONMENT ?? "" }),
  };
  if (!browserDsn && !process.env.SENTRY_DSN?.trim() && !release && !authToken) return { ...nextConfig, env };

  const org = process.env.SENTRY_ORG?.trim();
  const project = process.env.SENTRY_PROJECT?.trim();
  const sentryUrl = process.env.SENTRY_URL?.trim();
  if (authToken && (!org || !project || !release || !sentryUrl)) {
    throw new Error("Next.js Sentry source map upload requires SENTRY_ORG, SENTRY_PROJECT, SENTRY_RELEASE, and SENTRY_URL.");
  }

  parseSentryConfig({
    dsn: browserDsn || undefined,
    environment: process.env.SENTRY_ENVIRONMENT,
    release,
  });

  const config = withSentryConfig({
    ...nextConfig,
    env,
    ...(service === "admin" && { productionBrowserSourceMaps: false }),
    experimental: { ...nextConfig.experimental, serverSourceMaps: true },
    turbopack: { ...nextConfig.turbopack, debugIds: true },
  }, {
    authToken,
    org,
    project,
    sentryUrl,
    release: { name: authToken ? release : undefined, create: Boolean(authToken), finalize: false, setCommits: false },
    sourcemaps: {
      upload: Boolean(authToken),
      injectDebugIds: true,
      delete: true,
      ...(service === "admin" && { assets: resolve(".next/server") }),
    },
    errorHandler: (error) => { throw error; },
    telemetry: false,
    silent: !authToken,
    buildTimeInstrumentation: false,
    suppressOnRouterTransitionStartWarning: true,
    bundleSizeOptimizations: { excludeTracing: true },
    webpack: {
      autoInstrumentAppDirectory: false,
      autoInstrumentMiddleware: false,
      autoInstrumentServerFunctions: false,
    },
  });

  return {
    ...config,
    experimental: {
      ...config.experimental,
      clientTraceMetadata: nextConfig.experimental?.clientTraceMetadata,
    },
    compiler: {
      ...config.compiler,
      async runAfterProductionCompile(context) {
        await config.compiler?.runAfterProductionCompile?.(context);
        if (globSync("static/**/*.map", { cwd: context.distDir }).length > 0) {
          throw new Error("Next.js Sentry build left source maps under the public .next/static directory.");
        }
      },
    },
  };
}
