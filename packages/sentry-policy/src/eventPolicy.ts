import type { DebugImage, ErrorEvent, Event, Exception, SeverityLevel, StackFrame, Stacktrace } from "@sentry/core";

import { parseSentryReleaseMetadata, type SentryReleaseMetadata } from "./config.js";
import { isLoggedIssue, LOGGED_ISSUE_TAG } from "./loggedIssues/index.js";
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

export type SentryBeforeSend = (event: Event) => ErrorEvent | null;
type Mechanism = NonNullable<Exception["mechanism"]>;

const ERROR_TYPES: ReadonlySet<string> = new Set([
  "Error", "AggregateError", "EvalError", "RangeError", "ReferenceError", "SyntaxError", "TypeError", "URIError",
  "AbortError", "DOMException", "TimeoutError",
]);
const LEVELS: ReadonlySet<SeverityLevel> = new Set(["fatal", "error", "warning", "log", "info", "debug"]);
const EVENT_ID_PATTERN = /^[a-f0-9]{32}$/iu;
const PRIVATE_ERROR_VALUE = "Error details withheld";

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

function sanitizeMechanism(mechanism: Mechanism | undefined): Mechanism | undefined {
  if (!mechanism || typeof mechanism !== "object") return undefined;
  const { handled, synthetic, is_exception_group, exception_id, parent_id, source } = mechanism;

  return {
    type: "generic",
    handled: typeof handled === "boolean" ? handled : undefined,
    synthetic: typeof synthetic === "boolean" ? synthetic : undefined,
    is_exception_group: typeof is_exception_group === "boolean" ? is_exception_group : undefined,
    exception_id: stackPosition(exception_id),
    parent_id: stackPosition(parent_id),
    source: typeof source === "string" && /^(?:cause|errors\[\d{1,6}\])$/u.test(source) ? source : undefined,
  };
}

function sanitizeException(exception: Exception, artifacts: StackArtifactLookup): Exception {
  const type = exception?.type;
  return {
    type: typeof type === "string" && ERROR_TYPES.has(type) ? type : "Error",
    value: PRIVATE_ERROR_VALUE,
    stacktrace: sanitizeStacktrace(exception?.stacktrace, artifacts),
    mechanism: sanitizeMechanism(exception?.mechanism),
  };
}

export function createSentryBeforeSend({ service, metadata, artifacts }: SentryEventPolicyOptions): SentryBeforeSend {
  if (!SERVICES.includes(service)) throw new Error("Unsupported Sentry service.");
  const { environment, release } = parseSentryReleaseMetadata(metadata);
  const getArtifacts = createStackArtifactLookup(artifacts);

  return (event: Event): ErrorEvent | null => {
    if (!event || typeof event !== "object" || event.type !== undefined) return null;

    const lookup: StackArtifactLookup = getArtifacts();
    const sourceExceptions = event.exception?.values;
    const exceptions: Exception[] = [];
    if (Array.isArray(sourceExceptions)) {
      for (const exception of sourceExceptions) exceptions.push(sanitizeException(exception, lookup));
    }
    const images: Map<string, DebugImage> = new Map();
    for (const exception of exceptions) {
      for (const frame of exception.stacktrace?.frames ?? []) {
        const codeFile: string | undefined = frame.abs_path ?? frame.filename;
        const debugId: string | undefined = codeFile ? lookup.get(codeFile)?.debugId : undefined;
        if (codeFile && debugId) images.set(codeFile, { type: "sourcemap", code_file: codeFile, debug_id: debugId });
      }
    }

    const { event_id, timestamp, platform, level } = event;
    const issueTag = event.tags?.[LOGGED_ISSUE_TAG];
    const issue = (level === "warning" || level === "error") && isLoggedIssue(issueTag) ? issueTag : undefined;
    const useDefaultGrouping: boolean = level === "error" && exceptions.some(({ stacktrace }) => stacktrace !== undefined);
    return {
      type: undefined,
      event_id: typeof event_id === "string" && EVENT_ID_PATTERN.test(event_id) ? event_id : undefined,
      timestamp: typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp > 0 ? timestamp : undefined,
      platform: platform === "node" || platform === "javascript" ? platform : undefined,
      level: level && LEVELS.has(level) ? level : undefined,
      environment,
      release,
      tags: issue ? { service, [LOGGED_ISSUE_TAG]: issue } : { service },
      ...(exceptions.length > 0 ? { exception: { values: exceptions } } : { message: PRIVATE_ERROR_VALUE }),
      ...(issue && { fingerprint: useDefaultGrouping ? ["{{ default }}", issue] : [issue] }),
      ...(issue && level === "warning" && { message: issue }),
      ...(images.size > 0 && { debug_meta: { images: [...images.values()] } }),
    };
  };
}
