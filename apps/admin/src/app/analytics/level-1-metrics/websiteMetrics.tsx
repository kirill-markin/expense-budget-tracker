import type { ReactElement } from "react";

import type { ReportPeriod } from "@/server/reports/period";
import type { WebsiteBucket, WebsiteReportStatus } from "@/server/reports/websiteAnalytics";
import { formatBucketLabel, formatCount, formatSelectedDays } from "@/ui/bucketFormat";
import { MetricEmptyState } from "@/ui/MetricCard";
import tableStyles from "@/ui/MetricCard.module.css";

import styles from "./websiteMetrics.module.css";

export const WEBSITE_UNITS = "Each bar counts a recognized browser once and a cookieless visitor once per UTC day. Any engaged day makes a recognized browser engaged for that bar.";
export const WEBSITE_ENGAGEMENT = "Engaged means viewing two different pages, actively reading a page, or clicking a curated link on the same UTC day.";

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

const PLOT_HEIGHT = 160;

export const WebsiteEngagementChart = (props: Readonly<{
  buckets: ReadonlyArray<WebsiteBucket>;
  period: ReportPeriod;
}>): ReactElement => {
  const { buckets, period } = props;
  const peak = Math.max(0, ...buckets.map((bucket): number => (bucket.engaged ?? 0) + (bucket.notEngaged ?? 0)));
  const tickStep = Math.max(1, Math.ceil(peak / 4));
  const tickCount = Math.max(1, Math.ceil(peak / tickStep));
  const scale = PLOT_HEIGHT / (tickCount * tickStep);
  const ticks = Array.from({ length: tickCount + 1 }, (_, index): number => (tickCount - index) * tickStep);
  const first = buckets[0];
  const last = buckets.at(-1);

  return (
    <figure className={styles.chart} data-testid="web-engaged-chart">
      <figcaption className={styles.chartCaption}>
        <strong>Web engaged</strong>
        <span><i className={styles.engagedSwatch} />Engaged</span>
        <span><i className={styles.notEngagedSwatch} />Not engaged</span>
      </figcaption>
      <div className={styles.plot}>
        <div className={styles.axis} aria-hidden="true">{ticks.map((tick) => <span key={tick}>{formatCount(tick)}</span>)}</div>
        <svg viewBox={`0 0 ${buckets.length} ${PLOT_HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
          {ticks.map((tick) => (
            <line key={tick} x1="0" x2={buckets.length} y1={PLOT_HEIGHT - tick * scale} y2={PLOT_HEIGHT - tick * scale}
              stroke="var(--grid-line)" vectorEffect="non-scaling-stroke" />
          ))}
          {buckets.map((bucket, index) => {
            if (bucket.engaged === null || bucket.notEngaged === null) return null;
            const engagedHeight = bucket.engaged * scale;
            const notEngagedHeight = bucket.notEngaged * scale;
            const totalHeight = engagedHeight + notEngagedHeight;
            return (
              <g key={bucket.bucketStart} opacity={bucket.coverage === "partial" || bucket.inProgress ? 0.5 : 1}>
                {totalHeight === 0 ? (
                  <rect x={index + 0.12} y={PLOT_HEIGHT - 2} width="0.76" height="2" fill="var(--muted)" />
                ) : (
                  <>
                    <rect x={index + 0.12} y={PLOT_HEIGHT - engagedHeight} width="0.76" height={engagedHeight}
                      fill="var(--chart-new)" />
                    <rect x={index + 0.12} y={PLOT_HEIGHT - totalHeight} width="0.76" height={notEngagedHeight}
                      fill="var(--chart-returning)" />
                  </>
                )}
              </g>
            );
          })}
        </svg>
        {first !== undefined && (
          <div className={styles.dates} aria-hidden="true">
            <span>{formatBucketLabel(period, first.bucketStart)}</span>
            {last !== undefined && last !== first && <span>{formatBucketLabel(period, last.bucketStart)}</span>}
          </div>
        )}
        {peak === 0 && <span className={styles.zero}>0 eligible visitors</span>}
      </div>
    </figure>
  );
};
