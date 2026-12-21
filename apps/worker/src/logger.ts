import type { EcbStalenessMetadata } from "@expense-budget-tracker/sentry-policy";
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
  | Readonly<{ action: "ecb_fresh_after_provider_failure"; expectedDate: string; error: string }>
  | (Readonly<{ action: "ecb_staleness_confirmed"; source: "ecb" }> & EcbStalenessMetadata)
  | Readonly<{ action: "insert_conflict"; attempted: number }>;

type FxErrorLog =
  | Readonly<{ action: "fetchers_failed"; failures: Readonly<Record<string, FetcherOutcome>> }>
  | Readonly<{ action: "ecb_freshness_recheck_failed"; recoveryDate: string; error: unknown }>
  | Readonly<{ action: "fx_transaction_rollback_failed"; error: unknown }>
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
    case "ecb_fresh_after_provider_failure":
    case "ecb_staleness_confirmed":
      console.warn(JSON.stringify(event));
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
    case "ecb_freshness_recheck_failed":
    case "fx_transaction_rollback_failed":
      console.error(JSON.stringify({ ...event, error: String(event.error) }));
      break;
    case "database_pool_error":
      // FxDbPoolErrorMetricFilter matches this literal text.
      console.error("Postgres pool error:", event.error);
      break;
  }
}
