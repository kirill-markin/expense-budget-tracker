import { ECB_BASE_URL, ECB_CURRENCIES, ECB_EARLIEST_DATE, ECB_RECENT_URL } from "../config";
import { addDays, daysBetween, todayIso } from "../dateUtils";
import { getRateDateRanges, insertRows } from "../dbQueries";
import { expectedEcbPublicationDate, type EcbFreshness } from "../ecbFreshness";
import { logWarning } from "../logger";
import type { FxRawRateRow, DateRange, FetcherResult } from "../types";
import { parseEcbRate, parseEcbXml, validateEcbDate, type EcbRate } from "./ecbParsing";

const SOURCE = "ecb";

function parseEcbCsv(csvText: string, currencies: readonly string[], start: string, end: string): EcbRate[] {
  if (csvText.trim() === "") {
    return [];
  }

  const lines = csvText.split("\n");
  const headers = lines[0].trim().split(",");
  const currencyIdx = headers.indexOf("CURRENCY");
  const timePeriodIdx = headers.indexOf("TIME_PERIOD");
  const obsValueIdx = headers.indexOf("OBS_VALUE");

  if (currencyIdx === -1 || timePeriodIdx === -1 || obsValueIdx === -1) {
    throw new Error(
      `ECB CSV missing required columns. Headers: ${headers.join(", ")}`,
    );
  }

  const rates: EcbRate[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const cols = line.split(",");
    const currency = cols[currencyIdx];
    if (!currencies.includes(currency)) continue;
    const date = validateEcbDate(cols[timePeriodIdx]);
    if (date < start || date > end) continue;
    const value = cols[obsValueIdx];
    if (value === "") continue;
    rates.push(parseEcbRate(currency, date, value));
  }
  return rates;
}

function convertEurRatesToUsd(ecbRates: EcbRate[]): FxRawRateRow[] {
  const ratesByDate: Record<string, Record<string, number>> = {};
  for (const rate of ecbRates) {
    if (!ratesByDate[rate.rate_date]) {
      ratesByDate[rate.rate_date] = {};
    }
    ratesByDate[rate.rate_date][rate.currency] = rate.rate_eur;
  }

  const rows: FxRawRateRow[] = [];
  for (const rateDate of Object.keys(ratesByDate).sort()) {
    const dayRates = ratesByDate[rateDate];
    if (dayRates["USD"] === undefined) {
      throw new Error(
        `No EUR/USD rate from ECB for ${rateDate}. Available currencies: ${Object.keys(dayRates).sort().join(", ")}`,
      );
    }
    const eurUsd = dayRates["USD"];

    for (const currency of Object.keys(dayRates).sort()) {
      const rate = currency === "USD" ? eurUsd : eurUsd / dayRates[currency];
      if (!Number.isFinite(rate) || Number(rate.toFixed(9)) <= 0) {
        throw new RangeError(`Invalid ECB USD conversion for ${currency} on ${rateDate}: ${rate}`);
      }
      rows.push({
        base_currency: currency === "USD" ? "EUR" : currency,
        quote_currency: "USD",
        rate_date: rateDate,
        rate: rate.toFixed(9),
        source: SOURCE,
      });
    }
  }
  return rows;
}

// SDMX can take ~122 s to return the full history. Both feeds share one budget
// to leave time for persistence and the daily rebuild in the 300 s Lambda.
const ECB_REQUEST_TIMEOUT_BASE_MS = 30_000;

const ECB_REQUEST_TIMEOUT_PER_DAY_MS = 20;

const ECB_REQUEST_TIMEOUT_MAX_MS = 240_000;

const ECB_TOTAL_BUDGET_MS = 240_000;

const ECB_REQUEST_ATTEMPTS = 3;

const ECB_RETRY_DELAY_MS = 1_000;

type EcbAttempt =
  | { kind: "ok"; body: string }
  | { kind: "transient"; error: Error }
  | { kind: "permanent"; error: Error };

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requestTimeoutMs(days: number): number {
  return Math.min(
    ECB_REQUEST_TIMEOUT_BASE_MS + days * ECB_REQUEST_TIMEOUT_PER_DAY_MS,
    ECB_REQUEST_TIMEOUT_MAX_MS,
  );
}

async function attemptEcbRequest(url: string, timeoutMs: number): Promise<EcbAttempt> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (response.ok) {
      return { kind: "ok", body: await response.text() };
    }
    // 5xx and 429 can clear on their own; any other 4xx is a defect in the request
    // itself (bad currency key, malformed period) that an identical retry repeats.
    const error = new Error(`ECB API error: ${response.status} ${response.statusText} (${url})`);
    if (response.status >= 500 || response.status === 429) {
      return { kind: "transient", error };
    }
    return { kind: "permanent", error };
  } catch (error) {
    // Connection failure, or the per-attempt timeout aborting the request or body read.
    return {
      kind: "transient",
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

async function fetchEcbText(url: string, timeoutMs: number, deadline: number): Promise<string> {
  let lastError: Error | undefined;

  for (let attempt = 1; attempt <= ECB_REQUEST_ATTEMPTS; attempt++) {
    if (attempt > 1) {
      await delay(ECB_RETRY_DELAY_MS * (attempt - 1));
      if (Date.now() + timeoutMs > deadline) {
        break;
      }
    }

    const attemptTimeout = Math.min(timeoutMs, deadline - Date.now());
    if (attemptTimeout <= 0) break;
    const result = await attemptEcbRequest(url, attemptTimeout);
    if (result.kind === "ok") {
      return result.body;
    }
    if (result.kind === "permanent") {
      throw result.error;
    }

    lastError = result.error;
    logWarning({
      action: "ecb_request_attempt_failed",
      url,
      attempt,
      attempts: ECB_REQUEST_ATTEMPTS,
      timeoutMs: attemptTimeout,
      error: result.error,
    });
  }

  throw lastError ?? new Error(`ECB request budget exhausted: ${url}`);
}

async function fetchEcbHistory(
  currenciesWithUsd: string[],
  startPeriod: string,
  endPeriod: string,
  deadline: number,
): Promise<FxRawRateRow[]> {
  const currencyKey = currenciesWithUsd.join("+");
  const url = `${ECB_BASE_URL}/D.${currencyKey}.EUR.SP00.A?format=csvdata&startPeriod=${startPeriod}&endPeriod=${endPeriod}`;
  const days = daysBetween(startPeriod, endPeriod) + 1;
  const timeoutMs = requestTimeoutMs(days);

  console.log("Fetching ECB rates", { url, days, timeout_ms: timeoutMs });

  const csv = await fetchEcbText(url, timeoutMs, deadline);
  const rows = convertEurRatesToUsd(parseEcbCsv(csv, currenciesWithUsd, startPeriod, endPeriod));
  // Advancing the stored maximum past an incomplete handoff would hide the gap on later runs.
  const lastDay = new Set(rows.filter((row) => row.rate_date === endPeriod).map((row) => row.base_currency));
  const missing = ECB_CURRENCIES.filter((currency) => !lastDay.has(currency));
  if (missing.length > 0) {
    throw new Error(`Missing ECB history for ${endPeriod}: ${missing.join(", ")} (${url})`);
  }
  return rows;
}

const RECENT_PROVIDER_ERROR = "ECB_RECENT_PROVIDER_ERROR";
const ECB_XML_WINDOW_DAYS = 90;

export function isRecentEcbProviderError(error: unknown): error is Error & { code: typeof RECENT_PROVIDER_ERROR } {
  return error instanceof Error && "code" in error && error.code === RECENT_PROVIDER_ERROR;
}

export function canDeferEcbFailure(error: unknown): boolean {
  return isRecentEcbProviderError(error) && "withinRecoveryWindow" in error && error.withinRecoveryWindow === true;
}

async function fetchRecentEcbRates(
  currencies: string[],
  start: string,
  end: string,
  deadline: number,
): Promise<{ oldestDate: string | undefined; rows: FxRawRateRow[] }> {
  try {
    const xml = await fetchEcbText(ECB_RECENT_URL, ECB_REQUEST_TIMEOUT_BASE_MS, deadline);
    const { oldestDate, rates } = parseEcbXml(xml, currencies, start, end);
    return { oldestDate, rows: convertEurRatesToUsd(rates) };
  } catch (cause) {
    const error = new Error(`ECB XML request for ${start} to ${end} (${ECB_RECENT_URL}) failed: ${String(cause)}`, { cause });
    const lastPublication = expectedEcbPublicationDate(end);
    const lastOutsideWindow = expectedEcbPublicationDate(addDays(lastPublication, -ECB_XML_WINDOW_DAYS));
    throw Object.assign(error, { code: RECENT_PROVIDER_ERROR, withinRecoveryWindow: start > lastOutsideWindow });
  }
}

function determineEcbCurrencies(requested: readonly string[]): string[] {
  const ecbCurrencies = new Set<string>(["USD"]);
  for (const ccy of requested) {
    if (ccy === "USD") {
      throw new Error("USD should not be in ECB_CURRENCIES config (it's the target)");
    }
    if (ccy !== "EUR") {
      ecbCurrencies.add(ccy);
    }
  }
  return Array.from(ecbCurrencies).sort();
}

function filterNewRows(
  allRows: FxRawRateRow[],
  dateRanges: Record<string, DateRange>,
  requestedCurrencies: string[],
): FxRawRateRow[] {
  const newRows: FxRawRateRow[] = [];
  for (const row of allRows) {
    if (!requestedCurrencies.includes(row.base_currency)) {
      continue;
    }
    const existing = dateRanges[row.base_currency];
    if (!existing || row.rate_date < existing.min_date || row.rate_date > existing.max_date) {
      newRows.push(row);
    }
  }
  return newRows;
}

export async function recoverEcbRates({ expectedDate, staleCurrencies }: EcbFreshness): Promise<number> {
  const starts = new Map<string, string>();
  for (const { currency, latestStoredDate } of staleCurrencies) {
    if (latestStoredDate === null) {
      throw new Error(`ECB recovery requires a history backfill for ${currency} before ${expectedDate}`);
    }
    starts.set(currency, addDays(latestStoredDate, 1));
  }
  const start = Array.from(starts.values()).sort()[0];
  const { oldestDate, rows } = await fetchRecentEcbRates(
    determineEcbCurrencies(Array.from(starts.keys())), start, expectedDate, Date.now() + ECB_TOTAL_BUDGET_MS,
  );
  if (oldestDate && start <= expectedEcbPublicationDate(addDays(oldestDate, -1))) {
    throw new Error(`ECB recovery cannot skip missing history from ${start} before XML starts on ${oldestDate}`);
  }
  return insertRows(rows.filter((row) => {
    const firstMissing = starts.get(row.base_currency);
    return firstMissing !== undefined && row.rate_date >= firstMissing;
  }));
}

export async function run(): Promise<FetcherResult> {
  const ecbCurrencies = determineEcbCurrencies(ECB_CURRENCIES);
  const dateRanges = await getRateDateRanges(ECB_CURRENCIES);

  // Only a currency without any row needs the full history; otherwise fetch forward
  // from what is already stored, so a daily run covers one or two days.
  const needsBackfill = ECB_CURRENCIES.some((c) => !(c in dateRanges));

  let start: string;
  if (needsBackfill) {
    start = ECB_EARLIEST_DATE;
  } else {
    const earliestMax = Object.values(dateRanges)
      .map((r) => r.max_date)
      .sort()[0];
    start = addDays(earliestMax, 1);
  }

  const end = todayIso();

  if (start > end) {
    console.log("All ECB rates are up to date");
    return { inserted: 0, latest_date: end, missing_currencies: [] };
  }

  const deadline = Date.now() + ECB_TOTAL_BUDGET_MS;
  const recent = await fetchRecentEcbRates(ecbCurrencies, start, end, deadline);
  const historyEnd = recent.oldestDate && expectedEcbPublicationDate(addDays(recent.oldestDate, -1));
  const allRows = historyEnd && start <= historyEnd
    ? [...await fetchEcbHistory(ecbCurrencies, start, historyEnd, deadline), ...recent.rows]
    : recent.rows;

  if (allRows.length === 0) {
    // ECB published nothing in this period: a weekend, a TARGET holiday, or a run
    // before the ~16:00 CET publication.
    console.log(`No ECB observations for period ${start} to ${end}`);
    const storedMaxDates = Object.values(dateRanges).map((r) => r.max_date).sort();
    const latestStored =
      storedMaxDates.length > 0 ? storedMaxDates[storedMaxDates.length - 1] : end;
    return { inserted: 0, latest_date: latestStored, missing_currencies: [] };
  }

  const returnedCurrencies = new Set(allRows.map((r) => r.base_currency));
  const missing = ECB_CURRENCIES.filter((c) => !returnedCurrencies.has(c));
  if (missing.length > 0) {
    logWarning({ action: "ecb_currencies_missing", currencies: missing });
  }

  const newRows = filterNewRows(allRows, dateRanges, ECB_CURRENCIES);
  const inserted = await insertRows(newRows);

  const latestInserted =
    newRows.length > 0
      ? newRows.map((r) => r.rate_date).sort().reverse()[0]
      : end;

  console.log(`ECB: inserted ${inserted} rows, latest date: ${latestInserted}`);

  return { inserted, latest_date: latestInserted, missing_currencies: missing };
}
