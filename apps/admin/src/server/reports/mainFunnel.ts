import { COUNTED_USERS_CTE, getExcludedEmails } from "@/server/countedUsers";
import { queryReport, type RawRow } from "@/server/db";
import type { DateRange } from "@/server/reports/period";

type StageCounts = Readonly<{
  opened: number;
  messaged: number;
  saved: number;
  returned: number;
  savedAgain: number;
}>;

export type MainFunnelReport =
  | Readonly<{ status: "awaiting_migration" }>
  | Readonly<{ status: "no_coverage"; recordingStartedAt: Date }>
  | Readonly<{
    status: "ready";
    coverage: "partial" | "full";
    recordingStartedAt: Date;
    counts: StageCounts;
    openWindows: number;
  }>;

const MAIN_FUNNEL_SQL = `WITH ${COUNTED_USERS_CTE},
report_range AS (
  SELECT
    $2::date::timestamp AT TIME ZONE 'UTC' AS cohort_start,
    ($3::date + 1)::timestamp AT TIME ZONE 'UTC' AS cohort_end,
    $4::timestamptz AS as_of,
    recording_started_at
  FROM analytics.user_activity_coverage
),
entrants AS (
  SELECT entry.user_id, entry.recorded_at AS entered_at,
         entry.recorded_at + interval '168 hours' AS closes_at, bounds.as_of
  FROM report_range AS bounds
  JOIN analytics.user_open_days AS entry
    ON entry.activity_date BETWEEN
      GREATEST($2::date, (bounds.recording_started_at AT TIME ZONE 'UTC')::date) AND $3::date
  JOIN counted_users USING (user_id)
  WHERE entry.surface = 'web'
    AND entry.recorded_at >= GREATEST(bounds.cohort_start, bounds.recording_started_at)
    AND entry.recorded_at < bounds.cohort_end
    AND entry.recorded_at <= bounds.as_of
    -- An older open on any surface, or an unorderable open on the same UTC day,
    -- prevents a later web open from proving entry.
    AND NOT EXISTS (
      SELECT 1
      FROM analytics.user_open_days AS prior
      WHERE prior.user_id = entry.user_id
        AND prior.activity_date <= entry.activity_date
        AND (
          prior.activity_date < entry.activity_date
          OR (prior.surface <> 'web'
              AND (prior.recorded_at IS NULL OR prior.recorded_at <= entry.recorded_at))
        )
    )
),
first_actions AS (
  SELECT entrants.*, message.occurred_at AS messaged_at, save.occurred_at AS saved_at,
         ((save.occurred_at AT TIME ZONE 'UTC')::date + 1)::timestamp AT TIME ZONE 'UTC' AS next_utc_day
  FROM entrants
  LEFT JOIN LATERAL (
    SELECT occurred_at
    FROM analytics.user_activity_events
    WHERE user_id = entrants.user_id AND event_name = 'chat_message_sent'
      AND occurred_at > entrants.entered_at
      AND occurred_at < entrants.closes_at AND occurred_at <= entrants.as_of
    ORDER BY occurred_at
    LIMIT 1
  ) AS message ON true
  LEFT JOIN LATERAL (
    SELECT occurred_at
    FROM analytics.user_activity_events
    WHERE user_id = entrants.user_id AND event_name = 'ledger_transaction_saved'
      AND occurred_at > message.occurred_at
      AND occurred_at < entrants.closes_at AND occurred_at <= entrants.as_of
    ORDER BY occurred_at
    LIMIT 1
  ) AS save ON true
),
later_actions AS (
  SELECT first_actions.*,
    EXISTS (
      SELECT 1
      FROM analytics.user_open_days AS activity
      WHERE activity.user_id = first_actions.user_id
        AND activity.activity_date >= (next_utc_day AT TIME ZONE 'UTC')::date
        AND activity.recorded_at >= next_utc_day
        AND activity.recorded_at < closes_at AND activity.recorded_at <= as_of
    ) AS opened_later,
    EXISTS (
      SELECT 1
      FROM analytics.user_activity_events
      WHERE user_id = first_actions.user_id AND event_name = 'ledger_transaction_saved'
        AND occurred_at >= next_utc_day
        AND occurred_at < closes_at AND occurred_at <= as_of
    ) AS saved_later
  FROM first_actions
),
counts AS (
  SELECT count(*)::int AS opened,
         count(messaged_at)::int AS messaged,
         count(saved_at)::int AS saved,
         count(*) FILTER (WHERE opened_later OR saved_later)::int AS returned,
         count(*) FILTER (WHERE saved_later)::int AS saved_again,
         count(*) FILTER (WHERE closes_at > as_of)::int AS open_windows
  FROM later_actions
)
SELECT recording_started_at,
       CASE
         WHEN recording_started_at >= cohort_end OR recording_started_at > as_of THEN 'none'
         WHEN recording_started_at > cohort_start THEN 'partial'
         ELSE 'full'
       END AS coverage,
       counts.*
FROM report_range
CROSS JOIN counts`;

const requireCount = (row: RawRow, column: string): number => {
  const value = row[column];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`main_funnel expected a nonnegative integer for ${column}, got ${JSON.stringify(value)}`);
  }
  return value;
};

const parseReport = (row: RawRow): MainFunnelReport => {
  const { coverage, recording_started_at: recordingStartedAt } = row;
  if (!(recordingStartedAt instanceof Date) || !Number.isFinite(recordingStartedAt.getTime())) {
    throw new Error("main_funnel expected a valid recording_started_at in analytics.user_activity_coverage");
  }
  if (coverage === "none") return { status: "no_coverage", recordingStartedAt };
  if (coverage !== "partial" && coverage !== "full") {
    throw new Error(`main_funnel received an invalid coverage status: ${JSON.stringify(coverage)}`);
  }
  return {
    status: "ready",
    coverage,
    recordingStartedAt,
    counts: {
      opened: requireCount(row, "opened"),
      messaged: requireCount(row, "messaged"),
      saved: requireCount(row, "saved"),
      returned: requireCount(row, "returned"),
      savedAgain: requireCount(row, "saved_again"),
    },
    openWindows: requireCount(row, "open_windows"),
  };
};

export const loadMainFunnel = async (range: DateRange, asOf: Date): Promise<MainFunnelReport> => {
  const [ready] = await queryReport(
    "main_funnel_readiness",
    "SELECT to_regclass('analytics.user_activity_coverage') IS NOT NULL AS ready",
    [],
    (row): boolean => {
      if (typeof row.ready !== "boolean") throw new Error("main_funnel readiness query expected a boolean");
      return row.ready;
    },
  );
  if (ready === undefined) throw new Error("main_funnel readiness query did not return a row");
  if (!ready) return { status: "awaiting_migration" };

  const [report] = await queryReport(
    "main_funnel",
    MAIN_FUNNEL_SQL,
    [getExcludedEmails(), range.from, range.to, asOf.toISOString()],
    parseReport,
  );
  if (report === undefined) throw new Error("main_funnel needs the recording start in analytics.user_activity_coverage");
  return report;
};
