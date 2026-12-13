/**
 * Cognito JWT verification and token management for the web app.
 *
 * OTP initiation and verification have moved to the auth service (apps/auth/).
 * This module keeps only what the web app needs:
 * - JWT verification (proxy.ts, session validation)
 * - Token refresh (refresh endpoint)
 * - Token revocation (logout endpoint)
 */
import { CognitoJwtVerifier } from "aws-jwt-verify";
import {
  FetchError,
  JwtExpiredError,
  JwtInvalidClaimError,
  JwtInvalidSignatureAlgorithmError,
  JwtInvalidSignatureError,
  JwtParseError,
  JwtWithoutValidKidError,
  KidNotFoundInJwksError,
  WaitPeriodNotYetEndedJwkError,
} from "aws-jwt-verify/error";
import {
  decodeCognitoClientToken,
  decodeCognitoRefreshToken,
  encodeCognitoClientToken,
  InvalidCognitoClientTokenError,
  readBrowserCognitoClients,
} from "@expense-budget-tracker/agent-shared/browser-cognito-clients";
import { getCookieDomainAttr } from "@/server/cookies";
import { log } from "@/server/logger";

const SESSION_COOKIE_MAX_AGE_SECONDS = 3024000;

const REFRESH_REJECTION_TYPES: ReadonlySet<string> = new Set([
  "InvalidRefreshTokenException",
  "LimitExceededException",
  "NotAuthorizedException",
  "PasswordResetRequiredException",
  "RefreshTokenExpiredException",
  "RefreshTokenReuseException",
  "ThrottlingException",
  "TooManyRequestsException",
  "UserNotConfirmedException",
  "UserNotFoundException",
]);

export const isBrowserSessionRejection = (error: unknown): boolean =>
  error instanceof JwtParseError
  || error instanceof JwtInvalidClaimError
  || error instanceof JwtInvalidSignatureError
  || error instanceof JwtInvalidSignatureAlgorithmError
  || error instanceof JwtWithoutValidKidError
  || error instanceof KidNotFoundInJwksError
  || error instanceof WaitPeriodNotYetEndedJwkError;

export const getCognitoErrorStatus = (error: unknown): number | undefined =>
  error instanceof Error && "cognitoStatus" in error && typeof error.cognitoStatus === "number"
    ? error.cognitoStatus
    : undefined;

export const isCognitoRefreshRejection = (error: unknown): boolean => {
  if (error instanceof InvalidCognitoClientTokenError) return true;
  const status = getCognitoErrorStatus(error);
  if (status === 429) return true;
  if (status !== 400 || !(error instanceof Error)
    || !("cognitoType" in error) || typeof error.cognitoType !== "string") return false;
  return REFRESH_REJECTION_TYPES.has(error.cognitoType);
};

type BrowserIdentity = Readonly<{
  userId: string;
  clientId: string;
  email: string;
  emailVerified: boolean;
  authTime: number | undefined;
}>;

type BrowserSession = Readonly<{
  identity: BrowserIdentity;
  expired: boolean;
}>;

type RefreshResult = Readonly<{
  idToken: string;
  refreshToken: string | undefined;
  identity: BrowserIdentity;
}>;

export const appendBrowserSessionCookies = (
  headers: Headers,
  tokens: RefreshResult,
): void => {
  const lifetime = `Path=/; Max-Age=${SESSION_COOKIE_MAX_AGE_SECONDS}`;
  const scope = `Secure; SameSite=Lax${getCookieDomainAttr()}`;
  headers.append("Set-Cookie", `session=${encodeURIComponent(tokens.idToken)}; ${lifetime}; HttpOnly; ${scope}`);
  if (tokens.refreshToken !== undefined) {
    headers.append("Set-Cookie", `refresh=${encodeURIComponent(tokens.refreshToken)}; ${lifetime}; HttpOnly; ${scope}`);
  }
};

const getRegion = (): string => {
  const region = process.env.COGNITO_REGION ?? "";
  if (region === "") throw new Error("COGNITO_REGION is not configured");
  return region;
};

const withCognitoStatus = (error: unknown, status: number): unknown =>
  error instanceof Error ? Object.assign(error, { cognitoStatus: status }) : error;

const readCognitoErrorType = (body: unknown, headers: Headers): string | undefined => {
  const fields = typeof body === "object" && body !== null ? body as Readonly<Record<string, unknown>> : {};
  const codeKey = Object.keys(fields).find((key) => key.toLowerCase() === "code");
  // Smithy's AWS JSON RPC decoder reads the body type, body code, then header.
  const rawType = fields.__type !== undefined
    ? fields.__type
    : codeKey !== undefined ? fields[codeKey] : headers.get("x-amzn-errortype");
  if (typeof rawType !== "string") return undefined;
  const code = rawType.split(/[,:]/u, 1)[0];
  return code.split("#", 2)[1] ?? code;
};

const cognitoFetch = async (
  target: string,
  body: Readonly<Record<string, string>>,
): Promise<Readonly<{ body: unknown; status: number }>> => {
  const endpoint = `https://cognito-idp.${getRegion()}.amazonaws.com/`;

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-amz-json-1.1",
      "X-Amz-Target": `AWSCognitoIdentityProviderService.${target}`,
    },
    body: JSON.stringify(body),
  });

  let parsed: unknown;
  try {
    const text = await response.text();
    parsed = !response.ok && text === "" ? undefined : JSON.parse(text);
  } catch (error) {
    throw withCognitoStatus(error, response.status);
  }

  if (!response.ok) {
    const cognitoType = readCognitoErrorType(parsed, response.headers);
    throw Object.assign(new Error(`Cognito ${target} failed`), { cognitoType, cognitoStatus: response.status });
  }

  return { body: parsed, status: response.status };
};

// --- JWT verification ---

let verifier: ReturnType<typeof CognitoJwtVerifier.create> | undefined;

export const getJwtVerifier = (): ReturnType<typeof CognitoJwtVerifier.create> => {
  if (verifier !== undefined) return verifier;
  const userPoolId = process.env.COGNITO_USER_POOL_ID ?? "";
  if (userPoolId === "") {
    throw new Error("JWT verification requires COGNITO_USER_POOL_ID");
  }
  const { allowedClientIds } = readBrowserCognitoClients(process.env);
  verifier = CognitoJwtVerifier.create({ userPoolId, tokenUse: "id", clientId: allowedClientIds });
  return verifier;
};

const verifyBrowserIdentity = async (token: string, graceSeconds: number): Promise<BrowserIdentity> => {
  const payload = await getJwtVerifier().verify(token, { graceSeconds }).catch((error: unknown) => {
    if (error instanceof FetchError) throw new Error("Failed to fetch Cognito signing keys.", { cause: error });
    throw error;
  });
  const { sub, aud, exp, nbf, auth_time: authTime } = payload;
  if (typeof sub !== "string" || sub === "") throw new JwtParseError("Cognito ID token is missing its subject");
  if (typeof aud !== "string") throw new JwtParseError("Cognito ID token is missing its browser client ID");
  if (typeof exp !== "number") throw new JwtParseError("Cognito ID token is missing its expiry");
  // The verifier applies the expiry grace period to nbf too. Preserve the original not-before time.
  if (nbf !== undefined && (typeof nbf !== "number" || nbf > Date.now() / 1000)) {
    throw new JwtParseError("Cognito ID token has an invalid not-before time");
  }
  const email = "email" in payload ? payload.email : undefined;
  if (typeof email !== "string" || email === "") throw new JwtParseError("Cognito ID token is missing its email");
  const emailVerified = "email_verified" in payload ? payload.email_verified : undefined;
  if (typeof emailVerified !== "boolean") throw new JwtParseError("Cognito ID token is missing its boolean email_verified claim");
  return { userId: sub, clientId: aud, email, emailVerified, authTime: typeof authTime === "number" ? authTime : undefined };
};

export const verifyBrowserSession = async (token: string): Promise<BrowserSession> => {
  try {
    return { identity: await verifyBrowserIdentity(token, 0), expired: false };
  } catch (error) {
    if (!(error instanceof JwtExpiredError)) throw error;
    // An expired token can identify a deleted subject and bind a refresh within the browser cookie lifetime.
    return { identity: await verifyBrowserIdentity(token, SESSION_COOKIE_MAX_AGE_SECONDS), expired: true };
  }
};

/**
 * Revoke a refresh token server-side so it can no longer be exchanged for new
 * access/id tokens. Best-effort: logs and swallows errors so logout is never
 * blocked by a Cognito outage.
 */
export const revokeRefreshToken = async (refreshCookie: string): Promise<void> => {
  try {
    const { token, clientId } = decodeCognitoClientToken(refreshCookie, readBrowserCognitoClients(process.env));
    await cognitoFetch("RevokeToken", {
      Token: token,
      ClientId: clientId,
    });
  } catch (err) {
    log({ domain: "auth", action: "error", error: `RevokeToken failed: ${err instanceof Error ? err.message : String(err)}` });
  }
};

const parseRefreshResponse = (
  body: unknown,
  status: number,
): Readonly<{ idToken: string; newRefreshToken: string | undefined }> => {
  try {
    const authResult = typeof body === "object" && body !== null && "AuthenticationResult" in body
      ? body.AuthenticationResult
      : undefined;
    if (typeof authResult !== "object" || authResult === null) {
      throw new Error("Cognito GetTokensFromRefreshToken did not return AuthenticationResult");
    }
    const { IdToken: idToken, RefreshToken: newRefreshToken } = authResult as Readonly<{
      IdToken?: unknown;
      RefreshToken?: unknown;
    }>;
    if (typeof idToken !== "string" || idToken === "") {
      throw new Error("Cognito GetTokensFromRefreshToken returned no IdToken");
    }
    if (newRefreshToken !== undefined && typeof newRefreshToken !== "string") {
      throw new Error("Cognito GetTokensFromRefreshToken returned an invalid RefreshToken");
    }
    return { idToken, newRefreshToken };
  } catch (error) {
    throw withCognitoStatus(error, status);
  }
};

export const refreshTokens = async (
  refreshCookie: string,
  previous: BrowserIdentity | null,
): Promise<RefreshResult> => {
  const clients = readBrowserCognitoClients(process.env);
  const { token, clientId } = decodeCognitoRefreshToken(refreshCookie, clients, previous?.clientId ?? null);
  const { body, status } = await cognitoFetch("GetTokensFromRefreshToken", {
    RefreshToken: token,
    ClientId: clientId,
  });
  const { idToken, newRefreshToken } = parseRefreshResponse(body, status);
  const identity = await verifyBrowserIdentity(idToken, 0);
  if (identity.clientId !== clientId) throw new Error("Refreshed Cognito ID token has a different browser client");
  if (previous !== null && identity.userId !== previous.userId) {
    throw new Error("Refreshed Cognito ID token has a different subject");
  }
  return {
    idToken,
    identity,
    refreshToken: newRefreshToken !== undefined && newRefreshToken !== ""
      ? encodeCognitoClientToken(newRefreshToken, clientId, clients.defaultClientId)
      : undefined,
  };
};
