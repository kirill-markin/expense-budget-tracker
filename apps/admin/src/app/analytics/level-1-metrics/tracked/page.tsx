import type { ReactElement } from "react";

import { LEVEL1_OVERVIEW_PATH, parseLevel1Filters, type Level1SearchParams } from "@/server/reports/level1Filters";
import { loadWhoTrackedBuckets } from "@/server/reports/newReturning";
import { MetricCard, NewReturningDataTable } from "@/ui/MetricCard";
import { NewReturningBarChart } from "@/ui/NewReturningBarChart";

import { ActivityDetailsHeader } from "../ActivityDetailsHeader";
import { trackedActivityNotes } from "../activityNotes";
import { FilterErrorMessage } from "../FilterErrorMessage";

const TITLE = "Who tracked";
const DETAILS_PATH = `${LEVEL1_OVERVIEW_PATH}/tracked`;

export default async function TrackedDetailsPage(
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

  const { range, period } = parsed.value;
  const buckets = await loadWhoTrackedBuckets(range, period);

  return (
    <>
      <ActivityDetailsHeader title={`${TITLE} details`} filters={parsed.value} />
      <MetricCard title="New and returning" testId="metric-who-tracked" notes={trackedActivityNotes(period)}>
        <NewReturningDataTable period={period} buckets={buckets} />
        <NewReturningBarChart title={TITLE} period={period} buckets={buckets} />
      </MetricCard>
    </>
  );
}
