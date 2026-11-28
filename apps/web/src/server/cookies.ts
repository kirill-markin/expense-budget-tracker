import { BROWSER_SIGN_IN_COOKIE_NAME } from "@expense-budget-tracker/agent-shared/browser-cognito-clients";

const AUTH_COOKIE_NAMES: ReadonlyArray<string> = ["session", "refresh"];
const APP_CSRF_COOKIE_NAME = "__Host-csrf";
export const BROWSER_SIGN_IN_MARKER_HEADER = "x-browser-sign-in-marker";
export const ACCOUNT_DELETION_RECEIPT_COOKIE = "__Host-account-deletion-receipt";

export const getCookieDomainAttr = (): string => {
  const domain = process.env.COOKIE_DOMAIN ?? "";
  return domain !== "" ? `; Domain=${domain}` : "";
};

export const clearAuthCookies = (headers: Headers): void => {
  const domainAttr = getCookieDomainAttr();
  for (const name of AUTH_COOKIE_NAMES) {
    headers.append(
      "Set-Cookie",
      `${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax${domainAttr}`,
    );
  }
  headers.append(
    "Set-Cookie",
    `${BROWSER_SIGN_IN_COOKIE_NAME}=; Path=/; Max-Age=0; Secure; SameSite=Lax${domainAttr}`,
  );
  headers.append(
    "Set-Cookie",
    `${APP_CSRF_COOKIE_NAME}=; Path=/; Max-Age=0; Secure; SameSite=Strict`,
  );
};

export const clearAccountDeletionReceiptCookie = (headers: Headers): void => {
  headers.append(
    "Set-Cookie",
    `${ACCOUNT_DELETION_RECEIPT_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
  );
};

export const setAccountDeletionReceiptCookies = (headers: Headers): void => {
  clearAuthCookies(headers);
  headers.append("Set-Cookie", "workspace=; Path=/; Max-Age=0; Secure; SameSite=Lax");
  headers.append(
    "Set-Cookie",
    `${ACCOUNT_DELETION_RECEIPT_COOKIE}=1; Path=/; Max-Age=300; HttpOnly; Secure; SameSite=Lax`,
  );
};
