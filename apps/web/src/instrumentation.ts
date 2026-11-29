/**
 * Production startup validation.
 *
 * Called once by Next.js on server boot. Checks:
 * - AUTH_MODE is set explicitly to "none", "cognito", or "proxy_jwt"
 * - COGNITO_USER_POOL_ID, COGNITO_CLIENT_ID, COGNITO_REGION are set when AUTH_MODE=cognito
 * - CORS_ORIGIN is set when AUTH_MODE=cognito (required for CSRF protection)
 * - AUTH_DOMAIN is set when AUTH_MODE=cognito (auth service subdomain)
 * - AUTH_PROXY_JWT_HEADER, AUTH_PROXY_JWKS_URL, AUTH_PROXY_JWT_ISSUER,
 *   AUTH_PROXY_JWT_AUDIENCE and CORS_ORIGIN are set when AUTH_MODE=proxy_jwt
 * - AUTH_MODE=none is allowed only for explicit local dev/test, or for a
 *   deployment that opts in with ALLOW_INSECURE_NO_AUTH=true
 * - DATABASE_URL is set (local) or DB_HOST+DB_PASSWORD are set (cognito/ECS)
 *
 * Throws with all collected errors on misconfiguration. Skipped in dev.
 */
import type { Instrumentation } from "next";
import { getNumberFromEnv } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { BatchSpanProcessor, type SpanProcessor } from "@opentelemetry/sdk-trace";
import { getAuthModeValidationErrors, isInsecureNoAuthAllowed } from "@/server/authMode";
import { startAccountDeletionWorker } from "@/server/accountDeletionWorker";
import { getDatabaseConnectionSettings } from "@/server/db/connectionSettings";
import { log } from "@/server/logger";
import { createOwnTracerSpanProcessor } from "@/server/telemetry/ownTracerSpanProcessor";
import { PostgresSpanExporter } from "@/server/telemetry/postgresSpanExporter";

let telemetrySdk: NodeSDK | null = null;
let telemetryStarted = false;

type OtlpEnvironment = Readonly<{
  [name: string]: string | undefined;
  OTEL_EXPORTER_OTLP_ENDPOINT?: string;
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?: string;
}>;

const isOtlpTraceExportConfigured = (environment: OtlpEnvironment): boolean =>
  [environment.OTEL_EXPORTER_OTLP_ENDPOINT, environment.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT].some(
    (value) => value !== undefined && value !== "",
  );

const createSpanProcessors = (): ReadonlyArray<SpanProcessor> => {
  // A full queue drops new spans rather than holding back the chat that ends
  // them, so only spans of our own tracer may take its slots. Both sinks get
  // exactly those spans, never the Next.js request spans with their URLs.
  const processors: Array<SpanProcessor> = [
    createOwnTracerSpanProcessor(
      new BatchSpanProcessor({
        exporter: new PostgresSpanExporter(getDatabaseConnectionSettings(process.env)),
        maxQueueSize: 2048,
        maxExportBatchSize: 256,
        scheduledDelayMillis: 5000,
        exportTimeoutMillis: 10000,
      }),
    ),
  ];
  // The exporter reads the endpoint, headers and other OTEL_EXPORTER_OTLP_* settings itself.
  if (isOtlpTraceExportConfigured(process.env)) {
    processors.push(createOwnTracerSpanProcessor(new BatchSpanProcessor({
      exporter: new OTLPTraceExporter(),
      maxQueueSize: getNumberFromEnv("OTEL_BSP_MAX_QUEUE_SIZE"),
      maxExportBatchSize: getNumberFromEnv("OTEL_BSP_MAX_EXPORT_BATCH_SIZE"),
      scheduledDelayMillis: getNumberFromEnv("OTEL_BSP_SCHEDULE_DELAY"),
      exportTimeoutMillis: getNumberFromEnv("OTEL_BSP_EXPORT_TIMEOUT"),
    })));
  }
  return processors;
};

const startTelemetry = (): void => {
  if (telemetryStarted) {
    return;
  }

  // Traces only: without the empty lists NodeSDK also starts OTLP metric and
  // log pipelines aimed at the default localhost endpoint.
  telemetrySdk = new NodeSDK({
    serviceName: "expense-budget-tracker-web",
    spanProcessors: [...createSpanProcessors()],
    metricReaders: [],
    logRecordProcessors: [],
  });
  void telemetrySdk.start();
  telemetryStarted = true;
};

export const register = async (): Promise<void> => {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.SENTRY_DSN?.trim()) {
    const { registerNextServerSentry } = await import("./server/sentry");
    registerNextServerSentry("web");
  }

  if (process.env.NODE_ENV !== "production") return;

  const errors = Array.from(getAuthModeValidationErrors(process.env));
  const authMode = process.env.AUTH_MODE;

  if (authMode === "cognito") {
    const userPoolId = process.env.COGNITO_USER_POOL_ID;
    if (userPoolId === undefined || userPoolId === "") {
      errors.push("COGNITO_USER_POOL_ID must be set when AUTH_MODE=cognito");
    }
    const cognitoClientId = process.env.COGNITO_CLIENT_ID;
    if (cognitoClientId === undefined || cognitoClientId === "") {
      errors.push("COGNITO_CLIENT_ID must be set when AUTH_MODE=cognito");
    }
    const cognitoRegion = process.env.COGNITO_REGION;
    if (cognitoRegion === undefined || cognitoRegion === "") {
      errors.push("COGNITO_REGION must be set when AUTH_MODE=cognito");
    }
    const corsOrigin = process.env.CORS_ORIGIN;
    if (corsOrigin === undefined || corsOrigin === "") {
      errors.push("CORS_ORIGIN must be set when AUTH_MODE=cognito (required for CSRF protection)");
    }
    const authDomain = process.env.AUTH_DOMAIN;
    if (authDomain === undefined || authDomain === "") {
      errors.push("AUTH_DOMAIN must be set when AUTH_MODE=cognito (auth service subdomain)");
    }
  }

  if (authMode === "cognito") {
    if (!process.env.DB_HOST) errors.push("DB_HOST must be set when AUTH_MODE=cognito");
    if (!process.env.DB_PASSWORD) errors.push("DB_PASSWORD must be set when AUTH_MODE=cognito");
  } else {
    if (!process.env.DATABASE_URL) errors.push("DATABASE_URL must be set in production");
  }

  if (errors.length > 0) {
    throw new Error(
      `Startup validation failed:\n${errors.map((e) => `  - ${e}`).join("\n")}`,
    );
  }

  if (authMode === "none" && isInsecureNoAuthAllowed(process.env)) {
    log({
      domain: "auth",
      action: "insecure_no_auth",
      message:
        "ALLOW_INSECURE_NO_AUTH=true with AUTH_MODE=none: this instance serves every request unauthenticated. Expose it on loopback only.",
    });
  }

  startTelemetry();
  if (authMode === "cognito") startAccountDeletionWorker();
};

export const onRequestError: Instrumentation.onRequestError = async (...args) => {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.SENTRY_DSN?.trim()) {
    const { captureNextWebRequestError } = await import("./server/sentryRequest");
    captureNextWebRequestError(...args);
  }
};
