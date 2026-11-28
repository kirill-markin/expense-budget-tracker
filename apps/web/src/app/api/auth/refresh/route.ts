/**
 * Token refresh endpoint. Uses the refresh cookie to obtain new Cognito
 * tokens and sets updated session cookies.
 *
 * POST-only to avoid side effects on GET (previously GET, which allowed
 * triggering via img tags, link prefetch, etc.).
 *
 * The primary refresh flow is handled inline by proxy.ts (transparent to
 * the user). This endpoint exists as an explicit refresh mechanism for
 * client-side code that detects a 401.
 *
 * Rate limiting is handled at the infrastructure level (Cloudflare + WAF +
 * Cognito built-in throttling) and is not duplicated here.
 */
import type { NextRequest } from "next/server";
import { getAccountDeletionState } from "@/server/accountDeletionStore";
import { refreshTokens, SESSION_COOKIE_MAX_AGE_SECONDS, verifyBrowserSession } from "@/server/cognitoAuth";
import {
  ACCOUNT_DELETION_RECEIPT_COOKIE,
  clearAccountDeletionReceiptCookie,
  clearAuthCookies,
  setAccountDeletionReceiptCookies,
} from "@/server/cookies";
import { log } from "@/server/logger";

const getCookieDomainAttr = (): string => {
  const domain = process.env.COOKIE_DOMAIN ?? "";
  return domain !== "" ? `; Domain=${domain}` : "";
};

const refreshFailed = (headers: Headers): Response => {
  clearAuthCookies(headers);
  return Response.json({ error: "Refresh failed" }, { status: 401, headers });
};

const accountDeleted = (headers: Headers): Response => {
  setAccountDeletionReceiptCookies(headers);
  return Response.json({ error: "Account access has ended" }, { status: 401, headers });
};

export const POST = async (request: NextRequest): Promise<Response> => {
  const headers = new Headers({ "Cache-Control": "no-store", Pragma: "no-cache" });
  const refreshToken = request.cookies.get("refresh")?.value ?? "";
  if (refreshToken === "") {
    return Response.json({ error: "No refresh token" }, { status: 401, headers });
  }

  const sessionToken = request.cookies.get("session")?.value ?? "";
  const hasReceipt = request.cookies.get(ACCOUNT_DELETION_RECEIPT_COOKIE)?.value === "1";
  if (sessionToken === "" && hasReceipt) return refreshFailed(headers);

  let previous: Awaited<ReturnType<typeof verifyBrowserSession>>["identity"] | null = null;
  if (sessionToken !== "") {
    try {
      previous = (await verifyBrowserSession(sessionToken)).identity;
    } catch {
      return refreshFailed(headers);
    }
  }

  let tokens: Awaited<ReturnType<typeof refreshTokens>>;
  try {
    if (previous !== null && await getAccountDeletionState(previous.userId) === "deleted") {
      return accountDeleted(headers);
    }
    try {
      tokens = await refreshTokens(refreshToken, previous);
    } catch {
      return refreshFailed(headers);
    }
    const deletionState = await getAccountDeletionState(tokens.identity.userId);
    if (deletionState === "deleted") return accountDeleted(headers);
    if (deletionState === "available" && hasReceipt) clearAccountDeletionReceiptCookie(headers);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log({ domain: "auth", action: "error", error: `Browser session refresh deletion check failed: ${message}` });
    return Response.json({ error: "Session refresh is temporarily unavailable" }, { status: 503, headers });
  }

  const options = `Path=/; Max-Age=${SESSION_COOKIE_MAX_AGE_SECONDS}; HttpOnly; Secure; SameSite=Lax${getCookieDomainAttr()}`;
  headers.append("Set-Cookie", `session=${encodeURIComponent(tokens.idToken)}; ${options}`);
  if (tokens.refreshToken !== undefined) {
    headers.append("Set-Cookie", `refresh=${encodeURIComponent(tokens.refreshToken)}; ${options}`);
  }
  return Response.json({ ok: true }, { status: 200, headers });
};
