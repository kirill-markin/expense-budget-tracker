import { AUTH_ADMIN_LOGGED_ISSUES } from "./auth-admin.js";
import { LAMBDA_LOGGED_ISSUES } from "./lambda.js";
import { WEB_BROWSER_LOGGED_ISSUES } from "./web-browser.js";
import { WEB_SERVER_LOGGED_ISSUES } from "./web-server.js";

const LOGGED_ISSUES = [
  ...AUTH_ADMIN_LOGGED_ISSUES,
  ...LAMBDA_LOGGED_ISSUES,
  ...WEB_BROWSER_LOGGED_ISSUES,
  ...WEB_SERVER_LOGGED_ISSUES,
] as const;

export type LoggedIssue = typeof LOGGED_ISSUES[number];
export const LOGGED_ISSUE_TAG = "app_issue";

const REGISTERED_ISSUES: ReadonlySet<string> = new Set(LOGGED_ISSUES);

export function isLoggedIssue(value: unknown): value is LoggedIssue {
  return typeof value === "string" && REGISTERED_ISSUES.has(value);
}
