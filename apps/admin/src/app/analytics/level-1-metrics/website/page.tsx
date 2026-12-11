import type { ReactElement } from "react";

import { defaultDateRange, parseDateRange, parseReportPeriod, type DateRange, type ReportPeriod } from "@/server/reports/period";
import { ACTIVITY_SURFACES } from "@/server/reports/usersList";
import {
  loadWebsiteDetails,
  loadWebsiteReportStatus,
  WEBSITE_BREAKDOWN_LIMIT,
  WEBSITE_DIMENSIONS,
  WEBSITE_VISITS_MAX_PAGE,
  WEBSITE_VISITS_PAGE_SIZE,
  type WebsiteDetailsFilters,
  type WebsiteDimension,
} from "@/server/reports/websiteAnalytics";
import { formatCount } from "@/ui/bucketFormat";
import formStyles from "@/ui/FilterBar.module.css";
import { MetricEmptyState } from "@/ui/MetricCard";

import levelStyles from "../level1.module.css";
import {
  WEBSITE_COVERAGE,
  WEBSITE_ENGAGEMENT,
  WEBSITE_UNITS,
  WebsiteBucketsTable,
  WebsiteEmptyState,
  WebsiteEngagementChart,
  WebsiteNotEngagedChart,
} from "../websiteMetrics";
import styles from "../websiteMetrics.module.css";
import { ComparisonTable, dimensionLabel, VisitorDaysTable } from "./tables";

const OVERVIEW_PATH = "/analytics/level-1-metrics";
const DETAILS_PATH = `${OVERVIEW_PATH}/website`;
const VALUE_PATTERN = /^[a-zA-Z0-9:_-]{0,160}$/u;
type SearchParams = Readonly<Record<string, string | ReadonlyArray<string> | undefined>>;

type Selection = Readonly<{
  range: DateRange;
  period: ReportPeriod;
  filters: WebsiteDetailsFilters;
  reportQuery: URLSearchParams;
}>;

const readParam = (search: SearchParams, name: string): string | undefined => {
  const value = search[name];
  if (value === undefined || typeof value === "string") return value;
  throw new Error(`The ${name} parameter must be given once.`);
};

const isWebsiteDimension = (value: string): value is WebsiteDimension =>
  Object.hasOwn(WEBSITE_DIMENSIONS, value);

const DIMENSIONS = Object.keys(WEBSITE_DIMENSIONS).filter(isWebsiteDimension);

const parseSelection = (search: SearchParams, today: string): Selection => {
  const defaults = defaultDateRange(today);
  const range = parseDateRange(readParam(search, "from") ?? defaults.from, readParam(search, "to") ?? defaults.to, today);
  const period = parseReportPeriod(readParam(search, "period") ?? "day");
  const dimension = readParam(search, "dimension") ?? "landing";
  if (!isWebsiteDimension(dimension)) throw new Error("Select a valid breakdown dimension.");
  const value = readParam(search, "value") ?? null;
  if (value !== null && !VALUE_PATTERN.test(value)) throw new Error("Select a valid breakdown value.");
  const cohort = readParam(search, "cohort");
  if (cohort !== undefined && cohort !== "engaged" && cohort !== "not_engaged") throw new Error("Select a valid cohort.");
  const engaged = cohort === undefined ? null : cohort === "engaged";
  const page = Number(readParam(search, "page") ?? "1");
  if (!Number.isInteger(page) || page < 1 || page > WEBSITE_VISITS_MAX_PAGE) throw new Error("Select a valid visitor-day page.");

  const reportQuery = new URLSearchParams({ from: range.from, to: range.to, period });
  const surfaces = search.surface;
  for (const surface of ACTIVITY_SURFACES) {
    if (typeof surfaces === "string" ? surfaces === surface : surfaces?.includes(surface)) {
      reportQuery.append("surface", surface);
    }
  }
  return { range, period, filters: { dimension, value, engaged, page }, reportQuery };
};

const detailsHref = (reportQuery: URLSearchParams, filters: WebsiteDetailsFilters): string => {
  const query = new URLSearchParams(reportQuery);
  query.set("dimension", filters.dimension);
  if (filters.value !== null) query.set("value", filters.value);
  if (filters.engaged !== null) query.set("cohort", filters.engaged ? "engaged" : "not_engaged");
  if (filters.page !== 1) query.set("page", String(filters.page));
  return `${DETAILS_PATH}?${query}#visitor-days`;
};

export default async function WebsiteDetailsPage(props: Readonly<{ searchParams: Promise<SearchParams> }>): Promise<ReactElement> {
  const search = await props.searchParams;
  let selection: Selection;
  try {
    selection = parseSelection(search, new Date().toISOString().slice(0, 10));
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return (
      <>
        <h1 className={levelStyles.title}>Website details</h1>
        <p className={levelStyles.error} role="alert">Invalid report filters. Open Details from Level 1 metrics.</p>
        <a href={OVERVIEW_PATH}>Back to Level 1 metrics</a>
      </>
    );
  }

  const { range, period, filters, reportQuery } = selection;
  const status = await loadWebsiteReportStatus();
  const report = status === "ready" ? await loadWebsiteDetails(range, period, filters) : null;
  const hasCoverage = report?.buckets.some((bucket): boolean => bucket.coverage !== "none") ?? false;
  const hasCoverageGaps = report?.buckets.some((bucket): boolean => bucket.coverage !== "full") ?? false;
  const dimensionTitle = WEBSITE_DIMENSIONS[filters.dimension];
  const selectedValue = report?.comparison.find((row) => row.value === filters.value);
  const allDays = { dimension: filters.dimension, value: null, engaged: null, page: 1 } as const;
  const pageStart = (filters.page - 1) * WEBSITE_VISITS_PAGE_SIZE;

  return (
    <>
      <h1 className={levelStyles.title}>Website details</h1>
      <p className={levelStyles.summary}>{range.from} – {range.to} UTC · Grouped by {period}</p>
      <p><a href={`${OVERVIEW_PATH}?${reportQuery}`}>Back to Level 1 metrics</a></p>

      {report !== null && hasCoverage ? (
        <>
          <section className={styles.section} aria-labelledby="coverage-title">
            <header className={styles.chartHeader}>
              <h2 id="coverage-title">Website engagement</h2>
              <details>
                <summary className={styles.methodologyToggle} aria-label="Website engagement methodology">
                  <span aria-hidden="true">i</span>
                </summary>
                <ul className={styles.methodologyNotes}>
                  <li>{WEBSITE_ENGAGEMENT}</li>
                  <li>{WEBSITE_UNITS}</li>
                  <li>{WEBSITE_COVERAGE}</li>
                </ul>
              </details>
            </header>
            <div className={`${levelStyles.grid} ${styles.chartPair}`}>
              <WebsiteEngagementChart period={period} buckets={report.buckets} />
              <WebsiteNotEngagedChart period={period} buckets={report.buckets} />
            </div>
            <WebsiteBucketsTable period={period} buckets={report.buckets} />
          </section>
          <section className={styles.section} aria-labelledby="comparison-title">
            <h2 id="comparison-title">Compare visitor-days</h2>
            <p className={levelStyles.summary}>
              {formatCount(report.engagedDays)} engaged · {formatCount(report.notEngagedDays)} not engaged.
              A recognized browser can appear on more than one day.
            </p>
            {hasCoverageGaps && (
              <p className={levelStyles.summary}>
                Totals cover measured time only. Open Counts by {period} to see coverage for each period.
              </p>
            )}
            <form className={formStyles.bar} method="get" action={DETAILS_PATH} data-testid="website-breakdown-filter">
              {[...reportQuery.entries()].map(([name, value]) => (
                <input key={`${name}-${value}`} type="hidden" name={name} value={value} />
              ))}
              <label className={formStyles.field}>
                <span>Breakdown</span>
                <select name="dimension" defaultValue={filters.dimension}>
                  {DIMENSIONS.map((dimension) => <option key={dimension} value={dimension}>{WEBSITE_DIMENSIONS[dimension]}</option>)}
                </select>
              </label>
              <div className={formStyles.actions}><button type="submit" className={formStyles.apply}>Apply</button></div>
            </form>
            {filters.dimension === "link" && <p>A visitor-day can appear under several clicked links.</p>}
            {report.comparison.length > WEBSITE_BREAKDOWN_LIMIT && <p>Top {WEBSITE_BREAKDOWN_LIMIT} by visitor-days.</p>}
            {report.comparison.length === 0 ? <MetricEmptyState message="Zero eligible visitor-days in covered time." /> : (
              <ComparisonTable
                dimension={filters.dimension}
                dimensionTitle={dimensionTitle}
                rows={report.comparison.slice(0, WEBSITE_BREAKDOWN_LIMIT)}
                href={(value, engaged) => detailsHref(reportQuery, { ...allDays, value, engaged })}
              />
            )}
          </section>
          <section id="visitor-days" className={styles.section} aria-labelledby="visitor-days-title">
            <h2 id="visitor-days-title">Visitor-days</h2>
            {(filters.value !== null || filters.engaged !== null) && (
              <p className={styles.pagination}>
                {filters.engaged !== null && <span>{filters.engaged ? "Engaged" : "Not engaged"}</span>}
                {selectedValue !== undefined && <span>{dimensionLabel(filters.dimension, selectedValue.value)}</span>}
                <a href={detailsHref(reportQuery, allDays)}>Show all visitor-days</a>
              </p>
            )}
            {report.visitorDays.length === 0 ? <MetricEmptyState message="There are no visitor-days on this page." /> : (
              <>
                <p className={levelStyles.summary}>
                  {formatCount(pageStart + 1)}–{formatCount(pageStart + report.visitorDays.length)} of {formatCount(report.matchingDays)}
                  {hasCoverageGaps ? " visitor-days in covered time." : "."}
                  Attribution comes from the first measured page view of each UTC day.
                </p>
                <VisitorDaysTable days={report.visitorDays} />
              </>
            )}
            {(filters.page > 1 || pageStart + report.visitorDays.length < report.matchingDays) && (
              <nav className={styles.pagination} aria-label="Visitor-day pages">
                {filters.page > 1 && (
                  <a href={detailsHref(reportQuery, report.matchingDays === 0 ? allDays : { ...filters, page: filters.page - 1 })}>Previous</a>
                )}
                {pageStart + report.visitorDays.length < report.matchingDays && filters.page < WEBSITE_VISITS_MAX_PAGE && (
                  <a href={detailsHref(reportQuery, { ...filters, page: filters.page + 1 })}>Next</a>
                )}
                {filters.page === WEBSITE_VISITS_MAX_PAGE && report.matchingDays > WEBSITE_VISITS_PAGE_SIZE * WEBSITE_VISITS_MAX_PAGE && (
                  <span>Narrow the dates in Level 1 metrics to see more visitor-days.</span>
                )}
              </nav>
            )}
          </section>
        </>
      ) : <WebsiteEmptyState status={status} />}
    </>
  );
}
