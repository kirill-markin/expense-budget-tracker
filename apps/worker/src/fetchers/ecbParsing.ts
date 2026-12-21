import { XMLParser } from "fast-xml-parser";
import { addDays } from "../dateUtils";
import { expectedEcbPublicationDate } from "../ecbFreshness";

export type EcbRate = Readonly<{
  currency: string;
  rate_date: string;
  rate_eur: number;
}>;

type Quote = Readonly<{ "@_currency"?: string; "@_rate"?: string }>;
type Publication = Readonly<{ "@_time"?: string; Cube?: Quote[] }>;
type EcbDocument = Readonly<{ Envelope?: { Cube?: { Cube?: Publication[] }[] } }>;

export function validateEcbDate(date: string | undefined): string {
  const utc = new Date(`${date}T00:00:00Z`);
  if (!date || !Number.isFinite(utc.getTime()) || utc.getUTCFullYear() < 1 || utc.toISOString().slice(0, 10) !== date) {
    throw new RangeError(`Invalid ECB publication date: ${date}`);
  }
  return date;
}

export function parseEcbRate(currency: string, date: string, value: string | undefined): EcbRate {
  const rate = Number(value);
  if (!value || !/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(rate) || rate <= 0) {
    throw new RangeError(`Invalid ECB rate: currency=${currency} date=${date} value=${JSON.stringify(value)}`);
  }
  return { currency, rate_date: date, rate_eur: rate };
}

export function parseEcbXml(
  xml: string,
  currencies: readonly string[],
  start: string,
  end: string,
): { oldestDate: string | undefined; rates: EcbRate[] } {
  const parser = new XMLParser({
    ignoreAttributes: false,
    removeNSPrefix: true,
    processEntities: false,
    isArray: (name) => name === "Cube",
  });
  const document: EcbDocument = parser.parse(xml, true);
  const groups = document.Envelope?.Cube;
  const publications = groups?.[0]?.Cube;
  if (groups?.length !== 1 || !publications?.length) {
    throw new Error("ECB XML requires dated publications under Envelope/Cube");
  }

  const dates = new Set<string>();
  const rates: EcbRate[] = [];
  for (const publication of publications) {
    const date = validateEcbDate(publication["@_time"]);
    if (date > end) continue;
    if (dates.has(date)) throw new Error(`Duplicate ECB publication for ${date}`);
    dates.add(date);
    if (date < start) continue;

    const missing = new Set(currencies);
    for (const quote of publication.Cube ?? []) {
      const currency = quote["@_currency"];
      if (!currency) throw new Error(`ECB quote missing currency for ${date}`);
      if (!currencies.includes(currency)) continue;
      if (!missing.delete(currency)) throw new Error(`Duplicate ECB quote for ${currency} on ${date}`);
      rates.push(parseEcbRate(currency, date, quote["@_rate"]));
    }
    if (missing.size > 0) {
      throw new Error(`Missing ECB quotes for ${date}: ${Array.from(missing).join(", ")}`);
    }
  }
  const [oldestDate, ...laterDates] = Array.from(dates).sort();
  // A missing latest publication is normal before release. A gap before a newer
  // publication would become permanent once that newer date is stored.
  for (const date of laterDates) {
    if (date <= start) continue;
    const previous = expectedEcbPublicationDate(addDays(date, -1));
    if (previous >= start && !dates.has(previous)) {
      throw new Error(`ECB XML missing publication for ${previous} before ${date}`);
    }
  }
  return { oldestDate, rates };
}
