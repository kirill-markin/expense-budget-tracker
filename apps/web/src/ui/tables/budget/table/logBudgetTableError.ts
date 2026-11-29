"use client";

import type { LoggedIssue } from "@expense-budget-tracker/sentry-policy";

import { BudgetRequestError } from "@/ui/tables/budget/budgetTableApi";

const ERROR_ISSUES = {
  "create-adjustment": "web.budget.adjustment_create_failed",
  "delete-adjustment": "web.budget.adjustment_delete_failed",
  "flush-adjustment": "web.budget.adjustment_flush_failed",
  "fill-base": "web.budget.base_fill_failed",
  "save-base": "web.budget.base_save_failed",
  "load-viewport-range": "web.budget.viewport_range_failed",
  "refresh-visible-range": "web.budget.visible_range_failed",
  "load-year-totals": "web.budget.year_totals_failed",
} as const satisfies Record<string, LoggedIssue>;

export type BudgetRangeOperation = Extract<
  keyof typeof ERROR_ISSUES,
  "load-viewport-range" | "refresh-visible-range"
>;

type BudgetWarningOperation =
  | "recover-adjustment"
  | "viewport-range-retry"
  | "visible-range-retry"
  | "visible-range-superseded"
  | "year-totals-retry";

type BudgetDiagnostic<Operation extends string> = Readonly<{
  operation: Operation;
  error: unknown;
  detail?: string;
}>;

export class BudgetRangeSupersededError extends Error {}
export class BudgetAdjustmentUnavailableError extends Error {}

// Several editors can await the same in-flight adjustment save.
const reportedErrors = new WeakSet<Error>();

function isLocalFailure(error: unknown): boolean {
  return error instanceof BudgetRequestError
    || error instanceof BudgetRangeSupersededError
    || error instanceof BudgetAdjustmentUnavailableError
    || ((error instanceof Error || error instanceof DOMException)
      && (error.name === "AbortError" || error.name === "TimeoutError"));
}

function shouldCapture(error: unknown): error is Error {
  if (!(error instanceof Error) || isLocalFailure(error) || isLocalFailure(error.cause)) return false;
  if (reportedErrors.has(error)) return false;
  reportedErrors.add(error);
  return true;
}

export function logBudgetTableError({
  operation,
  error,
  detail,
}: BudgetDiagnostic<keyof typeof ERROR_ISSUES>): void {
  console.error("Budget table operation failed", { operation, detail }, error);
  if (process.env.NEXT_PUBLIC_SENTRY_DSN && shouldCapture(error)) {
    void import("@/lib/sentryBrowser")
      .then(({ captureLoggedError }) => captureLoggedError({ issue: ERROR_ISSUES[operation], error }))
      .catch((): void => {
        // A failed monitoring chunk must not introduce an unhandled rejection.
      });
  }
}

export function logBudgetTableWarning({
  operation,
  error,
  detail,
}: BudgetDiagnostic<BudgetWarningOperation>): void {
  console.warn("Budget table warning", { operation, detail }, error);
  if (process.env.NEXT_PUBLIC_SENTRY_DSN && operation === "recover-adjustment" && shouldCapture(error)) {
    void import("@/lib/sentryBrowser")
      .then(({ captureLoggedWarning }) => captureLoggedWarning({ issue: "web.budget.recovery_degraded", error }))
      .catch((): void => {
        // A failed monitoring chunk must not introduce an unhandled rejection.
      });
  }
}
