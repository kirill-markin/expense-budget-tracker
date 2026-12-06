import type { ReactElement } from "react";

import {
  LEVEL1_OVERVIEW_PATH,
  parseLevel1Filters,
  SURFACE_LABELS,
  type Level1SearchParams,
} from "@/server/reports/level1Filters";
import { loadWhoOpenedBuckets } from "@/server/reports/newReturning";
import { MetricCard, NewReturningDataTable } from "@/ui/MetricCard";
import { NewReturningBarChart } from "@/ui/NewReturningBarChart";

import { ActivityDetailsHeader } from "../ActivityDetailsHeader";
import { openedActivityNotes } from "../activityNotes";
import { FilterErrorMessage } from "../FilterErrorMessage";
import styles from "../level1.module.css";

const TITLE = "Who opened the app";
const DETAILS_PATH = `${LEVEL1_OVERVIEW_PATH}/opened`;

export default async function OpenedDetailsPage(
  props: Readonly<{ searchParams: Promise<Level1SearchParams> }>,
): Promise<ReactElement> {
  const search = await props.searchParams;
  const parsed = parseLevel1Filters(search, new Date().toISOString().slice(0, 10));

  if (!parsed.ok) {
    return (
      <>
        <ActivityDetailsHeader title={`${TITLE} details`} filters={null} />
        <FilterErrorMessage error={parsed.error} resetHref={DETAILS_PATH} />
      </>
    );
  }

  const { range, period, surfaces } = parsed.value;
  const headline = loadWhoOpenedBuckets(range, period, surfaces);
  const [buckets, breakdown] = await Promise.all([
    headline,
    Promise.all(surfaces.map(async (surface) => ({
      surface,
      buckets: await (surfaces.length === 1 ? headline : loadWhoOpenedBuckets(range, period, [surface])),
    }))),
  ]);
  const scalePeak = Math.max(0, ...breakdown.flatMap(({ buckets }) =>
    buckets.map((bucket): number => bucket.newCount + bucket.returningCount),
  ));

  return (
    <>
      <ActivityDetailsHeader title={`${TITLE} details`} filters={parsed.value} />
      <MetricCard title="Selected surfaces" testId="metric-who-opened" notes={openedActivityNotes(period, surfaces)}>
        <NewReturningDataTable period={period} buckets={buckets} />
        <NewReturningBarChart title={TITLE} period={period} buckets={buckets} />
      </MetricCard>

      <section className={styles.breakdown} aria-labelledby="opened-breakdown-title" data-testid="opened-surface-breakdown">
        <h2 id="opened-breakdown-title" className={styles.title}>By surface</h2>
        <p className={styles.summary}>
          Live recording counts signed-in use on Web and authenticated requests on API and MCP.
          Historical API and MCP counts use activity dates and creation dates for API keys and OAuth connections,
          so even unused credentials can count as opens.
          The charts share a scale for unique people per {period}.
        </p>
        <p className={styles.summary}>
          A person can count in several surface charts and counts once in the headline chart for the same {period}.
          New and returning are based on their first open on any surface.
        </p>
        <div className={styles.surfaceGrid}>
          {breakdown.map(({ surface, buckets: surfaceBuckets }) => (
            <MetricCard key={surface} title={SURFACE_LABELS[surface]} testId={`opened-surface-${surface}`} notes={[]}>
              <NewReturningBarChart
                title={SURFACE_LABELS[surface]}
                period={period}
                buckets={surfaceBuckets}
                scalePeak={scalePeak}
              />
            </MetricCard>
          ))}
        </div>
      </section>
    </>
  );
}
