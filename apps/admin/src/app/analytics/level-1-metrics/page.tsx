import type { ReactElement } from "react";

import { log, reportAdminError } from "@/server/logger";
import {
  LEVEL1_OVERVIEW_PATH,
  parseLevel1Filters,
  serializeLevel1Filters,
  type Level1SearchParams,
} from "@/server/reports/level1Filters";
import { loadWhoOpenedBuckets, loadWhoTrackedBuckets } from "@/server/reports/newReturning";
import { loadWebsiteBuckets, loadWebsiteReportStatus } from "@/server/reports/websiteAnalytics";
import { FilterBar } from "@/ui/FilterBar";
import { MetricCard, MetricEmptyState, NewReturningDataTable } from "@/ui/MetricCard";
import { NewReturningBarChart } from "@/ui/NewReturningBarChart";

import { openedActivityNotes, trackedActivityNotes } from "./activityNotes";
import { FilterErrorMessage } from "./FilterErrorMessage";
import styles from "./level1.module.css";
import {
  WEBSITE_ENGAGEMENT,
  WEBSITE_UNITS,
  WebsiteBucketsTable,
  WebsiteEmptyState,
  WebsiteEngagementChart,
} from "./websiteMetrics";

export default async function Level1MetricsPage(
  props: Readonly<{ searchParams: Promise<Level1SearchParams> }>,
): Promise<ReactElement> {
  const searchParams = await props.searchParams;
  const today = new Date().toISOString().slice(0, 10);
  const parsed = parseLevel1Filters(searchParams, today);

  if (!parsed.ok) {
    return (
      <>
        <h1 className={styles.title}>Level 1 metrics</h1>
        <FilterErrorMessage error={parsed.error} resetHref={LEVEL1_OVERVIEW_PATH} />
      </>
    );
  }

  const { range, period, surfaces } = parsed.value;
  const websiteReport = loadWebsiteReportStatus().then(async (status) => ({
    status,
    buckets: status === "ready" ? await loadWebsiteBuckets(range, period) : [],
  })).catch((error: unknown) => {
    log({
      domain: "admin_report",
      action: "website_overview_failed",
      error: error instanceof Error ? error.message : String(error),
    });
    if (error instanceof Error) reportAdminError({ issue: "admin.report_failed", error });
    return { status: "failed", buckets: [] } as const;
  });
  const [openedBuckets, trackedBuckets, { status: websiteStatus, buckets: websiteBuckets }] = await Promise.all([
    loadWhoOpenedBuckets(range, period, surfaces),
    loadWhoTrackedBuckets(range, period),
    websiteReport,
  ]);
  const hasWebsiteCoverage = websiteBuckets.some((bucket): boolean => bucket.coverage !== "none");
  const detailsQuery = serializeLevel1Filters(parsed.value);

  return (
    <>
      <h1 className={styles.title}>Level 1 metrics</h1>
      <p className={styles.summary}>
        Funnel stages from last to first. {range.from} – {range.to}, UTC.
      </p>
      <FilterBar range={range} period={period} surfaces={surfaces} today={today} resetHref={LEVEL1_OVERVIEW_PATH} />
      <div className={styles.grid}>
        <MetricCard title="Who paid us" testId="metric-who-paid-us" notes={[]}>
          <MetricEmptyState message="There is no paywall yet, so there is nothing to count." />
        </MetricCard>
        <MetricCard
          title="Who tracked"
          testId="metric-who-tracked"
          notes={trackedActivityNotes(period)}
        >
          <NewReturningBarChart title="Who tracked" period={period} buckets={trackedBuckets} />
          <NewReturningDataTable period={period} buckets={trackedBuckets} />
        </MetricCard>
        <MetricCard
          title="Who opened the app"
          testId="metric-who-opened"
          notes={openedActivityNotes(period, surfaces)}
        >
          <NewReturningBarChart title="Who opened the app" period={period} buckets={openedBuckets} />
          <NewReturningDataTable period={period} buckets={openedBuckets} />
        </MetricCard>
        <MetricCard
          title="Who saw us"
          testId="metric-who-saw-us"
          notes={hasWebsiteCoverage ? [
            WEBSITE_ENGAGEMENT,
            WEBSITE_UNITS,
            "Blank periods have no coverage. Faded marks show partial coverage or a period still in progress.",
          ] : []}
        >
          {hasWebsiteCoverage ? (
            <>
              <WebsiteEngagementChart period={period} buckets={websiteBuckets} />
              <WebsiteBucketsTable period={period} buckets={websiteBuckets} />
            </>
          ) : websiteStatus === "failed" ? (
            <p role="alert">The website report failed to load. Refresh to retry.</p>
          ) : <WebsiteEmptyState status={websiteStatus} />}
          <a href={`${LEVEL1_OVERVIEW_PATH}/website?${detailsQuery}`} data-testid="website-details-link">Details</a>
        </MetricCard>
      </div>
    </>
  );
}
