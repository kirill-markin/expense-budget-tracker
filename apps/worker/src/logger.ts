import { captureLoggedWarning } from "@expense-budget-tracker/sentry-policy";
import type { FetcherOutcome } from "./types";

type FxWarningLog =
  | Readonly<{
    action: "ecb_request_attempt_failed";
    url: string;
    attempt: number;
    attempts: number;
    timeoutMs: number;
    error: Error;
  }>
  | Readonly<{ action: "ecb_currencies_missing"; currencies: readonly string[] }>
  | Readonly<{ action: "insert_conflict"; attempted: number }>;

type FxErrorLog =
  | Readonly<{ action: "fetchers_failed"; failures: Readonly<Record<string, FetcherOutcome>> }>
  | Readonly<{ action: "database_pool_error"; error: Error }>;

export function logWarning(event: FxWarningLog): void {
  switch (event.action) {
    case "ecb_request_attempt_failed":
      console.warn("ECB request attempt failed", {
        url: event.url,
        attempt: event.attempt,
        attempts: event.attempts,
        timeout_ms: event.timeoutMs,
        error: event.error.message,
      });
      break;
    case "ecb_currencies_missing":
      console.warn(`ECB did not return rates for currencies: ${event.currencies.join(", ")} (they may be suspended)`);
      break;
    case "insert_conflict":
      console.warn("INSERT returned 0 affected rows", { attempted: event.attempted });
      break;
  }
}

export function logError(event: FxErrorLog): void {
  switch (event.action) {
    case "fetchers_failed":
      console.error("Fetcher errors:", JSON.stringify(event.failures));
      break;
    case "database_pool_error":
      // FxDbPoolErrorMetricFilter matches this literal text.
      console.error("Postgres pool error:", event.error);
      break;
  }
}

type FxCoverageWarning = Readonly<{
  staleCurrencies: readonly string[];
  canCaptureLoggedIssue?: () => boolean;
}>;

export function reportFxCoverageWarning({ staleCurrencies, canCaptureLoggedIssue }: FxCoverageWarning): void {
  if (staleCurrencies.length > 0 && canCaptureLoggedIssue?.()) {
    captureLoggedWarning({ issue: "backend.fx.partial_failure", error: null });
  }
}
