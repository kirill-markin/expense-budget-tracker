import { closeSync, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import {
  createSentryBeforeSend,
  createSentryErrorTransport,
  getSentryRouteTemplate,
  isSentryHttpMethod,
  isSentryUserId,
  parseSentryConfig,
  type SentryArtifact,
  type SentryEventPolicyOptions,
} from "@expense-budget-tracker/sentry-policy";
import * as Sentry from "@sentry/nextjs";
import type { Instrumentation } from "next";
import { PHASE_PRODUCTION_BUILD } from "next/constants";

import { USER_ID_HEADER } from "./userId";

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

function captureRequestError(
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

export const captureNextWebRequestError: Instrumentation.onRequestError = (error, request, context) => {
  const routePath = getSentryRouteTemplate(context.routePath);
  const authMode = process.env.AUTH_MODE;
  const { routerKind, routeType, revalidateReason } = context;
  // Next 16.4.6 resolve-routes applies Proxy's header overrides before dispatching
  // matched app-page/app-route entries. RouteModule.onRequestError passes those
  // same headers. The proxy matcher covers the registered app routes, and its
  // forwarding paths overwrite x-user-id after auth or remove it on public paths.
  // On-demand revalidation skips Proxy, and fallback pages and proxy failures
  // can also see incoming headers.
  const forwardedId = (authMode === "cognito" || authMode === "proxy_jwt")
    && revalidateReason !== "on-demand"
    && routerKind === "App Router" && (routeType === "route" || routeType === "render" || routeType === "action")
    && routePath !== undefined && routePath !== "/_not-found"
    ? request.headers[USER_ID_HEADER]
    : undefined;
  const userId = typeof forwardedId === "string" && isSentryUserId(forwardedId) ? forwardedId : undefined;
  captureRequestError(error, request.method, context, routePath, userId);
};
