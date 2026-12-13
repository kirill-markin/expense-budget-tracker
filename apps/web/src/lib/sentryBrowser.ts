import {
  annotateSentryExceptionCodes,
  captureLoggedError,
  CHAT_REQUEST_FAILED_ISSUE,
  createSentryBeforeSend,
  createSentryErrorTransport,
  getSentryPageRoute,
  isChatRequestFailureEvent,
  isSentryUserId,
  type ChatRequestFailureMetadata,
  type GenericLoggedIssue,
  type SentryArtifact,
  type SentryArtifactInventory,
  type SentryConfig,
  type SentryEventPolicyOptions,
} from "@expense-budget-tracker/sentry-policy";
import { getFilenameToDebugIdMap } from "@sentry/core";
import * as Sentry from "@sentry/nextjs";

import { ACCOUNT_DELETION_RECEIPT_PATH } from "./accountDeletion";
import { MissingCsrfTokenError } from "./csrf";

export { captureLoggedError, captureLoggedWarning } from "@expense-budget-tracker/sentry-policy";

export type ChatRequestFailure = ChatRequestFailureMetadata & Readonly<{ cause: Error }>;

export function reportChatRequestFailure({ cause, ...chatRequest }: ChatRequestFailure): void {
  captureLoggedError({ issue: CHAT_REQUEST_FAILED_ISSUE, error: cause, chatRequest });
}

class BrowserDataResponseError extends Error {
  constructor(
    readonly status: number,
    readonly disposition: "expected" | "unexpected",
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

const EXPECTED_DATA_REJECTION_STATUSES: ReadonlySet<number> = new Set([400, 401, 409]);

export async function readBrowserDataResponse<T>(
  response: Response,
  reportedServerErrorBody: string,
  errorMessage: (body: string) => string,
  readSuccess: (response: Response) => Promise<T>,
): Promise<T> {
  let failureBody: string | undefined;
  try {
    if (response.ok) return await readSuccess(response);
    failureBody = await response.text();
    throw new Error(errorMessage(failureBody));
  } catch (error: unknown) {
    const redirectPath = response.redirected ? new URL(response.url).pathname : undefined;
    const expected = response.ok
      ? redirectPath === "/login" || redirectPath === ACCOUNT_DELETION_RECEIPT_PATH
      : failureBody !== undefined && (
        EXPECTED_DATA_REJECTION_STATUSES.has(response.status)
        || (response.status === 403 && failureBody === "CSRF validation failed")
        || (response.status === 500 && failureBody === reportedServerErrorBody)
      );
    throw new BrowserDataResponseError(response.status, expected ? "expected" : "unexpected", error);
  }
}

export function reportBrowserDataRequestError(issue: GenericLoggedIssue, error: unknown): void {
  const responseError = error instanceof BrowserDataResponseError ? error : undefined;
  if (responseError?.disposition === "expected") return;
  const cause: unknown = responseError ? responseError.cause : error;
  if (cause instanceof MissingCsrfTokenError || (cause instanceof Error && cause.name === "AbortError")) return;
  captureLoggedError({
    issue,
    error: cause instanceof Error ? cause : new Error("The browser data request was rejected."),
    status: responseError?.status,
  });
}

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
  const sanitize = createSentryBeforeSend(policy);
  const dedupe = Sentry.dedupeIntegration();

  Sentry.init({
    ...config,
    // The default Next integration can remove an origin before the allowlist checks it.
    defaultIntegrations: false,
    stackParser: Sentry.defaultStackParser,
    integrations: [
      Sentry.globalHandlersIntegration(),
      {
        ...dedupe,
        processEvent: (event, hint, client) =>
          isChatRequestFailureEvent(event) || !dedupe.processEvent ? event : dedupe.processEvent(event, hint, client),
      },
      Sentry.linkedErrorsIntegration(),
    ],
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

      const root = browser.document.documentElement;
      const activeRoot = root && !root.inert ? root : undefined;
      const userId = activeRoot?.dataset.sentryUserId;
      const anonymousEvent = {
        ...annotateSentryExceptionCodes(event, hint.originalException),
        user: isSentryUserId(userId) ? { id: userId } : undefined,
        transaction: activeRoot ? getBrowserPageRoute(browser.location.pathname) : undefined,
      };
      return isChatRequestFailureEvent(event) ? sanitize(anonymousEvent) : anonymousEvent;
    },
    transport: createSentryErrorTransport(transport, policy),
  });
}

export function captureNextBrowserError(error: Error): void {
  if (Sentry.getClient() && !isNextServerError(error)) Sentry.captureException(error);
}
