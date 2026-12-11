import {
  defaultDateRange,
  parseDateRange,
  parseReportPeriod,
  type DateRange,
  type ReportPeriod,
} from "@/server/reports/period";
import { ACTIVITY_SURFACES, type ActivitySurface } from "@/server/reports/usersList";

export const LEVEL1_OVERVIEW_PATH = "/analytics/level-1-metrics";

/** Distinguishes an empty checkbox selection in a submitted form from a bare URL. */
export const SURFACES_SET_PARAM = "surfaces_set";

export const SURFACE_LABELS: Readonly<Record<ActivitySurface, string>> = { web: "Web", api: "API", mcp: "MCP" };

export type Level1SearchParams = Readonly<Record<string, string | ReadonlyArray<string> | undefined>>;

export type Level1Filters = Readonly<{
  range: DateRange;
  period: ReportPeriod;
  surfaces: ReadonlyArray<ActivitySurface>;
}>;

export type Level1FilterError = Readonly<{ parameter: string; value: string; message: string }>;

type Parsed<Value> = Readonly<{ ok: true; value: Value }> | Readonly<{ ok: false; error: Level1FilterError }>;

const parsedOrError = <Value,>(parameter: string, value: string, parse: () => Value): Parsed<Value> => {
  try {
    return { ok: true, value: parse() };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { ok: false, error: { parameter, value, message: error.message } };
  }
};

const readSingle = (params: Level1SearchParams, name: string): Parsed<string | undefined> => {
  const value = params[name];
  if (typeof value === "string" || value === undefined) return { ok: true, value };
  return {
    ok: false,
    error: { parameter: name, value: value.join(", "), message: `${name} must be given once, got ${value.length} values` },
  };
};

const isActivitySurface = (value: string): value is ActivitySurface =>
  ACTIVITY_SURFACES.some((surface: ActivitySurface): boolean => surface === value);

/**
 * No `surface` parameter means every surface, unless the filter form's marker shows that the
 * person unchecked them all. The result keeps the canonical surface order.
 */
const parseSurfaces = (params: Level1SearchParams): Parsed<ReadonlyArray<ActivitySurface>> => {
  const raw = params.surface;
  if (raw === undefined && params[SURFACES_SET_PARAM] !== undefined) {
    return { ok: false, error: { parameter: "surface", value: "", message: "select at least one surface" } };
  }
  if (raw === undefined) return { ok: true, value: ACTIVITY_SURFACES };
  const values: ReadonlyArray<string> = typeof raw === "string" ? [raw] : raw;
  const unknown = values.find((value: string): boolean => !isActivitySurface(value));
  if (unknown !== undefined) {
    return {
      ok: false,
      error: { parameter: "surface", value: unknown, message: `surface must be one of ${ACTIVITY_SURFACES.join(", ")}` },
    };
  }
  return { ok: true, value: ACTIVITY_SURFACES.filter((surface: ActivitySurface): boolean => values.includes(surface)) };
};

/** Missing parameters take the defaults: the last 60 days ending `today`, daily bars, every surface. */
export const parseLevel1Filters = (params: Level1SearchParams, today: string): Parsed<Level1Filters> => {
  const from = readSingle(params, "from");
  if (!from.ok) return from;
  const to = readSingle(params, "to");
  if (!to.ok) return to;
  const periodValue = readSingle(params, "period");
  if (!periodValue.ok) return periodValue;

  const defaults = defaultDateRange(today);
  const fromDay = from.value ?? defaults.from;
  const toDay = to.value ?? defaults.to;
  const range = parsedOrError("from/to", `${fromDay} – ${toDay}`, () => parseDateRange(fromDay, toDay, today));
  if (!range.ok) return range;
  const periodRaw = periodValue.value;
  const period: Parsed<ReportPeriod> = periodRaw === undefined
    ? { ok: true, value: "day" }
    : parsedOrError("period", periodRaw, () => parseReportPeriod(periodRaw));
  if (!period.ok) return period;
  const surfaces = parseSurfaces(params);
  if (!surfaces.ok) return surfaces;
  return { ok: true, value: { range: range.value, period: period.value, surfaces: surfaces.value } };
};

export const serializeLevel1Filters = ({ range, period, surfaces }: Level1Filters): URLSearchParams => {
  const query = new URLSearchParams({ from: range.from, to: range.to, period });
  for (const surface of surfaces) query.append("surface", surface);
  return query;
};
