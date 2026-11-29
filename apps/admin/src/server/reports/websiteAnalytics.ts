import { queryReport, type RawRow } from "../db";
import type { DateRange, ReportPeriod } from "./period";
import { buildWebsiteBucketsSql, buildWebsiteDetailsSql } from "./websiteAnalyticsSql";

const SOURCE = "marketing_site";
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const PUBLIC_ID_PATTERN = /^[a-z][a-z0-9_-]*(?::[a-z0-9][a-z0-9_-]*)?$/u;

export const WEBSITE_DIMENSIONS = {
  landing: "Landing page",
  link: "Clicked link",
  source: "Source",
  referrer: "Referrer site",
  device: "Device",
  locale: "Locale",
} as const;

export const WEBSITE_BREAKDOWN_LIMIT = 25;
export const WEBSITE_VISITS_PAGE_SIZE = 25;
export const WEBSITE_VISITS_MAX_PAGE = 1000;

export type WebsiteDimension = keyof typeof WEBSITE_DIMENSIONS;
export type WebsiteReportStatus = "disabled" | "awaiting_migration" | "ready";
export type WebsiteCoverage = "none" | "partial" | "full";
export type WebsiteBucket = Readonly<{
  bucketStart: string;
  selectedFrom: string;
  selectedTo: string;
  inProgress: boolean;
  coverage: WebsiteCoverage;
  engaged: number | null;
  notEngaged: number | null;
}>;

export type WebsiteComparison = Readonly<{ value: string; engaged: number; notEngaged: number }>;

export type WebsiteVisitorDay = Readonly<{
  day: string;
  subjectKind: "browser" | "daily_hash";
  engaged: boolean;
  pageId: string;
  distinctPages: number;
  readPage: boolean;
  clickedLinks: ReadonlyArray<string>;
  source: string;
  referrer: string | null;
  device: string;
  locale: string;
}>;

export type WebsiteDetails = Readonly<{
  buckets: ReadonlyArray<WebsiteBucket>;
  comparison: ReadonlyArray<WebsiteComparison>;
  visitorDays: ReadonlyArray<WebsiteVisitorDay>;
  engagedDays: number;
  notEngagedDays: number;
  matchingDays: number;
}>;

export type WebsiteDetailsFilters = Readonly<{
  dimension: WebsiteDimension;
  value: string | null;
  engaged: boolean | null;
  page: number;
}>;

const invalid = (column: string): Error => new Error(`Website analytics returned an invalid ${column} field`);

const requireString = (column: string, value: RawRow[string]): string => {
  if (typeof value !== "string") throw invalid(column);
  return value;
};

const requireDay = (row: RawRow, column: string): string => {
  const day = requireString(column, row[column]);
  if (!DAY_PATTERN.test(day)) throw invalid(column);
  return day;
};

const requirePublicId = (column: string, value: RawRow[string]): string => {
  const id = requireString(column, value);
  if (id.length > 160 || !PUBLIC_ID_PATTERN.test(id)) throw invalid(column);
  return id;
};

const requireCount = (row: RawRow, column: string): number => {
  const count = row[column];
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) throw invalid(column);
  return count;
};

const requireBoolean = (row: RawRow, column: string): boolean => {
  const value = row[column];
  if (typeof value !== "boolean") throw invalid(column);
  return value;
};

const requireArray = (row: RawRow, column: string): ReadonlyArray<RawRow[string]> => {
  const value = row[column];
  if (!Array.isArray(value)) throw invalid(column);
  return value;
};

const isRow = (value: RawRow[string]): value is RawRow =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseRows = <Row>(row: RawRow, column: string, parse: (entry: RawRow) => Row): ReadonlyArray<Row> =>
  requireArray(row, column).map((entry): Row => {
    if (!isRow(entry)) throw invalid(column);
    return parse(entry);
  });

const parseBucket = (row: RawRow): WebsiteBucket => {
  const coverage = row.coverage;
  if (coverage !== "full" && coverage !== "partial" && coverage !== "none") throw invalid("coverage");
  if (coverage === "none" && (row.engaged !== null || row.not_engaged !== null)) throw invalid("uncovered counts");
  return {
    bucketStart: requireDay(row, "bucket_start"),
    selectedFrom: requireDay(row, "selected_from"),
    selectedTo: requireDay(row, "selected_to"),
    inProgress: requireBoolean(row, "in_progress"),
    coverage,
    engaged: coverage === "none" ? null : requireCount(row, "engaged"),
    notEngaged: coverage === "none" ? null : requireCount(row, "not_engaged"),
  };
};

const parseComparison = (row: RawRow): WebsiteComparison => ({
  value: requireString("value", row.value),
  engaged: requireCount(row, "engaged"),
  notEngaged: requireCount(row, "not_engaged"),
});

const parseVisitorDay = (row: RawRow): WebsiteVisitorDay => {
  const subjectKind = row.subject_kind;
  if (subjectKind !== "browser" && subjectKind !== "daily_hash") throw invalid("subject_kind");
  return {
    day: requireDay(row, "utc_day"),
    subjectKind,
    engaged: requireBoolean(row, "engaged"),
    pageId: requirePublicId("page_id", row.page_id),
    distinctPages: requireCount(row, "distinct_pages"),
    readPage: requireBoolean(row, "read_page"),
    clickedLinks: requireArray(row, "clicked_links").map((link): string => requirePublicId("link_id", link)),
    source: requireString("acquisition_source", row.acquisition_source),
    referrer: row.referrer_site === null ? null : requireString("referrer_site", row.referrer_site),
    device: requireString("device_class", row.device_class),
    locale: requireString("locale", row.locale),
  };
};

const parseDetails = (row: RawRow): WebsiteDetails => ({
  buckets: parseRows(row, "buckets", parseBucket),
  comparison: parseRows(row, "comparison", parseComparison),
  visitorDays: parseRows(row, "visitor_days", parseVisitorDay),
  engagedDays: requireCount(row, "engaged_days"),
  notEngagedDays: requireCount(row, "not_engaged_days"),
  matchingDays: requireCount(row, "matching_days"),
});

export const loadWebsiteReportStatus = async (): Promise<WebsiteReportStatus> => {
  const enabled = process.env.ADMIN_WEBSITE_ANALYTICS_ENABLED;
  if (enabled === undefined || enabled === "false") return "disabled";
  if (enabled !== "true") throw new Error('ADMIN_WEBSITE_ANALYTICS_ENABLED must be "true" or "false"');
  const [ready] = await queryReport("website_analytics_readiness", `
    SELECT to_regclass('analytics.product_events') IS NOT NULL
      AND to_regclass('analytics.product_event_report_coverage') IS NOT NULL AS ready
  `, [], (row): boolean => requireBoolean(row, "ready"));
  if (ready === undefined) throw invalid("readiness");
  return ready ? "ready" : "awaiting_migration";
};

export const loadWebsiteBuckets = (range: DateRange, period: ReportPeriod): Promise<ReadonlyArray<WebsiteBucket>> =>
  queryReport(`website_analytics_buckets_${period}`, buildWebsiteBucketsSql(period), [SOURCE, range.from, range.to], parseBucket);

export const loadWebsiteDetails = async (
  range: DateRange,
  period: ReportPeriod,
  filters: WebsiteDetailsFilters,
): Promise<WebsiteDetails> => {
  if (!Number.isInteger(filters.page) || filters.page < 1 || filters.page > WEBSITE_VISITS_MAX_PAGE) {
    throw new Error(`Website analytics page must be an integer from 1 to ${WEBSITE_VISITS_MAX_PAGE}`);
  }
  const [details] = await queryReport(`website_analytics_details_${period}`, buildWebsiteDetailsSql(period), [
    SOURCE, range.from, range.to, filters.dimension, WEBSITE_BREAKDOWN_LIMIT + 1, filters.value, filters.engaged,
    WEBSITE_VISITS_PAGE_SIZE, (filters.page - 1) * WEBSITE_VISITS_PAGE_SIZE,
  ], parseDetails);
  if (details === undefined) throw invalid("details");
  return details;
};
