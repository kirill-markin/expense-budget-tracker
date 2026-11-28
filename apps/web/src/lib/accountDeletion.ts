export { ACCOUNT_DELETION_QUERY_PARAM, ACCOUNT_DELETION_RETURN_PATH } from "@expense-budget-tracker/agent-shared";

export const ACCOUNT_DELETION_PATH = "/api/account/delete";
export const ACCOUNT_DELETION_RECEIPT_PATH = "/account-deleted";
export const ACCOUNT_DELETION_READY_HEADER = "x-account-deletion-ready";
export const AUTH_TIME_HEADER = "x-auth-time";

const RECENT_SIGN_IN_SECONDS = 10 * 60;

export const hasRecentSignIn = (authTime: string | null, nowMs: number): boolean => {
  if (authTime === null || !/^\d+$/u.test(authTime)) return false;
  const ageSeconds = Math.floor(nowMs / 1000) - Number(authTime);
  return ageSeconds >= 0 && ageSeconds <= RECENT_SIGN_IN_SECONDS;
};
