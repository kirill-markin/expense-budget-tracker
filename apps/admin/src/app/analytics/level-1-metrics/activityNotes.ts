import type { ReportPeriod } from "@/server/reports/period";
import type { ActivitySurface } from "@/server/reports/usersList";

const BUCKET_NOTES: Readonly<Record<ReportPeriod, string>> = {
  day: "Each bar is one UTC day.",
  week: "Each bar is one UTC week, Monday to Sunday; edge bars count only the selected days.",
  month: "Each bar is one UTC calendar month; edge bars count only the selected days.",
};

const newReturningNotes = (whatCounts: string, firstDay: string, period: ReportPeriod): ReadonlyArray<string> => [
  whatCounts,
  BUCKET_NOTES[period],
  `New: the person's first ${firstDay} falls inside the bar's selected days; returning: it came earlier.`,
  "A faded bar is still in progress: it contains today UTC.",
  "Admins, excluded emails and the local dev user are not counted.",
  "Days before activity recording launched are backfilled from older data, so that history is approximate.",
];

export const trackedActivityNotes = (period: ReportPeriod): ReadonlyArray<string> =>
  newReturningNotes(
    "Counts people who added at least one transaction. The surface filter does not apply: hand-entered and AI-entered transactions count the same.",
    "tracked day",
    period,
  );

export const openedActivityNotes = (
  period: ReportPeriod,
  surfaces: ReadonlyArray<ActivitySurface>,
): ReadonlyArray<string> =>
  newReturningNotes(
    `Counts people who opened the app on the selected surfaces: ${surfaces.join(", ")}.`,
    "open day on any surface",
    period,
  );
