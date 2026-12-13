import type { Exception } from "@sentry/core";

// Review each complete literal before adding it. Prefix matches only select policy-owned descriptions.
const APPROVED_MESSAGES: ReadonlySet<string> = new Set([
  "Chat run recovery saved an interrupted reply after the heartbeat expired or was missing.",
  "COGNITO_REGION is not configured",
  "JWT verification requires COGNITO_USER_POOL_ID",
  "Failed to fetch Cognito signing keys.",
  "Cognito GetTokensFromRefreshToken failed",
  "Cognito GetTokensFromRefreshToken did not return AuthenticationResult",
  "Cognito GetTokensFromRefreshToken returned no IdToken",
  "Cognito GetTokensFromRefreshToken returned an invalid RefreshToken",
  "Cognito ID token is missing its subject",
  "Cognito ID token is missing its browser client ID",
  "Cognito ID token is missing its expiry",
  "Cognito ID token has an invalid not-before time",
  "Cognito ID token is missing its email",
  "Cognito ID token is missing its boolean email_verified claim",
  "Refreshed Cognito ID token has a different browser client",
  "Refreshed Cognito ID token has a different subject",
  "Account deletion status returned no boolean",
  "Login request failed before a response was received.",
  "Login response body could not be read.",
  "Login response was not valid JSON.",
  "Login response did not match the success contract.",
  "Failed to load business account state: query returned no row",
  "OAuth server is not configured: OAUTH_ISSUER and OAUTH_RESOURCE are required",
  "invalid_website_analytics_coverage_command",
  "useChatLayout must be used within a ChatLayoutProvider",
  "useFilteredMode must be used within a FilteredModeProvider",
  "Failed to fetch",
  "fetch failed",
  "Load failed",
  "NetworkError when attempting to fetch resource.",
  "ResizeObserver loop completed with undelivered notifications.",
  "ResizeObserver loop limit exceeded",
  "Script error.",
  "The operation was aborted.",
]);

const ERROR_TYPES: ReadonlyMap<string, string> = new Map([
  ["Error", "An application error occurred."],
  ["AggregateError", "Multiple errors occurred."],
  ["EvalError", "JavaScript evaluation failed."],
  ["RangeError", "A value was outside the allowed range."],
  ["ReferenceError", "A JavaScript reference could not be resolved."],
  ["SyntaxError", "Parsing failed because of invalid syntax."],
  ["TypeError", "An operation received an incompatible value."],
  ["URIError", "URI encoding or decoding failed."],
  ["AbortError", "An operation was aborted."],
  ["DOMException", "A browser operation failed."],
  ["TimeoutError", "An operation timed out."],
  ["ChunkLoadError", "A JavaScript chunk failed to load."],
  ["UnhandledRejection", "A promise was rejected without a handler."],
]);

const ERROR_FAMILIES: readonly (readonly [RegExp, string])[] = [
  [/^Cannot (?:read|set) properties of null(?: |$)/u, "An operation accessed a property of null."],
  [/^Cannot (?:read|set) properties of undefined(?: |$)/u, "An operation accessed a property of undefined."],
  [/^(?:Loading chunk |Failed to load chunk |Failed to fetch dynamically imported module: |Importing a module script failed)/u,
    "A JavaScript chunk failed to load."],
];

const REACT_HYDRATION_PRODUCTION =
  /^Minified React error #418; visit https:\/\/react\.dev\/errors\/418(?=[? ]|$)(?:\?args\[\]=(text|HTML)(?=[& ]|$))?/u;
const REACT_HYDRATION_DEVELOPMENT = /^Hydration failed because the server rendered (text|HTML) didn't match the client\./u;
const REACT_HYDRATION_DESCRIPTION = "React error #418 (hydration mismatch).";
const REACT_HYDRATION_DESCRIPTIONS: ReadonlyMap<string, string> = new Map([
  ["text", "React error #418 (hydration text mismatch)."],
  ["HTML", "React error #418 (hydration HTML mismatch)."],
]);
const FAMILY_DESCRIPTIONS: ReadonlySet<string> = new Set([
  ...ERROR_FAMILIES.map(([, description]) => description),
  REACT_HYDRATION_DESCRIPTION,
  ...REACT_HYDRATION_DESCRIPTIONS.values(),
]);

const NETWORK_CODES: ReadonlyMap<string, string> = new Map([
  ["EAI_AGAIN", "DNS lookup failed temporarily."],
  ["ECONNREFUSED", "A network connection was refused."],
  ["ECONNRESET", "A peer reset the network connection."],
  ["ENOTFOUND", "DNS lookup could not resolve a host."],
  ["EPIPE", "A write attempted to use a closed connection."],
  ["ETIMEDOUT", "A network operation timed out."],
  ["UND_ERR_CONNECT_TIMEOUT", "A fetch connection timed out."],
  ["UND_ERR_SOCKET", "The socket closed during a fetch."],
]);
const CODE_DESCRIPTIONS: ReadonlyMap<string, string> = new Map([
  ...NETWORK_CODES,
  ["ERR_INVALID_ARG_TYPE", "A Node.js operation received an argument of the wrong type."],
  ["23505", "A database uniqueness constraint was violated."],
  ["40001", "A database transaction could not be serialized."],
  ["40P01", "The database detected a deadlock."],
  ["42501", "The database denied permission for an operation."],
  ["57014", "A database statement was canceled."],
]);

export function sentryErrorType(type: string | undefined): string {
  return typeof type === "string" && ERROR_TYPES.has(type) ? type : "Error";
}

export function knownSentryErrorCode(code: unknown): string | undefined {
  return typeof code === "string" && CODE_DESCRIPTIONS.has(code) ? code : undefined;
}

export const LOGGED_ISSUE_ORIGINAL_EXCEPTION: unique symbol = Symbol("logged-issue-original-exception");

function ownDataProperty(target: unknown, property: string | symbol): unknown {
  if (typeof target !== "object" || target === null) return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(target, property);
    return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
  } catch {
    // Proxies can reject descriptor inspection. Skip their diagnostics.
    return undefined;
  }
}

function linkedOriginal(parent: unknown, source: string | undefined): unknown {
  if (source === "cause" || source === "error" || source === "suppressed") return ownDataProperty(parent, source);
  const index = typeof source === "string" ? /^errors\[(\d{1,6})\]$/u.exec(source)?.[1] : undefined;
  return index === undefined ? undefined : ownDataProperty(ownDataProperty(parent, "errors"), index);
}

function hasErrorPrototype(value: unknown): value is Error {
  try {
    return value instanceof Error;
  } catch {
    // A proxy may reject inspection of its prototype chain.
    return false;
  }
}

export function originalSentryExceptionCodes(exceptions: readonly Exception[], original: unknown): ReadonlyMap<number, string> {
  const codes = new Map<number, string>();
  if (exceptions.length === 0 || typeof original !== "object" || original === null) return codes;

  // LinkedErrors prepends children and assigns the captured exception ID 0.
  const rootIndex = exceptions.length - 1;
  // For synthetic exceptions the SDK can use a different object's stack.
  if (exceptions[rootIndex]?.mechanism?.synthetic === true) return codes;
  const originalError = ownDataProperty(original, LOGGED_ISSUE_ORIGINAL_EXCEPTION) ?? original;
  if (!hasErrorPrototype(originalError)) return codes;
  const rootCode = knownSentryErrorCode(ownDataProperty(originalError, "code"));
  if (rootCode) codes.set(rootIndex, rootCode);
  if (exceptions[rootIndex]?.mechanism?.exception_id !== 0) return codes;

  const originals = new Map<number, unknown>([[0, originalError]]);
  for (let index = rootIndex - 1; index >= 0; index -= 1) {
    const mechanism = exceptions[index]?.mechanism;
    if (mechanism?.type !== "chained") continue;
    const { exception_id: id, parent_id: parentId, source } = mechanism;
    if (id === undefined || parentId === undefined || !Number.isSafeInteger(id) || id <= parentId || originals.has(id)) continue;

    const linked = linkedOriginal(originals.get(parentId), source);
    if (typeof linked !== "object" || linked === null) continue;
    originals.set(id, linked);
    const code = knownSentryErrorCode(ownDataProperty(linked, "code"));
    if (code) codes.set(index, code);
  }
  return codes;
}

export function describeSentryError(
  value: string | undefined,
  type: string,
  code: string | undefined,
): { value: string; code?: string } {
  const message = typeof value === "string" ? value : "";
  const networkCode = /^(?:(?:connect|getaddrinfo|read|write) )?([A-Z_]{2,24})(?: |$)/u.exec(message)?.[1];
  const safeCode = knownSentryErrorCode(code) ?? (networkCode && NETWORK_CODES.has(networkCode) ? networkCode : undefined);

  if (APPROVED_MESSAGES.has(message) || FAMILY_DESCRIPTIONS.has(message)) return { value: message, code: safeCode };
  const codeDescription = safeCode ? CODE_DESCRIPTIONS.get(safeCode) : undefined;
  if (codeDescription) return { value: codeDescription, code: safeCode };
  const hydration = REACT_HYDRATION_PRODUCTION.exec(message) ?? REACT_HYDRATION_DEVELOPMENT.exec(message);
  if (hydration) return { value: REACT_HYDRATION_DESCRIPTIONS.get(hydration[1]) ?? REACT_HYDRATION_DESCRIPTION };
  for (const [pattern, description] of ERROR_FAMILIES) {
    if (pattern.test(message)) return { value: description };
  }
  return { value: ERROR_TYPES.get(type) ?? "An application error occurred." };
}
