import { scaleLinear } from "d3";
import { Fragment, type ReactElement, type ReactNode } from "react";

import { log, reportAdminError } from "@/server/logger";
import { loadMainFunnel, type MainFunnelReport } from "@/server/reports/mainFunnel";
import type { DateRange } from "@/server/reports/period";
import { formatCount } from "@/ui/bucketFormat";
import { MetricCard, MetricEmptyState } from "@/ui/MetricCard";

import styles from "./mainFunnel.module.css";

const STAGES = [
  { key: "opened", title: "First opened Expenses", rule: "The first known open across all surfaces was on the web after sign-in." },
  { key: "messaged", title: "Sent a chat message", rule: "Sent a first accepted message in built-in chat." },
  { key: "saved", title: "Saved a transaction", rule: "Saved a nonzero transaction after the message, through any route." },
  { key: "returned", title: "Returned on a later day", rule: "Opened Expenses or saved again on a UTC day after the first save." },
  { key: "savedAgain", title: "Saved on a later day", rule: "Saved another nonzero transaction at or after the later-day return." },
] as const;

const PERCENT = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });
const UTC_TIMESTAMP = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "long", timeZone: "UTC" });
const Y_TICK_COUNT = 4;

const formatShare = (count: number, total: number): string => total > 0 ? PERCENT.format(count / total) : "N/A";

const FunnelCard = ({ children }: Readonly<{ children: ReactNode }>): ReactElement => (
  <div className={styles.funnel}>
    <MetricCard
      title="New-user funnel"
      testId="main-funnel"
      description="First web opens in the selected UTC dates. Each person has 168 hours from their first open to progress."
      notes={[
        "Each stage requires the previous stages.",
        "The window continues past the selected end date. A later-day save can count as both a return and a repeat save.",
        ...STAGES.map(({ title, rule }): string => `${title}. ${rule}`),
      ]}
    >
      {children}
    </MetricCard>
  </div>
);

export const MainFunnelLoading = (): ReactElement => (
  <FunnelCard><MetricEmptyState message="Loading the funnel…" /></FunnelCard>
);

const FunnelChart = ({ report }: Readonly<{ report: Extract<MainFunnelReport, { status: "ready" }> }>): ReactElement => {
  const { counts, openWindows, coverage, recordingStartedAt } = report;
  const y = scaleLinear().domain([0, Math.max(1, counts.opened)]).nice(Y_TICK_COUNT).range([0, 100]);
  const ticks = y.ticks(Y_TICK_COUNT).filter(Number.isInteger);

  return (
    <>
      {coverage === "partial" && (
        <p className={styles.coverage}>
          Partial coverage. Exact recording began {UTC_TIMESTAMP.format(recordingStartedAt)}.
        </p>
      )}
      <p className={styles.summary}>
        {formatCount(openWindows)} of {formatCount(counts.opened)} windows still open.
        {counts.opened === 0 && " No first web opens during covered time."}
      </p>
      <div className={styles.chart} dir="ltr" role="region" aria-label="People reaching each funnel stage" tabIndex={0}>
        <div className={counts.opened === 0 ? `${styles.plot} ${styles.empty}` : styles.plot}>
          <span className={styles.axisTitle} aria-hidden="true">People</span>
          {ticks.map((tick) => {
            const insetBlockEnd = `${y(tick)}%`;
            return (
              <Fragment key={tick}>
                <span className={styles.tickLabel} style={{ insetBlockEnd }} aria-hidden="true">{formatCount(tick)}</span>
                <span
                  className={tick === 0 ? `${styles.gridLine} ${styles.baseline}` : styles.gridLine}
                  style={{ insetBlockEnd }}
                  aria-hidden="true"
                />
              </Fragment>
            );
          })}
          <ol className={styles.stages} role="list" aria-label="Funnel stages">
            {STAGES.map(({ key, title }, index) => {
              const count = counts[key];
              const previous = STAGES[index - 1];
              return (
                <li className={styles.stage} key={key} data-testid={`main-funnel-stage-${key}`}>
                  <h3 className={styles.stageTitle}>{title}</h3>
                  <div className={styles.column}>
                    <div className={styles.stats}>
                      <strong className={styles.count}>
                        <span className={styles.countUnit}>People </span>
                        {formatCount(count)}
                      </strong>
                      <span>{formatShare(count, counts.opened)} of first</span>
                      <span>{previous ? formatShare(count, counts[previous.key]) : "N/A"} of previous</span>
                    </div>
                    <div className={styles.bar} style={{ blockSize: `${y(count)}%` }} aria-hidden="true" />
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
      </div>
    </>
  );
};

export const MainFunnel = async ({ range, asOf }: Readonly<{ range: DateRange; asOf: Date }>): Promise<ReactElement> => {
  let report: MainFunnelReport;
  try {
    report = await loadMainFunnel(range, asOf);
  } catch (error) {
    log({
      domain: "admin_report",
      action: "main_funnel_failed",
      error: error instanceof Error ? error.message : String(error),
    });
    if (error instanceof Error) reportAdminError({ issue: "admin.report_failed", error });
    return <FunnelCard><p role="alert">The new-user funnel failed to load. Refresh to retry.</p></FunnelCard>;
  }

  switch (report.status) {
    case "awaiting_migration":
      return <FunnelCard><MetricEmptyState message="The new-user funnel is waiting for the activity migration." /></FunnelCard>;
    case "no_coverage":
      return (
        <FunnelCard>
          <MetricEmptyState message={`No covered cohorts in the selected dates. Exact recording began ${UTC_TIMESTAMP.format(report.recordingStartedAt)}.`} />
        </FunnelCard>
      );
    case "ready":
      return <FunnelCard><FunnelChart report={report} /></FunnelCard>;
  }
};
