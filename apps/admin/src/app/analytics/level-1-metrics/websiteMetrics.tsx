import type { ReactElement } from "react";

import type { ReportPeriod } from "@/server/reports/period";
import type { WebsiteBucket, WebsiteReportStatus } from "@/server/reports/websiteAnalytics";
import { formatBucketLabel, formatCount, formatSelectedDays } from "@/ui/bucketFormat";
import { MetricEmptyState } from "@/ui/MetricCard";
import tableStyles from "@/ui/MetricCard.module.css";

import { WebsiteBarPlot, type ChartBucket } from "./websiteBarPlot";
import styles from "./websiteMetrics.module.css";

export const WEBSITE_UNITS = "Each bar counts a recognized browser once and a cookieless visitor once per UTC day. Any engaged day makes a recognized browser engaged for that bar.";
export const WEBSITE_ENGAGEMENT = "Engaged means viewing two different pages, actively reading a page, or clicking a curated link on the same UTC day.";
export const WEBSITE_COVERAGE = "Blank periods have no coverage. A mark at zero shows zero visitors in that cohort during covered time. Faded marks show partial coverage or a period still in progress.";

export const WebsiteEmptyState = (props: Readonly<{ status: WebsiteReportStatus }>): ReactElement => {
  switch (props.status) {
    case "disabled":
      return <MetricEmptyState message="Website measurement is disabled." />;
    case "awaiting_migration":
      return <MetricEmptyState message="Website measurement is waiting for the analytics migration." />;
    case "ready":
      return <MetricEmptyState message="No website measurement coverage in the selected dates." />;
  }
};

const coverageLabel = (bucket: WebsiteBucket): string => {
  if (bucket.coverage === "none") return "No coverage";
  const coverage = bucket.coverage === "partial" ? "Partial" : "Covered";
  return bucket.inProgress ? `${coverage}, in progress` : coverage;
};

export const WebsiteBucketsTable = (props: Readonly<{
  buckets: ReadonlyArray<WebsiteBucket>;
  period: ReportPeriod;
}>): ReactElement => (
  <details className={tableStyles.details}>
    <summary>Counts by {props.period}</summary>
    <div className={tableStyles.tableWrapper}>
      <table className={tableStyles.table} data-testid="website-buckets">
        <thead>
          <tr>
            <th scope="col">Bucket</th>
            <th scope="col">Selected days (UTC)</th>
            <th scope="col">Coverage</th>
            <th scope="col" className={tableStyles.number}>Engaged</th>
            <th scope="col" className={tableStyles.number}>Not engaged</th>
          </tr>
        </thead>
        <tbody>
          {props.buckets.map((bucket) => (
            <tr key={bucket.bucketStart}>
              <th scope="row">{formatBucketLabel(props.period, bucket.bucketStart)}</th>
              <td>{formatSelectedDays(bucket)}</td>
              <td>{coverageLabel(bucket)}</td>
              <td className={tableStyles.number}>{bucket.engaged === null ? "—" : formatCount(bucket.engaged)}</td>
              <td className={tableStyles.number}>{bucket.notEngaged === null ? "—" : formatCount(bucket.notEngaged)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  </details>
);

type ChartProps = Readonly<{
  buckets: ReadonlyArray<WebsiteBucket>;
  period: ReportPeriod;
}>;

const COHORTS = {
  engaged: { label: "Engaged", testId: "web-engaged-chart", colorClass: styles.engaged },
  notEngaged: { label: "Not engaged", testId: "web-not-engaged-chart", colorClass: styles.notEngaged },
} as const;

const WebsiteCohortChart = (props: ChartProps & Readonly<{ cohort: keyof typeof COHORTS }>): ReactElement => {
  const { buckets, period, cohort } = props;
  const { label, testId, colorClass } = COHORTS[cohort];
  const plotKey = `${period}:${buckets[0]?.selectedFrom}:${buckets.at(-1)?.selectedTo}`;
  const chartBuckets = buckets.map((bucket): ChartBucket => ({
    start: bucket.bucketStart,
    label: formatBucketLabel(period, bucket.bucketStart),
    selectedDays: formatSelectedDays(bucket),
    count: bucket[cohort],
    coverage: coverageLabel(bucket),
    faded: bucket.coverage === "partial" || bucket.inProgress,
  }));

  return (
    <figure className={`${styles.chart} ${colorClass}`} data-testid={testId}>
      <figcaption className={styles.chartCaption}>
        <span className={styles.swatch} aria-hidden="true" />
        {label}
      </figcaption>
      <WebsiteBarPlot key={plotKey} buckets={chartBuckets} period={period} label={label} />
    </figure>
  );
};

export const WebsiteEngagementChart = (props: ChartProps): ReactElement =>
  <WebsiteCohortChart {...props} cohort="engaged" />;

export const WebsiteNotEngagedChart = (props: ChartProps): ReactElement =>
  <WebsiteCohortChart {...props} cohort="notEngaged" />;
