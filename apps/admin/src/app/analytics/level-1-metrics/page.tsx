import { Suspense, type ReactElement } from "react";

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
import { MetricCard, MetricEmptyState } from "@/ui/MetricCard";
import { NewReturningBarChart } from "@/ui/NewReturningBarChart";

import { openedActivityNotes, trackedActivityNotes } from "./activityNotes";
import { FilterErrorMessage } from "./FilterErrorMessage";
import styles from "./level1.module.css";
import { MainFunnel, MainFunnelLoading } from "./MainFunnel";
import {
  WEBSITE_COVERAGE,
  WEBSITE_ENGAGEMENT,
  WEBSITE_UNITS,
  WebsiteEmptyState,
  WebsiteEngagementChart,
} from "./websiteMetrics";

export default async function Level1MetricsPage(
  props: Readonly<{ searchParams: Promise<Level1SearchParams> }>,
): Promise<ReactElement> {
  const searchParams = await props.searchParams;
  const asOf = new Date();
  const today = asOf.toISOString().slice(0, 10);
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
        {range.from} – {range.to}, UTC.
      </p>
      <FilterBar range={range} period={period} surfaces={surfaces} today={today} resetHref={LEVEL1_OVERVIEW_PATH} />
      <Suspense fallback={<MainFunnelLoading />}>
        <MainFunnel range={range} asOf={asOf} />
      </Suspense>
      <div className={styles.grid}>
        <MetricCard title="Who paid us" testId="metric-who-paid-us">
          <MetricEmptyState message="There is no paywall yet, so there is nothing to count." />
        </MetricCard>
        <MetricCard
          title="Who tracked"
          testId="metric-who-tracked"
          description="People who added at least one transaction."
          notes={trackedActivityNotes(period)}
          detailsLink={{ href: `${LEVEL1_OVERVIEW_PATH}/tracked?${detailsQuery}`, testId: "tracked-details-link" }}
        >
          <NewReturningBarChart title="Who tracked" period={period} buckets={trackedBuckets} />
        </MetricCard>
        <MetricCard
          title="Who opened the app"
          testId="metric-who-opened"
          description="Unique people who opened the app across the selected surfaces."
          notes={openedActivityNotes(period, surfaces)}
          detailsLink={{ href: `${LEVEL1_OVERVIEW_PATH}/opened?${detailsQuery}`, testId: "opened-details-link" }}
        >
          <NewReturningBarChart title="Who opened the app" period={period} buckets={openedBuckets} />
        </MetricCard>
        <MetricCard
          title="Who saw us"
          testId="metric-who-saw-us"
          description={hasWebsiteCoverage ? "Visitors who explored the site, actively read a page, or clicked a curated link." : undefined}
          notes={[WEBSITE_ENGAGEMENT, WEBSITE_UNITS, WEBSITE_COVERAGE]}
          detailsLink={{ href: `${LEVEL1_OVERVIEW_PATH}/website?${detailsQuery}`, testId: "website-details-link" }}
        >
          {hasWebsiteCoverage ? (
            <WebsiteEngagementChart period={period} buckets={websiteBuckets} />
          ) : websiteStatus === "failed" ? (
            <p role="alert">The website report failed to load. Refresh to retry.</p>
          ) : <WebsiteEmptyState status={websiteStatus} />}
        </MetricCard>
      </div>
    </>
  );
}
