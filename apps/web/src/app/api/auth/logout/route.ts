import type { NextRequest } from "next/server";
import { BROWSER_LOGOUT_RETURN_PATH } from "@expense-budget-tracker/agent-shared";
import { ACCOUNT_DELETION_QUERY_PARAM, ACCOUNT_DELETION_RETURN_PATH } from "@/lib/accountDeletion";
import { revokeRefreshToken } from "@/server/cognitoAuth";
import {
  ACCOUNT_DELETION_RECEIPT_COOKIE,
  clearAccountDeletionReceiptCookie,
  clearAuthCookies,
  setBrowserLogoutCookie,
} from "@/server/cookies";
import { getConfiguredAuthMode } from "@/server/authMode";
import { buildBrowserLoginUrl } from "@/server/browserLogin";

export const POST = async (request: NextRequest): Promise<Response> => {
  const authMode = getConfiguredAuthMode(process.env);
  if (authMode !== "cognito") {
    return Response.json({ error: "Logout not available: AUTH_MODE is not cognito" }, { status: 400 });
  }

  const { searchParams } = request.nextUrl;
  const deletionReauth = searchParams.get(ACCOUNT_DELETION_QUERY_PARAM) === "1";
  const returnPath = deletionReauth ? ACCOUNT_DELETION_RETURN_PATH : BROWSER_LOGOUT_RETURN_PATH;
  const redirectTo = buildBrowserLoginUrl(returnPath, searchParams, request.headers).href;

  const refreshToken = request.cookies.get("refresh")?.value ?? "";
  if (refreshToken !== "") {
    await revokeRefreshToken(refreshToken);
  }

  const headers = new Headers({ "Cache-Control": "no-store" });

  clearAuthCookies(headers);
  if (request.cookies.has(ACCOUNT_DELETION_RECEIPT_COOKIE)) {
    clearAccountDeletionReceiptCookie(headers);
  }

  for (let i = 0; i <= 2; i++) {
    headers.append(
      "Set-Cookie",
      `AWSELBAuthSessionCookie-${i}=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure; HttpOnly`,
    );
  }

  setBrowserLogoutCookie(headers, deletionReauth ? "delete-account" : "logout");
  return Response.json({ ok: true, redirectTo }, { headers });
};
