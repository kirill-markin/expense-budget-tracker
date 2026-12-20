import type { DebugImage, ErrorEvent, Event, EventHint, Exception, SeverityLevel, StackFrame, Stacktrace } from "@sentry/core";

import { parseSentryReleaseMetadata, type SentryReleaseMetadata } from "./config.js";
import { describeSentryError, knownSentryErrorCode, originalSentryExceptionCodes, sentryErrorType } from "./errorDiagnostics.js";
import { isSentryUserId, sanitizeSentryTransaction } from "./eventContext.js";
import { isChatRequestFailureEvent, sanitizeChatRequestFailure } from "./loggedIssues/chatRequest.js";
import { createEcbStalenessWarning } from "./loggedIssues/ecbStaleness.js";
import { isLoggedIssue, LOGGED_ISSUE_TAG } from "./loggedIssues/index.js";
import { FX_PARTIAL_FAILURE_ISSUE } from "./loggedIssues/lambda.js";
import { CHAT_REQUEST_FAILED_ISSUE } from "./loggedIssues/web-browser.js";
import { createStackArtifactLookup, findStackArtifact, type SentryArtifactInventory, type StackArtifactLookup } from "./stackPaths.js";

const SERVICES = [
  "web", "admin", "auth", "fx", "authorizer", "api", "mcp", "admin-reader", "sandbox", "signup", "email",
  "website-analytics-collector", "website-analytics-writer", "website-analytics-coverage",
] as const;
export type SentryService = typeof SERVICES[number];

export type SentryEventPolicyOptions = Readonly<{
  service: SentryService;
  metadata: SentryReleaseMetadata;
  artifacts: SentryArtifactInventory;
}>;

export type SentryBeforeSend = (event: Event, hint?: EventHint) => ErrorEvent | null;
type Mechanism = NonNullable<Exception["mechanism"]>;

const MECHANISM_TYPES: ReadonlySet<string> = new Set([
  "generic", "onerror", "onunhandledrejection", "chained", "auto.core.linked_errors",
  "auto.browser.global_handlers.onerror", "auto.browser.global_handlers.onunhandledrejection",
  "auto.function.aws_serverless.handler", "auto.function.nextjs.on_request_error", "auto.function.nextjs.proxy",
]);
const LEVELS: ReadonlySet<SeverityLevel> = new Set(["fatal", "error", "warning", "log", "info", "debug"]);
const EVENT_ID_PATTERN = /^[a-f0-9]{32}$/iu;

function stackPosition(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function sanitizeStacktrace(stacktrace: Stacktrace | undefined, artifacts: StackArtifactLookup): Stacktrace | undefined {
  const sourceFrames = stacktrace?.frames;
  if (!Array.isArray(sourceFrames)) return undefined;

  const frames: StackFrame[] = [];
  for (const frame of sourceFrames) {
    const filename = findStackArtifact(artifacts, frame?.filename);
    const absolutePath = findStackArtifact(artifacts, frame?.abs_path);
    const artifact = filename ?? absolutePath;
    if (!artifact || (filename && absolutePath && filename !== absolutePath)) continue;

    const { lineno, colno, in_app } = frame;
    frames.push({
      filename: artifact.codeFile,
      abs_path: absolutePath?.codeFile,
      lineno: stackPosition(lineno),
      colno: stackPosition(colno),
      in_app: typeof in_app === "boolean" ? in_app : undefined,
    });
  }

  return frames.length > 0 ? { frames } : undefined;
}

function sanitizeMechanism(mechanism: Mechanism | undefined, code: string | undefined): Mechanism | undefined {
  const incoming = mechanism && typeof mechanism === "object" ? mechanism : undefined;
  if (!incoming && !code) return undefined;
  const { type, handled, synthetic, is_exception_group, exception_id, parent_id, source } = incoming ?? {};

  return {
    type: typeof type === "string" && MECHANISM_TYPES.has(type) ? type : "generic",
    handled: typeof handled === "boolean" ? handled : undefined,
    synthetic: typeof synthetic === "boolean" ? synthetic : undefined,
    is_exception_group: typeof is_exception_group === "boolean" ? is_exception_group : undefined,
    exception_id: stackPosition(exception_id),
    parent_id: stackPosition(parent_id),
    source: typeof source === "string" && /^(?:cause|error|suppressed|errors\[\d{1,6}\])$/u.test(source) ? source : undefined,
    data: code ? { code } : undefined,
  };
}

export function annotateSentryExceptionCodes<T extends Event>(event: T, original: unknown): T {
  const exceptions = event.exception?.values;
  if (!Array.isArray(exceptions)) return event;
  const codes = originalSentryExceptionCodes(exceptions, original);
  if (codes.size === 0) return event;

  return {
    ...event,
    exception: {
      values: exceptions.map((exception, index) => {
        const code = codes.get(index);
        return code ? { ...exception, mechanism: sanitizeMechanism(exception.mechanism, code) } : exception;
      }),
    },
  };
}

function sanitizeException(exception: Exception, artifacts: StackArtifactLookup, originalCode: string | undefined): Exception {
  const type = sentryErrorType(exception?.type);
  const mechanism = exception?.mechanism;
  const { value, code } = describeSentryError(
    exception?.value, type, originalCode ?? knownSentryErrorCode(mechanism?.data?.code),
  );
  return {
    type,
    value,
    stacktrace: sanitizeStacktrace(exception?.stacktrace, artifacts),
    mechanism: sanitizeMechanism(mechanism, code),
  };
}

function safeEventHeader(event: Event): ErrorEvent {
  const { event_id, timestamp, platform, level } = event;
  return {
    type: undefined,
    event_id: typeof event_id === "string" && EVENT_ID_PATTERN.test(event_id) ? event_id : undefined,
    timestamp: typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp > 0 ? timestamp : undefined,
    platform: platform === "node" || platform === "javascript" ? platform : undefined,
    level: level && LEVELS.has(level) ? level : undefined,
  };
}

function safeEventContext(event: Event, service: SentryService, metadata: SentryReleaseMetadata): ErrorEvent {
  const userId = event.user?.id;
  const safeTransaction = service === "web" ? sanitizeSentryTransaction(event.transaction) : undefined;
  return {
    ...safeEventHeader(event),
    ...metadata,
    ...(isSentryUserId(userId) && { user: { id: userId } }),
    ...(safeTransaction && { transaction: safeTransaction }),
  };
}

export function sanitizeStoredChatRequestEvent(event: Event, trustedMetadata: SentryReleaseMetadata): ErrorEvent | null {
  if (
    !event || typeof event !== "object" || event.tags?.service !== "web" || !isChatRequestFailureEvent(event)
    || event.environment !== trustedMetadata.environment
  ) return null;

  const { release } = event;
  const metadata: SentryReleaseMetadata = {
    environment: trustedMetadata.environment,
    release: release === trustedMetadata.release ? release : undefined,
  };

  const failure = sanitizeChatRequestFailure(event);
  return failure && { ...safeEventContext(event, "web", metadata), ...failure };
}

export function createSentryBeforeSend({ service, metadata, artifacts }: SentryEventPolicyOptions): SentryBeforeSend {
  if (!SERVICES.includes(service)) throw new Error("Unsupported Sentry service.");
  const releaseMetadata = parseSentryReleaseMetadata(metadata);
  const getArtifacts = createStackArtifactLookup(artifacts);

  return (event: Event, hint?: EventHint): ErrorEvent | null => {
    if (!event || typeof event !== "object" || event.type !== undefined) return null;

    const { level, message } = event;
    const issueTag = event.tags?.[LOGGED_ISSUE_TAG];
    if (issueTag === FX_PARTIAL_FAILURE_ISSUE && level === "warning" && event.tags?.fx_source !== undefined) {
      if (service !== "fx" || event.tags.fx_source !== "ecb") return null;
      const staleness = createEcbStalenessWarning(event.extra?.expected_date, event.extra?.stale_currencies);
      return staleness && { ...safeEventHeader(event), ...releaseMetadata, ...staleness };
    }

    const context = safeEventContext(event, service, releaseMetadata);
    if (issueTag === CHAT_REQUEST_FAILED_ISSUE) {
      if (service !== "web" || !isChatRequestFailureEvent(event)) return null;
      const chatFailure = sanitizeChatRequestFailure(event);
      return chatFailure && { ...context, ...chatFailure };
    }

    const lookup: StackArtifactLookup = getArtifacts();
    const sourceExceptions = event.exception?.values;
    const exceptions: Exception[] = [];
    if (Array.isArray(sourceExceptions)) {
      const codes = hint && originalSentryExceptionCodes(sourceExceptions, hint.originalException);
      for (let index = 0; index < sourceExceptions.length; index += 1) {
        exceptions.push(sanitizeException(sourceExceptions[index], lookup, codes?.get(index)));
      }
    }
    const images: Map<string, DebugImage> = new Map();
    for (const exception of exceptions) {
      for (const frame of exception.stacktrace?.frames ?? []) {
        const codeFile: string | undefined = frame.abs_path ?? frame.filename;
        const debugId: string | undefined = codeFile ? lookup.get(codeFile)?.debugId : undefined;
        if (codeFile && debugId) images.set(codeFile, { type: "sourcemap", code_file: codeFile, debug_id: debugId });
      }
    }

    const issue = (level === "warning" || level === "error") && isLoggedIssue(issueTag) ? issueTag : undefined;
    const status = event.tags?.http_status;
    const httpStatus = issue && level === "error"
      && typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
      ? status : undefined;
    const useDefaultGrouping: boolean = level === "error" && exceptions.some(({ stacktrace }) => stacktrace !== undefined);
    return {
      ...context,
      tags: {
        service,
        ...(issue && { [LOGGED_ISSUE_TAG]: issue }),
        ...(httpStatus !== undefined && { http_status: httpStatus }),
      },
      ...(exceptions.length > 0
        ? { exception: { values: exceptions } }
        : { message: describeSentryError(message, "Error", undefined).value }),
      ...(issue && { fingerprint: useDefaultGrouping ? ["{{ default }}", issue] : [issue] }),
      ...(issue && level === "warning" && { message: issue }),
      ...(images.size > 0 && { debug_meta: { images: [...images.values()] } }),
    };
  };
}
