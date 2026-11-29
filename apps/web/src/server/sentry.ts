import { closeSync, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import {
  createSentryBeforeSend,
  createSentryErrorTransport,
  getSentryRouteTemplate,
  isSentryHttpMethod,
  parseSentryConfig,
  type SentryArtifact,
  type SentryEventPolicyOptions,
} from "@expense-budget-tracker/sentry-policy";
import * as Sentry from "@sentry/nextjs";
import type { Instrumentation } from "next";
import { PHASE_PRODUCTION_BUILD } from "next/constants";

const DEBUG_ID_TAIL_LENGTH = 512;
const DEBUG_ID_COMMENT = /(?:^|\r?\n)\/\/# debugId=([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?=\r?\n|$)/iu;
const JAVASCRIPT_FILE = /\.[cm]?js$/u;

function readDebugId(filename: string): string | undefined {
  const file = openSync(filename, "r");
  try {
    const size = fstatSync(file).size;
    const tail = Buffer.alloc(Math.min(size, DEBUG_ID_TAIL_LENGTH));
    const bytesRead = readSync(file, tail, 0, tail.length, size - tail.length);
    return DEBUG_ID_COMMENT.exec(tail.toString("utf8", 0, bytesRead))?.[1];
  } finally {
    closeSync(file);
  }
}

function readNextServerArtifacts(serverDir: string): readonly SentryArtifact[] {
  return readdirSync(serverDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && JAVASCRIPT_FILE.test(entry.name))
    .map((entry): SentryArtifact => {
      const filename = join(entry.parentPath, entry.name);
      const deployedPath = relative(serverDir, filename).split(sep).join("/");
      return {
        codeFile: `app:///_next/server/${deployedPath}`,
        aliases: [filename],
        debugId: readDebugId(filename),
      };
    });
}

export function initNextServerSentry(
  service: "web" | "admin",
  transport: typeof Sentry.makeNodeTransport,
): void {
  const config = parseSentryConfig({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.SENTRY_ENVIRONMENT,
    release: process.env.SENTRY_BUILD_RELEASE,
  });
  if (!config || process.env.NEXT_PHASE === PHASE_PRODUCTION_BUILD) return;

  const artifacts = process.env.NODE_ENV === "production" ? readNextServerArtifacts(resolve(".next/server")) : [];
  const policy: SentryEventPolicyOptions = { service, metadata: config, artifacts: () => artifacts };
  Sentry.init({
    ...config,
    release: config.release ?? "",
    debug: false,
    defaultIntegrations: false,
    integrations: [Sentry.linkedErrorsIntegration()],
    enableOpenTelemetrySetup: false,
    enableRuntimeChannelInjection: false,
    beforeSendLog: () => null,
    beforeSendMetric: () => null,
    sendClientReports: false,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      stackFrameVariables: false,
      frameContextLines: 0,
    },
    enhanceFetchErrorMessages: false,
    includeLocalVariables: false,
    tracesSampleRate: 0,
    profileSessionSampleRate: 0,
    spotlight: false,
    maxBreadcrumbs: 0,
    beforeSend: createSentryBeforeSend(policy),
    transport: createSentryErrorTransport(transport, policy),
  });
}

export function registerNextServerSentry(service: "web" | "admin"): void {
  initNextServerSentry(service, Sentry.makeNodeTransport);
}

export function captureNextProxyError(error: unknown): void {
  Sentry.captureException(error, {
    captureContext: (scope) => scope.setUser(null),
    mechanism: { handled: false, type: "auto.function.nextjs.proxy" },
  });
}

type RequestErrorArgs = Parameters<Instrumentation.onRequestError>;

export function captureRequestError(
  error: RequestErrorArgs[0],
  requestMethod: string,
  context: RequestErrorArgs[2],
  routePath: ReturnType<typeof getSentryRouteTemplate>,
  userId: string | undefined,
): void {
  const method = isSentryHttpMethod(requestMethod) ? requestMethod : "";
  Sentry.withScope((scope) => {
    scope.setUser(userId === undefined ? null : { id: userId });
    // The SDK always prefixes the route with the method when naming the transaction.
    if (routePath !== undefined && method === "") {
      scope.addEventProcessor((event) => ({ ...event, transaction: routePath }));
    }
    Sentry.captureRequestError(error, { path: routePath ?? "", method, headers: {} }, {
      routerKind: context.routerKind,
      routePath: routePath ?? "",
      routeType: context.routeType,
    });
  });
}

export const captureNextRequestError: Instrumentation.onRequestError = (error, request, context) => {
  captureRequestError(error, request.method, context, getSentryRouteTemplate(context.routePath), undefined);
};
