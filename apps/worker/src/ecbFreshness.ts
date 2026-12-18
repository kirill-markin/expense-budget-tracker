import { ECB_CURRENCIES } from "./config";
import { addDays } from "./dateUtils";

type StaleEcbCurrency = Readonly<{
  currency: string;
  latestStoredDate: string | null;
}>;

export type EcbFreshness = Readonly<{
  expectedDate: string;
  staleCurrencies: readonly StaleEcbCurrency[];
}>;

// https://www.ecb.europa.eu/ecb/contacts/working-hours/html/index.en.html
const FIXED_TARGET_CLOSURES: ReadonlySet<string> = new Set(["01-01", "05-01", "12-25", "12-26"]);

// Oudin's Gregorian Easter calculation: https://aa.usno.navy.mil/faq/easter
function easterSunday(year: number): string {
  const century = Math.trunc(year / 100);
  const moonCycleYear = year % 19;
  const leapCenturies = Math.trunc(century / 4);
  const lunarCorrection = Math.trunc((century - Math.trunc((century - 17) / 25)) / 3);
  const epact = (century - leapCenturies - lunarCorrection + 19 * moonCycleYear + 15) % 30;
  const correctedEpact = epact === 29 || (epact === 28 && moonCycleYear > 10) ? epact - 1 : epact;
  const weekday = (year + Math.trunc(year / 4) + correctedEpact + 2 - century + leapCenturies) % 7;
  return addDays(`${String(year).padStart(4, "0")}-03-28`, correctedEpact - weekday);
}

function isTargetOperatingDay(date: string): boolean {
  const utcDate = new Date(`${date}T00:00:00Z`);
  const weekday = utcDate.getUTCDay();
  if (weekday === 0 || weekday === 6 || FIXED_TARGET_CLOSURES.has(date.slice(5))) {
    return false;
  }

  const easter = easterSunday(utcDate.getUTCFullYear());
  return date !== addDays(easter, -2) && date !== addDays(easter, 1);
}

export function expectedEcbPublicationDate(recoveryDate: string): string {
  const utcDate = new Date(`${recoveryDate}T00:00:00Z`);
  if (
    !Number.isFinite(utcDate.getTime()) ||
    utcDate.getUTCFullYear() < 1 ||
    utcDate.toISOString().slice(0, 10) !== recoveryDate
  ) {
    throw new RangeError(`ECB freshness requires a UTC calendar date (YYYY-MM-DD), received ${recoveryDate}`);
  }

  let date = recoveryDate;
  while (!isTargetOperatingDay(date)) {
    date = addDays(date, -1);
  }
  return date;
}

export function assessEcbFreshness(
  expectedDate: string,
  latestDatesOnOrBeforeExpectedDate: ReadonlyMap<string, string>,
): EcbFreshness {
  const staleCurrencies: StaleEcbCurrency[] = [];
  for (const currency of ECB_CURRENCIES) {
    const latestStoredDate = latestDatesOnOrBeforeExpectedDate.get(currency) ?? null;
    if (latestStoredDate !== null && latestStoredDate > expectedDate) {
      throw new RangeError(
        `ECB freshness for ${currency} requires a stored date on or before ${expectedDate}, received ${latestStoredDate}`,
      );
    }
    if (latestStoredDate !== expectedDate) {
      staleCurrencies.push({ currency, latestStoredDate });
    }
  }
  return { expectedDate, staleCurrencies };
}

/** Call with the UTC schedule day once that day's publication is due. */
export async function checkEcbFreshness(recoveryDate: string): Promise<EcbFreshness> {
  const expectedDate = expectedEcbPublicationDate(recoveryDate);
  const { withClient } = await import("./db");
  // Cutover rates still serve reports and occupy the same keys as ECB rates.
  const { rows } = await withClient((client) => client.query<{ base_currency: string; latest_date: string }>(
    `SELECT base_currency, to_char(MAX(rate_date), 'YYYY-MM-DD') AS latest_date
     FROM fx_rates_raw
     WHERE base_currency = ANY($1) AND quote_currency = 'USD'
       AND source IN ('ecb', 'legacy_exchange_rates')
       AND rate_date <= $2::date
     GROUP BY base_currency`,
    [ECB_CURRENCIES, expectedDate],
  ));
  const latestDates = new Map<string, string>(rows.map((row) => [row.base_currency, row.latest_date]));
  return assessEcbFreshness(expectedDate, latestDates);
}
