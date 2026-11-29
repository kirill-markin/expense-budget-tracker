import { readFileSync } from "node:fs";
import type { Context } from "aws-lambda";
import * as Sentry from "@sentry/aws-serverless";
import {
  createSentryBeforeSend,
  createSentryErrorTransport,
  parseSentryConfig,
  type SentryArtifact,
  type SentryEventPolicyOptions,
  type SentryService,
} from "@expense-budget-tracker/sentry-policy";

const MAX_FLUSH_WAIT_MS = 500;
const LAMBDA_RESPONSE_MARGIN_MS = 100;
type LambdaService = Exclude<SentryService, "web" | "admin" | "auth">;
type AsyncLambdaHandler = (event: never, context: Context) => Promise<unknown>;

async function captureLambdaException(error: unknown, context: Context): Promise<void> {
  if (context.getRemainingTimeInMillis() <= LAMBDA_RESPONSE_MARGIN_MS) return;

  try {
    const event = await Sentry.getClient()?.eventFromException(error);
    if (event && context.getRemainingTimeInMillis() > LAMBDA_RESPONSE_MARGIN_MS) {
      Sentry.captureEvent(event, {
        mechanism: { type: "auto.function.aws_serverless.handler", handled: false },
      });
    }
  } catch {
    // Exception capture must preserve the Lambda outcome.
  }
}

async function flushWithinDeadline(context: Context): Promise<void> {
  const waitMs: number = Math.min(MAX_FLUSH_WAIT_MS, context.getRemainingTimeInMillis() - LAMBDA_RESPONSE_MARGIN_MS);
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
    return Sentry.withIsolationScope(async () => {
      try {
        return await handler(event, context);
      } catch (error) {
        await captureLambdaException(error, context);
        throw error;
      } finally {
        await flushWithinDeadline(context);
      }
    });
  }) as T;
}
