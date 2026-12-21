import { captureConfirmedEcbStaleness } from "@expense-budget-tracker/sentry-policy";
import { checkEcbFreshness, type EcbFreshness } from "./ecbFreshness";
import { isRecentEcbProviderError, recoverEcbRates } from "./fetchers/ecb";
import { logError, logWarning } from "./logger";
import { rebuildDailyRates } from "./rebuildDailyRates";
import type { RebuildDailyRatesResult } from "./types";

type EcbRecoveryResult = EcbFreshness & Readonly<{
  inserted: number;
  rebuild: RebuildDailyRatesResult;
}>;

export function getEcbRecoveryDate(event: unknown): string | undefined {
  if (typeof event !== "object" || event === null || !("kind" in event) || event.kind !== "ecb-recovery") {
    return undefined;
  }

  const scheduledAt = "scheduledAt" in event ? event.scheduledAt : undefined;
  if (typeof scheduledAt === "string") {
    const timestamp = new Date(scheduledAt);
    if (Number.isFinite(timestamp.getTime()) && timestamp.getUTCFullYear() >= 1 && timestamp.getUTCFullYear() <= 9999) {
      const iso = timestamp.toISOString();
      if (scheduledAt === iso || scheduledAt === iso.replace(".000Z", "Z")) {
        return iso.slice(0, 10);
      }
    }
  }
  throw new TypeError("Invalid ECB recovery event: scheduledAt must be an ISO 8601 UTC timestamp from EventBridge");
}

async function confirmFreshness(
  recoveryDate: string,
  canCaptureLoggedIssue: (() => boolean) | undefined,
): Promise<EcbFreshness> {
  const freshness = await checkEcbFreshness(recoveryDate);
  if (freshness.staleCurrencies.length > 0) {
    const report = {
      expectedDate: freshness.expectedDate,
      staleCurrencies: freshness.staleCurrencies.map(({ currency, latestStoredDate }) => ({
        currency,
        lastActualRateDate: latestStoredDate,
      })),
    };
    logWarning({ action: "ecb_staleness_confirmed", source: "ecb", ...report });
    if (canCaptureLoggedIssue?.()) captureConfirmedEcbStaleness(report);
  }
  return freshness;
}

export async function runEcbRecovery(
  recoveryDate: string,
  canCaptureLoggedIssue: (() => boolean) | undefined,
): Promise<EcbRecoveryResult> {
  const initial = await checkEcbFreshness(recoveryDate);
  let inserted = 0;
  let fetchFailure: { error: unknown } | undefined;
  if (initial.staleCurrencies.length > 0) {
    try {
      inserted = await recoverEcbRates(initial);
    } catch (error) {
      fetchFailure = { error };
    }
  }

  // The rebuild can publish a previous invocation's raw writes even when ECB is already fresh.
  const [rebuild] = await Promise.allSettled([rebuildDailyRates()]);
  const [confirmed] = await Promise.allSettled([confirmFreshness(recoveryDate, canCaptureLoggedIssue)]);
  if (confirmed.status === "rejected" && (fetchFailure || rebuild.status === "rejected")) {
    logError({ action: "ecb_freshness_recheck_failed", recoveryDate, error: confirmed.reason });
  }
  if (fetchFailure && rebuild.status === "rejected") {
    throw new AggregateError(
      [fetchFailure.error, rebuild.reason],
      `ECB recovery fetch failed (${String(fetchFailure.error)}) and daily rebuild failed (${String(rebuild.reason)})`,
    );
  }
  if (rebuild.status === "rejected") throw rebuild.reason;
  if (confirmed.status === "rejected") throw fetchFailure ? fetchFailure.error : confirmed.reason;

  const { expectedDate, staleCurrencies } = confirmed.value;
  if (fetchFailure) {
    // A concurrent writer may have supplied the missing publication while XML was unavailable.
    if (staleCurrencies.length > 0 || !isRecentEcbProviderError(fetchFailure.error)) throw fetchFailure.error;
    logWarning({ action: "ecb_fresh_after_provider_failure", expectedDate, error: String(fetchFailure.error) });
  }
  if (staleCurrencies.length > 0) {
    const missing = staleCurrencies.map(({ currency, latestStoredDate }) =>
      `${currency} (last stored: ${latestStoredDate ?? "none"})`);
    throw new Error(`ECB rates still stale after recovery for ${expectedDate}: ${missing.join(", ")}`);
  }

  return { ...confirmed.value, inserted, rebuild: rebuild.value };
}
