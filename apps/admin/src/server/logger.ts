import { captureLoggedError, type LoggedIssue } from "@expense-budget-tracker/sentry-policy";

type AdminAuthEvent =
  | Readonly<{ domain: "admin_auth"; action: "refresh" }>
  | Readonly<{ domain: "admin_auth"; action: "refresh_failed"; error: string }>
  | Readonly<{ domain: "admin_auth"; action: "session_invalid"; error: string }>
  | Readonly<{ domain: "admin_auth"; action: "forbidden"; userId: string | null; path: string }>
  | Readonly<{ domain: "admin_auth"; action: "method_not_allowed"; method: string; path: string }>
  | Readonly<{ domain: "admin_auth"; action: "non_loopback_host"; host: string | null; path: string }>;

/**
 * `pool_error` is an idle pooled connection closed by the server (RDS
 * maintenance, restart, failover); node-postgres discards the client itself.
 */
type DbEvent =
  | Readonly<{ domain: "db"; action: "pool_error"; error: string }>
  | Readonly<{ domain: "db"; action: "query"; name: string; durationMs: number; rowCount: number }>
  | Readonly<{ domain: "db"; action: "query_error"; name: string; durationMs: number; error: string }>;

type AdminReportEvent = Readonly<{
  domain: "admin_report";
  action: "website_overview_failed" | "main_funnel_failed";
  error: string;
}>;

type LogEvent = AdminAuthEvent | AdminReportEvent | DbEvent;

export const log = (event: LogEvent): void => {
  console.log(JSON.stringify(event));
};

type AdminErrorReport = Readonly<{ issue: Extract<LoggedIssue, `admin.${string}`>; error: Error }>;

export const reportAdminError = (report: AdminErrorReport): void => {
  captureLoggedError(report);
};
