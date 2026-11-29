import { execFileSync } from "node:child_process";
import { copyFileSync, globSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { parseSentryConfig } from "@expense-budget-tracker/sentry-policy";
import { withSentryConfig } from "@sentry/nextjs/config";
import type { NextConfig } from "next";

export function stageNextSourceMapPairs(directory: string, destination: string): boolean {
  let staged = false;
  for (const script of globSync("**/*.{js,mjs,cjs}", { cwd: directory })) {
    // Next manifests are runtime configuration. The server reference manifest carries the Server Actions key.
    if (/(?:^|-)manifest\.[cm]?js$/u.test(basename(script))) continue;

    const scriptPath = resolve(directory, script);
    if (!lstatSync(scriptPath, { throwIfNoEntry: false })?.isFile()) continue;
    const footer = readFileSync(scriptPath, "utf8").slice(-512);
    const debugId = /^\/\/# debugId=([a-f0-9-]{36})\r?$/mu.exec(footer)?.[1];
    if (!debugId) continue;

    const reference = /^\/\/# sourceMappingURL=([^/\s]+\.map)\r?$/mu.exec(footer)?.[1];
    if (!reference) throw new Error(`Missing Next.js source map reference in ${script}.`);
    const mapName = decodeURIComponent(reference);
    if (!/^[^/\\%?#:\s]+\.[cm]?js\.map$/u.test(mapName)) {
      throw new Error(`Invalid Next.js source map reference in ${script}.`);
    }
    const mapPath = resolve(dirname(scriptPath), mapName);
    if (!lstatSync(mapPath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Missing Next.js source map for ${script}.`);
    }

    const map = readFileSync(mapPath);
    let metadata: { debugId?: string; debug_id?: string } | null;
    try {
      metadata = JSON.parse(map.toString("utf8"));
    } catch {
      throw new Error(`Invalid Next.js source map JSON for ${script}.`);
    }
    if ((metadata?.debugId ?? metadata?.debug_id) !== debugId) {
      throw new Error(`Next.js source map Debug ID does not match ${script}.`);
    }

    const stagedScript = resolve(destination, script);
    mkdirSync(dirname(stagedScript), { recursive: true });
    copyFileSync(scriptPath, stagedScript);
    writeFileSync(resolve(dirname(stagedScript), mapName), map);
    staged = true;
  }
  return staged;
}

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
    productionBrowserSourceMaps: service === "web" && Boolean(authToken),
    experimental: { ...nextConfig.experimental, serverSourceMaps: true },
    turbopack: { ...nextConfig.turbopack, debugIds: true },
  }, {
    release: { name: authToken ? release : undefined, create: false, finalize: false, setCommits: false },
    sourcemaps: {
      upload: false,
      injectDebugIds: true,
      delete: true,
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
        if (authToken && release) {
          const targets = service === "web" ? ["server", "static/chunks"] : ["server"];
          const staging = mkdtempSync(resolve(tmpdir(), "nentaf-sentry-maps-"));
          try {
            for (const target of targets) {
              const directory = resolve(context.distDir, target);
              if (!stageNextSourceMapPairs(directory, resolve(staging, target))) {
                throw new Error(`Next.js Sentry ${service} upload found no JavaScript source map pairs in ${directory}.`);
              }
            }
            // The SDK's remaining compile hook deletes public maps after this upload.
            for (const target of targets) {
              execFileSync(resolve(context.projectDir, "../../node_modules/.bin/sentry-cli"), [
                "sourcemaps", "upload", resolve(staging, target),
                "--release", release, "--url-prefix", `app:///_next/${target}`,
                "--ext", "js", "--ext", "mjs", "--ext", "cjs", "--ext", "map",
                "--no-rewrite", "--strict", "--wait-for", "120",
              ], { stdio: "inherit" });
            }
          } finally {
            rmSync(staging, { recursive: true, force: true });
          }
        }
        await config.compiler?.runAfterProductionCompile?.(context);
        if (globSync("static/**/*.map", { cwd: context.distDir }).length > 0) {
          throw new Error("Next.js Sentry build left source maps under the public .next/static directory.");
        }
      },
    },
  };
}
