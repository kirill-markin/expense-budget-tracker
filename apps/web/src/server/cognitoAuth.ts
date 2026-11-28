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
import { JwtExpiredError } from "aws-jwt-verify/error";
import {
  decodeCognitoClientToken,
  decodeCognitoRefreshToken,
  encodeCognitoClientToken,
  readBrowserCognitoClients,
} from "@expense-budget-tracker/agent-shared/browser-cognito-clients";
import { getCookieDomainAttr } from "@/server/cookies";
import { log } from "@/server/logger";

const SESSION_COOKIE_MAX_AGE_SECONDS = 3024000;

type CognitoErrorResponse = Readonly<{
  __type?: string;
  message?: string;
}>;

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

const cognitoFetch = async (
  target: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> => {
  const endpoint = `https://cognito-idp.${getRegion()}.amazonaws.com/`;

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-amz-json-1.1",
      "X-Amz-Target": `AWSCognitoIdentityProviderService.${target}`,
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const error = await response.json() as CognitoErrorResponse;
    const errorType = error.__type ?? "";
    const errorMessage = error.message ?? `Cognito ${target} failed: ${response.status}`;
    const err = new Error(errorMessage);
    (err as Error & { cognitoType: string }).cognitoType = errorType;
    throw err;
  }

  return response.json() as Promise<Record<string, unknown>>;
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
  const payload = await getJwtVerifier().verify(token, { graceSeconds });
  const { sub, aud, exp, nbf, auth_time: authTime } = payload;
  if (typeof sub !== "string" || sub === "") throw new Error("Cognito ID token is missing its subject");
  if (typeof aud !== "string") throw new Error("Cognito ID token is missing its browser client ID");
  if (typeof exp !== "number") throw new Error("Cognito ID token is missing its expiry");
  // The verifier applies the expiry grace period to nbf too. Preserve the original not-before time.
  if (nbf !== undefined && (typeof nbf !== "number" || nbf > Date.now() / 1000)) {
    throw new Error("Cognito ID token has an invalid not-before time");
  }
  const email = "email" in payload ? payload.email : undefined;
  if (typeof email !== "string" || email === "") throw new Error("Cognito ID token is missing its email");
  const emailVerified = "email_verified" in payload ? payload.email_verified : undefined;
  if (typeof emailVerified !== "boolean") throw new Error("Cognito ID token is missing its boolean email_verified claim");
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

export const refreshTokens = async (
  refreshCookie: string,
  previous: BrowserIdentity | null,
): Promise<RefreshResult> => {
  const clients = readBrowserCognitoClients(process.env);
  const { token, clientId } = decodeCognitoRefreshToken(refreshCookie, clients, previous?.clientId ?? null);
  const result = await cognitoFetch("GetTokensFromRefreshToken", {
    RefreshToken: token,
    ClientId: clientId,
  });

  const authResult = result.AuthenticationResult;
  if (typeof authResult !== "object" || authResult === null) {
    throw new Error("Cognito GetTokensFromRefreshToken did not return AuthenticationResult");
  }
  const { IdToken: idToken, RefreshToken: newRefreshToken } = authResult as Record<string, unknown>;
  if (typeof idToken !== "string" || idToken === "") {
    throw new Error("Cognito GetTokensFromRefreshToken returned no IdToken");
  }
  if (newRefreshToken !== undefined && typeof newRefreshToken !== "string") {
    throw new Error("Cognito GetTokensFromRefreshToken returned an invalid RefreshToken");
  }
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
