export const CHAT_REQUEST_FAILED_ISSUE = "web.chat.request_failed";

export const WEB_BROWSER_LOGGED_ISSUES = [
  "web.budget.adjustment_create_failed",
  "web.budget.adjustment_delete_failed",
  "web.budget.adjustment_flush_failed",
  "web.budget.base_fill_failed",
  "web.budget.base_save_failed",
  "web.budget.operation_failed",
  "web.budget.viewport_range_failed",
  "web.budget.visible_range_failed",
  "web.budget.year_totals_failed",
  "web.budget.recovery_degraded",
  CHAT_REQUEST_FAILED_ISSUE,
] as const;
