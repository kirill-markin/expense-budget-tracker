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
  decodeCognitoClientToken,
  decodeCognitoRefreshToken,
  encodeCognitoClientToken,
  readBrowserCognitoClients,
} from "@expense-budget-tracker/agent-shared/browser-cognito-clients";
import { log } from "@/server/logger";

type CognitoErrorResponse = Readonly<{
  __type?: string;
  message?: string;
}>;

type RefreshResult = Readonly<{
  idToken: string;
  accessToken: string;
  expiresIn: number;
  refreshToken: string | undefined;
}>;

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
  expectedClientId: string | null,
): Promise<RefreshResult> => {
  const clients = readBrowserCognitoClients(process.env);
  const { token, clientId } = decodeCognitoRefreshToken(refreshCookie, clients, expectedClientId);
  const result = await cognitoFetch("GetTokensFromRefreshToken", {
    RefreshToken: token,
    ClientId: clientId,
  });

  const authResult = result.AuthenticationResult as Record<string, unknown> | undefined;
  if (authResult === undefined) {
    throw new Error("Cognito GetTokensFromRefreshToken did not return AuthenticationResult");
  }

  const newRefreshToken = authResult.RefreshToken as string | undefined;

  return {
    idToken: authResult.IdToken as string,
    accessToken: authResult.AccessToken as string,
    expiresIn: authResult.ExpiresIn as number,
    refreshToken: newRefreshToken !== undefined && newRefreshToken !== ""
      ? encodeCognitoClientToken(newRefreshToken, clientId, clients.defaultClientId)
      : undefined,
  };
};
