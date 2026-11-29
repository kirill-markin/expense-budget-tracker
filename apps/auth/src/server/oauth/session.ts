import { randomBytes } from "node:crypto";
import { CognitoJwtVerifier } from "aws-jwt-verify";
import {
  BROWSER_SIGN_IN_COOKIE_NAME,
  readBrowserCognitoClients,
  readCognitoIdTokenClientId,
} from "@expense-budget-tracker/agent-shared/browser-cognito-clients";
import {
  FetchError,
  JwkValidationError,
  JwksValidationError,
  JwtExpiredError,
  JwtInvalidClaimError,
  JwtInvalidSignatureError,
  JwtInvalidSignatureAlgorithmError,
  JwtParseError,
  JwtWithoutValidKidError,
  KidNotFoundInJwksError,
} from "aws-jwt-verify/error";
import {
  createProxyJwtAuthenticatorFromEnv,
  extractProxyJwtToken,
  type ProxyJwtAuthenticator,
} from "@expense-budget-tracker/agent-shared/proxy-jwt";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { getAuthServiceMode } from "../authMode.js";
import { query } from "../db.js";
import { log, reportAuthError, type ProxyIdentityRejectedEvent } from "../logger.js";
import {
  isDefinitiveCognitoRefreshRejection,
  refreshCognitoSession,
  type SessionRefreshResult,
} from "../cognitoAuth.js";

export type BrowserIdentity = Readonly<{ userId: string; email: string }>;

let verifier: ReturnType<typeof CognitoJwtVerifier.create> | undefined;

const getVerifier = (): ReturnType<typeof CognitoJwtVerifier.create> => {
  if (verifier !== undefined) return verifier;
  const userPoolId = process.env.COGNITO_USER_POOL_ID ?? "";
  if (userPoolId === "") {
    throw new Error("Browser session verification requires COGNITO_USER_POOL_ID");
  }
  const { allowedClientIds } = readBrowserCognitoClients(process.env);
  verifier = CognitoJwtVerifier.create({ userPoolId, tokenUse: "id", clientId: allowedClientIds });
  return verifier;
};

type InvalidSessionClaimsError = Error & Readonly<{ invalidSessionClaims: true }>;

export const readBrowserIdentityClaims = (payload: unknown): BrowserIdentity => {
  const claims = typeof payload === "object" && payload !== null && !Array.isArray(payload)
    ? payload as Readonly<Record<string, unknown>>
    : {};
  const userId = claims["sub"];
  const email = claims["email"];
  if (
    typeof userId !== "string"
    || userId === ""
    || typeof email !== "string"
    || email === ""
    || claims["email_verified"] !== true
  ) {
    throw Object.assign(new Error("Cognito session is missing verified identity claims"), {
      invalidSessionClaims: true,
    }) as InvalidSessionClaimsError;
  }
  return { userId, email };
};

export const verifyBrowserSession = async (token: string, clientId: string | undefined): Promise<BrowserIdentity> =>
  readBrowserIdentityClaims(await getVerifier().verify(token, clientId === undefined ? { includeRawJwtInErrors: true } : { clientId }));

const isCognitoAccountDeleted = async (userId: string): Promise<boolean> => {
  try {
    const result = await query("SELECT public.is_account_deleted($1) AS deleted", [userId]);
    const deleted = result.rows[0]?.deleted;
    if (typeof deleted !== "boolean") throw new Error("Account deletion status returned no boolean");
    return deleted;
  } catch (error) {
    // The auth service can roll out before migration 0093.
    if (error instanceof Error && "code" in error && error.code === "42883") return false;
    throw error;
  }
};

type ExpiredBrowserSession = Readonly<{ userId: string; clientId: string }>;

const readExpiredBrowserSession = (error: unknown): ExpiredBrowserSession | null => {
  if (!(error instanceof JwtExpiredError)) return null;
  // The verifier checks the signature before expiry, then nbf, token use and client ID.
  const payload = error.rawJwt?.payload;
  const clientId = readCognitoIdTokenClientId(payload, readBrowserCognitoClients(process.env));
  if (payload === undefined || clientId === null || typeof payload.sub !== "string" || payload.sub === ""
    || (payload.nbf !== undefined && payload.nbf > Date.now() / 1000)) return null;
  return { userId: payload.sub, clientId };
};

export const isExpiredBrowserSessionError = (error: unknown): boolean => error instanceof JwtExpiredError;

export const isInvalidBrowserSessionError = (error: unknown): boolean => {
  if (isExpiredBrowserSessionError(error)) return false;
  return error instanceof JwtParseError
  || error instanceof JwtInvalidSignatureError
  || error instanceof JwtInvalidSignatureAlgorithmError
  || error instanceof JwtInvalidClaimError
  || error instanceof JwtWithoutValidKidError
  || error instanceof KidNotFoundInJwksError
  || (error instanceof Error && (error as Partial<InvalidSessionClaimsError>).invalidSessionClaims === true);
};

export const clearBrowserSessionCookies = (c: Context): void => {
  const configuredDomain = process.env.COOKIE_DOMAIN ?? "";
  const domain = configuredDomain === "" ? undefined : configuredDomain;
  for (const name of ["session", "refresh", BROWSER_SIGN_IN_COOKIE_NAME] as const) {
    deleteCookie(c, name, { path: "/", secure: true, domain });
  }
};

export type BrowserSessionDependencies = Readonly<{
  verifyBrowserSession: typeof verifyBrowserSession;
  refreshCognitoSession: typeof refreshCognitoSession;
  isDefinitiveCognitoRefreshRejection: typeof isDefinitiveCognitoRefreshRejection;
  isExpiredBrowserSessionError: typeof isExpiredBrowserSessionError;
  readExpiredBrowserSession: typeof readExpiredBrowserSession;
  isCognitoAccountDeleted: typeof isCognitoAccountDeleted;
  isInvalidBrowserSessionError: typeof isInvalidBrowserSessionError;
  clearBrowserSessionCookies: typeof clearBrowserSessionCookies;
}>;

const setBrowserSessionCookies = (
  c: Context,
  tokens: SessionRefreshResult,
  signInMarker?: string,
): void => {
  const configuredDomain = process.env.COOKIE_DOMAIN ?? "";
  const domain = configuredDomain === "" ? undefined : configuredDomain;
  const protectedCookie = {
    path: "/",
    maxAge: 3024000,
    httpOnly: true,
    secure: true,
    sameSite: "Lax" as const,
    domain,
  };
  setCookie(c, "session", tokens.idToken, protectedCookie);
  if (tokens.refreshToken !== undefined) setCookie(c, "refresh", tokens.refreshToken, protectedCookie);
  // Only an interactive sign-in may replace the browser's sign-in marker.
  if (signInMarker !== undefined) {
    setCookie(c, BROWSER_SIGN_IN_COOKIE_NAME, signInMarker, { ...protectedCookie, httpOnly: false });
  }
};

export const issueBrowserSession = async (
  c: Context,
  tokens: SessionRefreshResult,
  clientId: string,
): Promise<boolean> => {
  const { sub } = await getVerifier().verify(tokens.idToken, { clientId });
  if (typeof sub !== "string" || sub === "") throw new Error("Cognito browser ID token is missing a subject");
  if (await isCognitoAccountDeleted(sub)) return false;
  setBrowserSessionCookies(c, tokens, randomBytes(16).toString("hex"));
  return true;
};

const refreshExpiredBrowserSession = async (
  c: Context,
  session: ExpiredBrowserSession,
  dependencies: BrowserSessionDependencies,
): Promise<BrowserIdentity | null> => {
  const refreshToken = getCookie(c, "refresh") ?? "";
  if (refreshToken === "" || await dependencies.isCognitoAccountDeleted(session.userId)) return null;

  let refreshedTokens: SessionRefreshResult;
  try {
    refreshedTokens = await dependencies.refreshCognitoSession(refreshToken, session.clientId);
  } catch (error) {
    if (!dependencies.isDefinitiveCognitoRefreshRejection(error)) throw error;
    return null;
  }

  let identity: BrowserIdentity;
  try {
    identity = await dependencies.verifyBrowserSession(refreshedTokens.idToken, session.clientId);
  } catch (error) {
    if (
      !dependencies.isExpiredBrowserSessionError(error)
      && !dependencies.isInvalidBrowserSessionError(error)
    ) {
      throw error;
    }
    if (error instanceof Error) reportAuthError({ issue: "auth.refreshed_id_token_invalid", error });
    return null;
  }

  if (identity.userId !== session.userId || await dependencies.isCognitoAccountDeleted(identity.userId)) return null;
  setBrowserSessionCookies(c, refreshedTokens);
  return identity;
};

export const resolveBrowserSessionWithDependencies = async (
  c: Context,
  dependencies: BrowserSessionDependencies,
): Promise<BrowserIdentity | null> => {
  const sessionToken = getCookie(c, "session") ?? "";
  if (sessionToken === "") return null;
  let identity: BrowserIdentity | null;
  try {
    identity = await dependencies.verifyBrowserSession(sessionToken, undefined);
  } catch (error) {
    if (!dependencies.isExpiredBrowserSessionError(error) && !dependencies.isInvalidBrowserSessionError(error)) throw error;
    const expiredSession = dependencies.readExpiredBrowserSession(error);
    identity = expiredSession === null ? null : await refreshExpiredBrowserSession(c, expiredSession, dependencies);
    if (identity === null) dependencies.clearBrowserSessionCookies(c);
    return identity;
  }

  if (await dependencies.isCognitoAccountDeleted(identity.userId)) {
    dependencies.clearBrowserSessionCookies(c);
    return null;
  }
  return identity;
};

const defaultDependencies: BrowserSessionDependencies = {
  verifyBrowserSession,
  refreshCognitoSession,
  isDefinitiveCognitoRefreshRejection,
  isExpiredBrowserSessionError,
  readExpiredBrowserSession,
  isCognitoAccountDeleted,
  isInvalidBrowserSessionError,
  clearBrowserSessionCookies,
};

let proxyJwtAuthenticator: ProxyJwtAuthenticator | undefined;

/** Built once per process, so the verifier's JWKS is fetched and cached once. */
const getProxyJwtAuthenticator = (): ProxyJwtAuthenticator => {
  if (proxyJwtAuthenticator === undefined) {
    proxyJwtAuthenticator = createProxyJwtAuthenticatorFromEnv(process.env);
  }
  return proxyJwtAuthenticator;
};

export type ProxyJwtSessionDependencies = Readonly<{
  getProxyJwtAuthenticator: () => ProxyJwtAuthenticator;
  log: (event: ProxyIdentityRejectedEvent) => void;
}>;

/**
 * AUTH_MODE=proxy_jwt identity resolution. The edge token is the only identity
 * source: no cookie is read and Cognito is never called. An absent, expired, or
 * otherwise rejected token resolves to null, exactly like an absent session, so
 * the caller decides how an unauthenticated browser is answered.
 *
 * This resolver completes identity resolution only. Whether the resolved owner
 * may then receive OAuth credentials is decided by the mode-selected policy in
 * ./owner.ts, which reads the local identity mirror in this mode.
 */
export const resolveProxyJwtSessionWithDependencies = async (
  c: Context,
  dependencies: ProxyJwtSessionDependencies,
): Promise<BrowserIdentity | null> => {
  const authenticator = dependencies.getProxyJwtAuthenticator();
  try {
    const token = extractProxyJwtToken(c.req.raw.headers, authenticator.headerName);
    const { userId, email } = await authenticator.verify(token);
    return { userId, email };
  } catch (error) {
    dependencies.log({
      domain: "auth",
      action: "proxy_identity_rejected",
      error: error instanceof Error ? error.message : String(error),
    });
    if (error instanceof FetchError || error instanceof JwksValidationError || error instanceof JwkValidationError) {
      reportAuthError({ issue: "auth.proxy_identity_provider_failed", error });
    }
    return null;
  }
};

const defaultProxyJwtDependencies: ProxyJwtSessionDependencies = {
  getProxyJwtAuthenticator,
  log,
};

export const resolveBrowserSession = (c: Context): Promise<BrowserIdentity | null> =>
  getAuthServiceMode(process.env) === "proxy_jwt"
    ? resolveProxyJwtSessionWithDependencies(c, defaultProxyJwtDependencies)
    : resolveBrowserSessionWithDependencies(c, defaultDependencies);
