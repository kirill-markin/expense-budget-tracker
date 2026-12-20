import type { ErrorEvent } from "@sentry/core";

import { LOGGED_ISSUE_TAG } from "./index.js";
import { FX_PARTIAL_FAILURE_ISSUE } from "./lambda.js";

// Keep the telemetry allowlist independent of changes to the worker's fetch configuration.
const ECB_CURRENCIES: ReadonlySet<string> = new Set(["CAD", "DKK", "EUR", "GBP", "TRY"]);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/u;

type StaleEcbCurrency = Readonly<{ currency: string; lastActualRateDate: string | null }>;

export type EcbStalenessMetadata = Readonly<{
  expectedDate: string;
  staleCurrencies: readonly StaleEcbCurrency[];
}>;

function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 10 || !ISO_DATE.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function createEcbStalenessWarning(
  expectedDate: unknown,
  rows: unknown,
): Pick<ErrorEvent, "level" | "message" | "tags" | "fingerprint" | "extra"> | null {
  if (!isIsoDate(expectedDate) || !Array.isArray(rows)) return null;
  const count: number = rows.length;
  if (count < 1 || count > ECB_CURRENCIES.size) return null;

  const currencies = new Set<string>();
  const staleCurrencies: StaleEcbCurrency[] = [];
  for (let index = 0; index < count; index += 1) {
    const row: unknown = rows[index];
    if (typeof row !== "object" || row === null || !("currency" in row) || !("lastActualRateDate" in row)) return null;
    const { currency, lastActualRateDate } = row;
    if (typeof currency !== "string" || !ECB_CURRENCIES.has(currency) || currencies.has(currency)) return null;
    if (lastActualRateDate !== null && (!isIsoDate(lastActualRateDate) || lastActualRateDate >= expectedDate)) return null;

    currencies.add(currency);
    staleCurrencies.push({ currency, lastActualRateDate });
  }

  return {
    level: "warning",
    message: FX_PARTIAL_FAILURE_ISSUE,
    tags: { service: "fx", [LOGGED_ISSUE_TAG]: FX_PARTIAL_FAILURE_ISSUE, fx_source: "ecb" },
    fingerprint: [FX_PARTIAL_FAILURE_ISSUE],
    extra: { expected_date: expectedDate, stale_currencies: staleCurrencies },
  };
}
