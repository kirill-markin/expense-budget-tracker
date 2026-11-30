import {
  annotateSentryExceptionCodes,
  createSentryErrorTransport,
  getSentryPageRoute,
  isSentryUserId,
  type SentryArtifact,
  type SentryArtifactInventory,
  type SentryConfig,
  type SentryEventPolicyOptions,
} from "@expense-budget-tracker/sentry-policy";
import { getFilenameToDebugIdMap } from "@sentry/core";
import * as Sentry from "@sentry/nextjs";

export { captureLoggedError, captureLoggedWarning } from "@expense-budget-tracker/sentry-policy";

const CHUNK_PATH = /^\/_next\/static\/chunks\/(?:[a-z0-9_.@~()[\]$-]+\/)*[a-z0-9_.@~()[\]$-]+\.js$/iu;
const DEBUG_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;

function nextBrowserArtifacts(origin: string): SentryArtifactInventory {
  const chunks = new Map<string, SentryArtifact>();
  let lastRegistrations: Record<string, string> | undefined;
  let snapshot: readonly SentryArtifact[] = [];

  return () => {
    const registrations = getFilenameToDebugIdMap(Sentry.defaultStackParser);
    if (registrations === lastRegistrations) return snapshot;
    lastRegistrations = registrations;

    for (const [filename, debugId] of Object.entries(registrations)) {
      if (!filename.startsWith(`${origin}/`) || !DEBUG_ID.test(debugId)) continue;

      const pathname = filename.slice(origin.length).split(/[?#]/u, 1)[0];
      if (!CHUNK_PATH.test(pathname) || pathname.split("/").some((part) => part === "." || part === "..")) continue;
      if (chunks.has(pathname)) continue;

      chunks.set(pathname, { codeFile: `app://${pathname}`, aliases: [`${origin}${pathname}`], aliasesOnly: true, debugId });
    }

    // Lazy chunks can extend the allowlist while in-flight errors keep their Debug IDs.
    if (chunks.size !== snapshot.length) snapshot = [...chunks.values()];
    return snapshot;
  };
}

function isNextServerError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "digest" in error && typeof error.digest === "string";
}

function getBrowserPageRoute(pathname: string): ReturnType<typeof getSentryPageRoute> {
  const route = /^\/share\/monthly\/[^/]+$/u.test(pathname) ? "/share/monthly/[token]" : pathname;
  return getSentryPageRoute(route);
}

export function initNextBrowserSentry(
  config: SentryConfig,
  browser: Pick<Window, "document" | "location">,
  transport: typeof Sentry.makeFetchTransport,
): void {
  const policy: SentryEventPolicyOptions = {
    service: "web", metadata: config, artifacts: nextBrowserArtifacts(browser.location.origin),
  };

  Sentry.init({
    ...config,
    // The default Next integration can remove an origin before the allowlist checks it.
    defaultIntegrations: false,
    stackParser: Sentry.defaultStackParser,
    integrations: [Sentry.globalHandlersIntegration(), Sentry.dedupeIntegration(), Sentry.linkedErrorsIntegration()],
    beforeSendLog: () => null,
    beforeSendMetric: () => null,
    sendClientReports: false,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      frameContextLines: 0,
    },
    enhanceFetchErrorMessages: false,
    tracesSampleRate: 0,
    profileSessionSampleRate: 0,
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,
    maxBreadcrumbs: 0,
    beforeSend: (event, hint) => {
      if (isNextServerError(hint.originalException)) return null;

      const anonymousEvent = {
        ...annotateSentryExceptionCodes(event, hint.originalException),
        user: undefined,
        transaction: undefined,
      };
      const root = browser.document.documentElement;
      if (root === null || root.inert) return anonymousEvent;

      const userId = root.dataset.sentryUserId;
      return {
        ...anonymousEvent,
        user: isSentryUserId(userId) ? { id: userId } : undefined,
        transaction: getBrowserPageRoute(browser.location.pathname),
      };
    },
    transport: createSentryErrorTransport(transport, policy),
  });
}

export function captureNextBrowserError(error: Error): void {
  if (Sentry.getClient() && !isNextServerError(error)) Sentry.captureException(error);
}
