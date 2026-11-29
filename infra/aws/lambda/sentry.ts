import { readFileSync } from "node:fs";
import type { Context } from "aws-lambda";
import * as Sentry from "@sentry/aws-serverless";
import {
  annotateSentryExceptionCodes,
  createSentryBeforeSend,
  createSentryErrorTransport,
  parseSentryConfig,
  type SentryArtifact,
  type SentryEventPolicyOptions,
  type SentryService,
} from "@expense-budget-tracker/sentry-policy";
import { API_GATEWAY_INTEGRATION_TIMEOUT_SECONDS } from "../lib/api-gateway-timeout";

const MAX_FLUSH_WAIT_MS = 500;
const LAMBDA_RESPONSE_MARGIN_MS = 100;
type LambdaService = Exclude<SentryService, "web" | "admin" | "auth">;
type InvocationReporting = Readonly<{ canCaptureLoggedIssue: () => boolean }>;
type AsyncLambdaHandler = (event: never, context: Context, reporting?: InvocationReporting) => Promise<unknown>;

function getGatewayResponseDeadlineMs(service: LambdaService, event: unknown): number | undefined {
  if (service !== "api" && service !== "mcp") return undefined;
  if (typeof event !== "object" || event === null || !("requestContext" in event)) return undefined;

  const requestContext = event.requestContext;
  if (typeof requestContext !== "object" || requestContext === null) return undefined;

  let requestTime: unknown;
  if (service === "api" && "requestTimeEpoch" in requestContext) {
    requestTime = requestContext.requestTimeEpoch;
  } else if (service === "mcp" && "version" in event && event.version === "2.0" && "timeEpoch" in requestContext) {
    requestTime = requestContext.timeEpoch;
  }
  if (typeof requestTime !== "number" || !Number.isFinite(requestTime) || requestTime <= 0) return undefined;

  // The request timestamp also includes time spent before Lambda integration.
  return Math.min(requestTime, Date.now()) + API_GATEWAY_INTEGRATION_TIMEOUT_SECONDS * 1_000;
}

async function captureLambdaException(error: unknown, getReportingBudgetMs: () => number): Promise<void> {
  if (getReportingBudgetMs() <= 0) return;

  try {
    const event = await Sentry.getClient()?.eventFromException(error);
    if (event && getReportingBudgetMs() > 0) {
      // Passing the original as a hint would mark it captured across invocations.
      const annotated = annotateSentryExceptionCodes(event, error);
      if (getReportingBudgetMs() <= 0) return;
      Sentry.captureEvent(annotated, {
        mechanism: { type: "auto.function.aws_serverless.handler", handled: false },
      });
    }
  } catch {
    // Exception capture must preserve the Lambda outcome.
  }
}

async function flushWithinDeadline(getReportingBudgetMs: () => number): Promise<void> {
  const waitMs: number = Math.min(MAX_FLUSH_WAIT_MS, getReportingBudgetMs());
  // The SDK applies its timeout separately to processing and transport drain.
  const sdkTimeoutMs: number = Math.floor(waitMs / 2);
  if (sdkTimeoutMs < 1) return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // SDK polling can overrun its nominal timeout when the event loop is busy.
    await Promise.race([
      new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); }),
      Sentry.flush(sdkTimeoutMs),
    ]);
  } catch {
    // A failed flush must preserve the Lambda outcome.
  } finally {
    clearTimeout(timer);
  }
}

export function createLambdaSentryWrapper(
  service: LambdaService,
  debugIdFile: URL,
): <T extends AsyncLambdaHandler>(handler: T) => T {
  const config = parseSentryConfig({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.SENTRY_ENVIRONMENT,
    release: process.env.SENTRY_BUILD_RELEASE,
  });
  if (!config) return (handler) => handler;

  const artifacts: readonly SentryArtifact[] = [{
    codeFile: "/var/task/index.mjs",
    debugId: readFileSync(debugIdFile, "utf8").trim(),
  }];
  const policy: SentryEventPolicyOptions = { service, metadata: config, artifacts: () => artifacts };
  Sentry.init({
    ...config,
    release: config.release ?? "",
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
    // Direct ingest works with the privacy transport's stripped envelope headers.
    useLayerExtension: false,
    beforeSend: createSentryBeforeSend(policy),
    transport: createSentryErrorTransport(Sentry.makeNodeTransport, policy),
  });

  return <T extends AsyncLambdaHandler>(handler: T): T => ((event: never, context: Context): Promise<unknown> => {
    context.callbackWaitsForEmptyEventLoop = false;
    const gatewayDeadlineMs = getGatewayResponseDeadlineMs(service, event);
    const getReportingBudgetMs = (): number => Math.min(
      context.getRemainingTimeInMillis(),
      gatewayDeadlineMs === undefined ? Infinity : gatewayDeadlineMs - Date.now(),
    ) - LAMBDA_RESPONSE_MARGIN_MS;
    return Sentry.withIsolationScope(async () => {
      let handlerActive = true;
      try {
        return await handler(event, context, {
          canCaptureLoggedIssue: () => handlerActive && getReportingBudgetMs() > 0,
        });
      } catch (error) {
        handlerActive = false;
        await captureLambdaException(error, getReportingBudgetMs);
        throw error;
      } finally {
        handlerActive = false;
        await flushWithinDeadline(getReportingBudgetMs);
      }
    });
  }) as T;
}
