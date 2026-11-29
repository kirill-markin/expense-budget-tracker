/**
 * Next.js proxy: auth gate, user identity extraction, CSRF check, security headers.
 * (Renamed from middleware.ts — the "middleware" convention was deprecated in Next.js 16.)
 *
 * AUTH_MODE=none    — explicitly enabled local dev/test only; userId is hardcoded to 'local'.
 * AUTH_MODE=cognito — reads IdToken from `session` cookie, verifies via CognitoJwtVerifier,
 *                     extracts the `sub` claim as userId. Unauthenticated users are
 *                     redirected to the auth service (auth.*) for login.
 *                     Expired tokens are refreshed inline (no GET redirect).
 * AUTH_MODE=proxy_jwt — an upstream proxy authenticates the user and forwards a signed
 *                     JWT in the AUTH_PROXY_JWT_HEADER header, verified against
 *                     AUTH_PROXY_JWKS_URL. Vendor-neutral: Cloudflare Access and any
 *                     equivalent gateway are configuration. Requests without a valid
 *                     token get 401, never a redirect: login belongs to the proxy.
 *
 * The resolved userId is forwarded as x-user-id and, once established, the
 * active workspace is forwarded as x-workspace-id to downstream route
 * handlers. /api/live and /api/health are always exempt from auth.
 * Capability-authenticated paths are exempt from auth and CSRF in every mode:
 * their caller is server-side code holding a signed capability, not a browser.
 */
import { isSentryUserId } from "@expense-budget-tracker/sentry-policy";
import { decomposeUnverifiedJwt } from "aws-jwt-verify/jwt";
import { NextRequest, NextResponse } from "next/server";
import { BROWSER_LOGOUT_RETURN_PATH, CHAT_SANDBOX_SQL_ROUTE_PATH } from "@expense-budget-tracker/agent-shared";
import {
  BROWSER_SIGN_IN_COOKIE_NAME,
  readBrowserSignInMarker,
} from "@expense-budget-tracker/agent-shared/browser-cognito-clients";
import {
  createProxyJwtAuthenticatorFromEnv,
  extractProxyJwtToken,
  PROXY_JWT_UNAUTHORIZED_MESSAGE,
  type ProxyJwtAuthenticator,
} from "@expense-budget-tracker/agent-shared/proxy-jwt";
import { appendBrowserSessionCookies, refreshTokens, verifyBrowserSession } from "@/server/cognitoAuth";
import { log } from "@/server/logger";
import {
  ACCOUNT_DELETION_RECEIPT_COOKIE,
  BROWSER_LOGOUT_COOKIE,
  BROWSER_SIGN_IN_MARKER_HEADER,
  clearAccountDeletionReceiptCookie,
  clearAuthCookies,
  clearBrowserLogoutCookie,
  setAccountDeletionReceiptCookies,
} from "@/server/cookies";
import { LOCAL_USER_EMAIL } from "@/server/users";
import { getConfiguredAuthMode, type AuthMode } from "@/server/authMode";
import { readBrowserSentryConfig } from "@/lib/sentryBrowserConfig";
import { SENTRY_SESSION_PATH, SENTRY_SESSION_USER_ID_HEADER } from "@/lib/sentrySession";
import { ACTIVE_WORKSPACE_RELOAD_MESSAGE } from "@/server/workspaceErrors";
import {
  ACCOUNT_DELETION_PATH,
  ACCOUNT_DELETION_QUERY_PARAM,
  ACCOUNT_DELETION_READY_HEADER,
  ACCOUNT_DELETION_RECEIPT_PATH,
  ACCOUNT_DELETION_RETURN_PATH,
  AUTH_TIME_HEADER,
} from "@/lib/accountDeletion";
import { getAccountDeletionState, type AccountDeletionState } from "@/server/accountDeletionStore";
import { buildBrowserLoginUrl } from "@/server/browserLogin";
import { USER_ID_HEADER } from "@/server/userId";

const LOCAL_USER_ID = "local";
const LOCAL_WORKSPACE_ID = "local";
const WORKSPACE_ID_HEADER = "x-workspace-id";
const USER_EMAIL_HEADER = "x-user-email";
const USER_EMAIL_VERIFIED_HEADER = "x-user-email-verified";
const REQUEST_PATH_HEADER = "x-request-path";
const CSRF_COOKIE_NAME = "__Host-csrf";
const CSRF_HEADER_NAME = "x-csrf-token";
const WORKSPACE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CSRF_TOKEN_RE = /^[0-9a-f]{64}$/;
const WORKSPACE_BOOTSTRAP_PATH = "/api/workspaces/bootstrap";
const COGNITO_REFRESH_PATH = "/api/auth/refresh";

const PUBLIC_PATHS: ReadonlyArray<string> = [
  "/api/auth/logout",
  "/api/agent",
  "/api/live",
  "/api/health",
  "/.well-known/agent.json",
  ACCOUNT_DELETION_RECEIPT_PATH,
];
/**
 * The route verifies its own signed capability and reads no identity header,
 * so neither a session nor a CSRF token applies to it.
 */
const CAPABILITY_AUTHENTICATED_PATHS: ReadonlyArray<string> = [
  CHAT_SANDBOX_SQL_ROUTE_PATH,
];
const PUBLIC_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /^\/share\/monthly\/[^/]+$/u,
  /^\/api\/share\/monthly\/[^/]+$/u,
];

const buildAuthRedirectUrl = (request: NextRequest): URL => {
  const { pathname, search, searchParams } = request.nextUrl;
  let returnPath = pathname + search;
  // Older tabs may reload their current page when the POST clears the session cookies.
  if (isReadRequest(request) && !pathname.startsWith("/api/")) {
    const action = request.cookies.get(BROWSER_LOGOUT_COOKIE)?.value;
    if (action === "delete-account") returnPath = ACCOUNT_DELETION_RETURN_PATH;
    else if (action === "logout") returnPath = BROWSER_LOGOUT_RETURN_PATH;
  }
  return buildBrowserLoginUrl(returnPath, searchParams, request.headers);
};

const getAuthMode = (): AuthMode => {
  const authMode = getConfiguredAuthMode(process.env);
  if (authMode === "cognito" && (process.env.CORS_ORIGIN ?? "") === "") {
    throw new Error("CORS_ORIGIN must be set when AUTH_MODE=cognito");
  }
  return authMode;
};

let proxyJwtAuthenticator: ProxyJwtAuthenticator | undefined;

/** Built once per runtime instance so the JWKS is fetched and cached once. */
const getProxyJwtAuthenticator = (): ProxyJwtAuthenticator => {
  if (proxyJwtAuthenticator === undefined) {
    proxyJwtAuthenticator = createProxyJwtAuthenticatorFromEnv(process.env);
  }
  return proxyJwtAuthenticator;
};

const SECURITY_HEADERS: ReadonlyArray<[string, string]> = [
  ["X-Content-Type-Options", "nosniff"],
  ["X-Frame-Options", "DENY"],
  ["Referrer-Policy", "strict-origin-when-cross-origin"],
  ["X-DNS-Prefetch-Control", "off"],
  ["Permissions-Policy", "camera=(), microphone=(self), geolocation=()"],
];

const buildCsp = (nonce: string): string => {
  const isDev = process.env.NODE_ENV === "development";
  const origin = process.env.CORS_ORIGIN ?? "";
  const sentry = readBrowserSentryConfig();
  const sentryConnectSource = sentry ? ` ${new URL(sentry.dsn).origin}` : "";
  const directives: Array<string> = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "style-src-elem 'self'",
    "img-src 'self' blob: data:",
    "font-src 'self'",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    `connect-src 'self'${sentryConnectSource}`,
    "frame-src 'none'",
    "frame-ancestors 'none'",
  ];
  if (origin.startsWith("https://")) {
    directives.push("upgrade-insecure-requests");
  }
  return directives.join("; ");
};

const addSecurityHeaders = (response: NextResponse, nonce: string, csp?: string): void => {
  for (const [key, value] of SECURITY_HEADERS) {
    response.headers.set(key, value);
  }
  const origin = process.env.CORS_ORIGIN ?? "";
  if (origin.startsWith("https://")) {
    response.headers.set("Strict-Transport-Security", "max-age=63072000; includeSubDomains");
  }
  response.headers.set("Content-Security-Policy", csp ?? buildCsp(nonce));
};

/**
 * CSRF check for mutating requests (POST/PUT/DELETE/PATCH).
 *
 * Defence layers (checked in order, per OWASP CSRF Prevention Cheat Sheet):
 *   1. Sec-Fetch-Site — "cross-site" is always blocked.
 *   2. Origin header  — must match the exact app origin.
 *   3. Referer header — exact-origin fallback when Origin is missing.
 *   4. Double-submit token — X-CSRF-Token must match the app-scoped cookie.
 *
 * The check runs at the top of proxy() — before the public-path bypass — so all
 * mutating paths (including /api/auth/*) are CSRF-protected, except the
 * capability-authenticated paths, which carry no browser credential to forge.
 *
 * Rate limiting is handled at the infrastructure level (Cloudflare + AWS WAF
 * managed rule sets) and is not duplicated here.
 */
const checkCsrf = (request: NextRequest): boolean => {
  const method = request.method;
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;

  const csrfCookie = request.cookies.get(CSRF_COOKIE_NAME)?.value ?? "";
  const csrfHeader = request.headers.get(CSRF_HEADER_NAME) ?? "";
  if (
    !CSRF_TOKEN_RE.test(csrfCookie)
    || !CSRF_TOKEN_RE.test(csrfHeader)
    || csrfCookie !== csrfHeader
  ) {
    return false;
  }

  const allowedOrigin = process.env.CORS_ORIGIN ?? "";
  const secFetchSite = request.headers.get("sec-fetch-site");
  if (secFetchSite === "cross-site") {
    return false;
  }

  if (allowedOrigin === "") {
    return true;
  }

  const origin = request.headers.get("origin");
  if (origin !== null) {
    return origin === allowedOrigin;
  }

  const referer = request.headers.get("referer");
  if (referer !== null) {
    try {
      const refererOrigin = new URL(referer).origin;
      return refererOrigin === allowedOrigin;
    } catch {
      return false;
    }
  }
  return false;
};

type VerifiedIdentity = Readonly<{
  userId: string;
  email: string;
  emailVerified: boolean;
  authTime?: number;
}>;

const forwardWithIdentity = (
  request: NextRequest,
  identity: VerifiedIdentity,
  workspaceId: string | null,
  nonce: string,
  accountDeletionState?: AccountDeletionState,
  signInMarker?: string,
): NextResponse => {
  const csp = buildCsp(nonce);
  const headers = new Headers(request.headers);
  headers.set(USER_ID_HEADER, identity.userId);
  if (workspaceId === null) {
    headers.delete(WORKSPACE_ID_HEADER);
  } else {
    headers.set(WORKSPACE_ID_HEADER, workspaceId);
  }
  headers.set(USER_EMAIL_HEADER, identity.email);
  headers.set(USER_EMAIL_VERIFIED_HEADER, identity.emailVerified ? "true" : "false");
  headers.delete(AUTH_TIME_HEADER);
  if (identity.authTime !== undefined) headers.set(AUTH_TIME_HEADER, String(identity.authTime));
  headers.delete(ACCOUNT_DELETION_READY_HEADER);
  if (accountDeletionState === "available") headers.set(ACCOUNT_DELETION_READY_HEADER, "true");
  // Bind the document to the incoming session, before any response cookies merge into the render.
  headers.delete(BROWSER_SIGN_IN_MARKER_HEADER);
  if (signInMarker !== undefined) headers.set(BROWSER_SIGN_IN_MARKER_HEADER, signInMarker);
  headers.set(REQUEST_PATH_HEADER, request.nextUrl.pathname + request.nextUrl.search);
  headers.set("x-nonce", nonce);
  headers.set("Content-Security-Policy", csp);
  const response = NextResponse.next({ request: { headers } });
  addSecurityHeaders(response, nonce, csp);
  maybeAttachCsrfCookie(request, response);
  if (accountDeletionState === "available" && request.cookies.has(ACCOUNT_DELETION_RECEIPT_COOKIE)) {
    clearAccountDeletionReceiptCookie(response.headers);
  }
  if (accountDeletionState === "available" && signInMarker !== undefined && request.cookies.has(BROWSER_LOGOUT_COOKIE)) {
    clearBrowserLogoutCookie(response.headers);
  }
  return response;
};

/** Forwarded identity headers are dropped, so a caller cannot inject one. */
const forwardWithoutIdentity = (request: NextRequest, nonce: string): NextResponse => {
  const csp = buildCsp(nonce);
  const headers = new Headers(request.headers);
  headers.delete(USER_ID_HEADER);
  headers.delete(WORKSPACE_ID_HEADER);
  headers.delete(USER_EMAIL_HEADER);
  headers.delete(USER_EMAIL_VERIFIED_HEADER);
  headers.delete(AUTH_TIME_HEADER);
  headers.delete(ACCOUNT_DELETION_READY_HEADER);
  headers.delete(BROWSER_SIGN_IN_MARKER_HEADER);
  headers.set(REQUEST_PATH_HEADER, request.nextUrl.pathname + request.nextUrl.search);
  headers.set("x-nonce", nonce);
  headers.set("Content-Security-Policy", csp);
  const response = NextResponse.next({ request: { headers } });
  addSecurityHeaders(response, nonce, csp);
  return response;
};

export const isPublicPath = (pathname: string): boolean =>
  PUBLIC_PATHS.includes(pathname)
  || PUBLIC_PATH_PATTERNS.some((pattern: RegExp): boolean => pattern.test(pathname));

export const resolveWorkspaceIdFromCookie = (workspaceCookie: string | undefined): string | null =>
  (workspaceCookie !== undefined && workspaceCookie !== "" && WORKSPACE_ID_RE.test(workspaceCookie))
    ? workspaceCookie
    : null;

const resolveWorkspaceId = (request: NextRequest): string | null =>
  resolveWorkspaceIdFromCookie(request.cookies.get("workspace")?.value);

const buildWorkspaceBootstrapUrl = (request: NextRequest): URL => {
  const url = new URL(WORKSPACE_BOOTSTRAP_PATH, request.url);
  url.searchParams.set("returnTo", request.nextUrl.pathname + request.nextUrl.search);
  return url;
};

const generateCsrfToken = (): string =>
  `${crypto.randomUUID()}${crypto.randomUUID()}`.replace(/-/g, "");

const buildCsrfCookieHeader = (token: string, maxAge: number): string =>
  `${CSRF_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; Secure; SameSite=Strict`;

const maybeAttachCsrfCookie = (request: NextRequest, response: NextResponse): void => {
  const existingToken = request.cookies.get(CSRF_COOKIE_NAME)?.value ?? "";
  if (CSRF_TOKEN_RE.test(existingToken)) {
    return;
  }
  response.headers.append("Set-Cookie", buildCsrfCookieHeader(generateCsrfToken(), 3024000));
};

const redirectToAuth = (request: NextRequest, nonce: string): NextResponse => {
  const redirectUrl = buildAuthRedirectUrl(request);
  const response = NextResponse.redirect(redirectUrl);
  clearAuthCookies(response.headers);
  addSecurityHeaders(response, nonce);
  return response;
};

const handleMissingWorkspaceCookie = (
  request: NextRequest,
  nonce: string,
): NextResponse => {
  if (request.method === "GET" || request.method === "HEAD") {
    const response = NextResponse.redirect(buildWorkspaceBootstrapUrl(request));
    addSecurityHeaders(response, nonce);
    return response;
  }

  const response = new NextResponse(ACTIVE_WORKSPACE_RELOAD_MESSAGE, { status: 409 });
  addSecurityHeaders(response, nonce);
  return response;
};

const isAccountDeletionReauth = (request: NextRequest): boolean =>
  request.method === "POST"
  && request.nextUrl.pathname === "/api/auth/logout"
  && request.nextUrl.searchParams.get(ACCOUNT_DELETION_QUERY_PARAM) === "1";

const isAccountDeletionAction = (request: NextRequest): boolean =>
  request.nextUrl.pathname === ACCOUNT_DELETION_PATH || isAccountDeletionReauth(request);

const isReadRequest = (request: NextRequest): boolean =>
  request.method === "GET" || request.method === "HEAD";

const accountDeletedResponse = (request: NextRequest, nonce: string): NextResponse => {
  const response = isReadRequest(request)
    ? NextResponse.redirect(new URL(ACCOUNT_DELETION_RECEIPT_PATH, request.url), 303)
    : new NextResponse("Account access has ended", { status: isAccountDeletionAction(request) ? 410 : 401 });
  response.headers.set("Cache-Control", "no-store");
  addSecurityHeaders(response, nonce);
  return response;
};

const rejectDeletedAccount = (request: NextRequest, nonce: string): NextResponse => {
  const response = accountDeletedResponse(request, nonce);
  setAccountDeletionReceiptCookies(response.headers);
  return response;
};

const needsOnlyIdentity = (pathname: string): boolean =>
  pathname === WORKSPACE_BOOTSTRAP_PATH || pathname === ACCOUNT_DELETION_PATH;

const requireAccountDeletionSignIn = (nonce: string): NextResponse => {
  const response = new NextResponse("Sign in again before deleting the account", { status: 428 });
  addSecurityHeaders(response, nonce);
  return response;
};

/**
 * Identity in proxy_jwt mode comes from the upstream proxy only. An absent or
 * invalid token is answered with 401 rather than a redirect, because this app
 * hosts no login flow in this mode.
 */
const handleProxyJwtRequest = async (
  request: NextRequest,
  nonce: string,
): Promise<NextResponse> => {
  const authenticator = getProxyJwtAuthenticator();

  let identity: VerifiedIdentity;
  try {
    const token = extractProxyJwtToken(request.headers, authenticator.headerName);
    identity = await authenticator.verify(token);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log({ domain: "auth", action: "proxy_auth_error", error: message });
    const response = new NextResponse(PROXY_JWT_UNAUTHORIZED_MESSAGE, { status: 401 });
    addSecurityHeaders(response, nonce);
    return response;
  }

  if (request.nextUrl.pathname === WORKSPACE_BOOTSTRAP_PATH) {
    return forwardWithIdentity(request, identity, resolveWorkspaceId(request), nonce);
  }

  const workspaceId = resolveWorkspaceId(request);
  if (workspaceId === null) {
    return handleMissingWorkspaceCookie(request, nonce);
  }

  return forwardWithIdentity(request, identity, workspaceId, nonce);
};

const verifySentrySessionUserId = async (request: NextRequest): Promise<string | undefined> => {
  try {
    const authMode = getAuthMode();
    if (authMode === "proxy_jwt") {
      const authenticator = getProxyJwtAuthenticator();
      const token = extractProxyJwtToken(request.headers, authenticator.headerName);
      const { userId } = await authenticator.verify(token);
      // The app allows clock skew for navigation, while this probe requires a live token.
      const { exp, nbf } = decomposeUnverifiedJwt(token).payload;
      const now = Date.now() / 1000;
      return typeof exp === "number" && exp > now && (nbf === undefined || nbf <= now) ? userId : undefined;
    }
    if (authMode !== "cognito") return undefined;

    const token = request.cookies.get("session")?.value;
    if (!token) return undefined;
    const { identity, expired } = await verifyBrowserSession(token);
    if (expired || !isSentryUserId(identity.userId)) return undefined;
    return await getAccountDeletionState(identity.userId) === "available" ? identity.userId : undefined;
  } catch {
    return undefined;
  }
};

const handleSentrySession = async (request: NextRequest, nonce: string): Promise<NextResponse> => {
  const headers = new Headers({ "Cache-Control": "no-store" });
  let status = 405;
  if (request.method === "HEAD") {
    const userId = await verifySentrySessionUserId(request);
    status = 401;
    if (isSentryUserId(userId)) {
      headers.set(SENTRY_SESSION_USER_ID_HEADER, userId);
      status = 204;
    }
  } else {
    headers.set("Allow", "HEAD");
  }

  const response = new NextResponse(null, { status, headers });
  addSecurityHeaders(response, nonce);
  return response;
};

const handleProxy = async (request: NextRequest): Promise<NextResponse> => {
  const { pathname } = request.nextUrl;
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");

  // Telemetry may verify the current session without refreshing or clearing it.
  if (pathname === SENTRY_SESSION_PATH) {
    return handleSentrySession(request, nonce);
  }

  if (CAPABILITY_AUTHENTICATED_PATHS.includes(pathname)) {
    return forwardWithoutIdentity(request, nonce);
  }

  if (!checkCsrf(request)) {
    const response = new NextResponse("CSRF validation failed", { status: 403 });
    addSecurityHeaders(response, nonce);
    return response;
  }

  const authMode = getAuthMode();
  const sessionCookie = request.cookies.get("session")?.value ?? "";
  const hasReceipt = authMode === "cognito"
    && sessionCookie === ""
    && request.cookies.get(ACCOUNT_DELETION_RECEIPT_COOKIE)?.value === "1";

  if (pathname === ACCOUNT_DELETION_RECEIPT_PATH) {
    const response = hasReceipt
      ? forwardWithoutIdentity(request, nonce)
      : NextResponse.redirect(new URL("/settings", request.url), 303);
    response.headers.set("Cache-Control", "no-store");
    if (!hasReceipt) addSecurityHeaders(response, nonce);
    return response;
  }

  if (authMode === "none") {
    return forwardWithIdentity(
      request,
      { userId: LOCAL_USER_ID, email: LOCAL_USER_EMAIL, emailVerified: true },
      LOCAL_WORKSPACE_ID,
      nonce,
    );
  }

  const deletionReauth = authMode === "cognito" && isAccountDeletionReauth(request);
  const isCognitoRefresh = authMode === "cognito" && pathname === COGNITO_REFRESH_PATH && request.method === "POST";
  if ((isPublicPath(pathname) && !deletionReauth) || isCognitoRefresh) {
    return forwardWithoutIdentity(request, nonce);
  }

  if (authMode === "proxy_jwt") {
    return handleProxyJwtRequest(request, nonce);
  }

  const deletionAction = isAccountDeletionAction(request);
  if (sessionCookie === "") {
    // A prefetched redirect or another tab may already have cleared the session.
    if (hasReceipt && (deletionAction || (isReadRequest(request) && !pathname.startsWith("/api/")))) {
      return accountDeletedResponse(request, nonce);
    }
    if (deletionAction) return requireAccountDeletionSignIn(nonce);
    const response = NextResponse.redirect(buildAuthRedirectUrl(request));
    addSecurityHeaders(response, nonce);
    return response;
  }

  let session: Awaited<ReturnType<typeof verifyBrowserSession>>;
  try {
    session = await verifyBrowserSession(sessionCookie);
  } catch (error) {
    if (deletionAction) return requireAccountDeletionSignIn(nonce);
    const message = error instanceof Error ? error.message : String(error);
    log({ domain: "auth", action: "proxy_auth_error", error: message });
    return redirectToAuth(request, nonce);
  }

  const { identity, expired: sessionExpired } = session;
  const signInMarker = readBrowserSignInMarker(request.cookies.get(BROWSER_SIGN_IN_COOKIE_NAME)?.value);
  const deletionState = await getAccountDeletionState(identity.userId);
  if (deletionState === "deleted" && (pathname !== ACCOUNT_DELETION_PATH || sessionExpired)) {
    return rejectDeletedAccount(request, nonce);
  }
  if (deletionReauth) {
    if (deletionState === "available") return forwardWithoutIdentity(request, nonce);
    const response = new NextResponse("Account deletion is temporarily unavailable", { status: 503 });
    addSecurityHeaders(response, nonce);
    return response;
  }

  if (sessionExpired) {
    if (deletionAction) return requireAccountDeletionSignIn(nonce);
    const refreshCookie = request.cookies.get("refresh")?.value ?? "";
    if (refreshCookie === "") return redirectToAuth(request, nonce);

    let tokens: Awaited<ReturnType<typeof refreshTokens>>;
    try {
      tokens = await refreshTokens(refreshCookie, identity);
    } catch {
      return redirectToAuth(request, nonce);
    }

    const refreshedDeletionState = await getAccountDeletionState(tokens.identity.userId);
    if (refreshedDeletionState === "deleted") return rejectDeletedAccount(request, nonce);
    const workspaceId = resolveWorkspaceId(request);
    const response = workspaceId !== null || needsOnlyIdentity(pathname)
      ? forwardWithIdentity(request, tokens.identity, workspaceId, nonce, refreshedDeletionState, signInMarker)
      : handleMissingWorkspaceCookie(request, nonce);
    appendBrowserSessionCookies(response.headers, tokens);
    return response;
  }

  const workspaceId = resolveWorkspaceId(request);
  if (workspaceId === null && !needsOnlyIdentity(pathname)) {
    return handleMissingWorkspaceCookie(request, nonce);
  }

  return forwardWithIdentity(request, identity, workspaceId, nonce, deletionState, signInMarker);
};

// Next's Node proxy renders uncaught errors without calling onRequestError.
export async function proxy(request: NextRequest): Promise<NextResponse> {
  try {
    return await handleProxy(request);
  } catch (error) {
    if (process.env.SENTRY_DSN?.trim()) {
      const { captureNextProxyError } = await import("./server/sentry");
      captureNextProxyError(error);
    }
    throw error;
  }
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon\\.ico).*)"],
};
