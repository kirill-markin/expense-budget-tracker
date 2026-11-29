import { z } from "zod";
import { createPoolProvider } from "./websiteAnalytics/database.js";

const timestamp = z.iso.datetime({ precision: 3 });
const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("status") }),
  z.strictObject({ action: z.literal("open"), coveredFrom: timestamp }),
  z.strictObject({ action: z.literal("close"), coveredFrom: timestamp, coveredUntil: timestamp }),
]);
const commandError = z.object({
  code: z.literal("22023"),
  message: z.enum([
    "invalid_coverage_interval", "coverage_cannot_open_at_requested_time", "coverage_does_not_match_current_interval",
  ]),
});
const getPool = createPoolProvider("product_events_coverage", "ANALYTICS_COVERAGE_DB_SECRET_ARN");

type CoverageInterval = Readonly<{ coveredFrom: Date; coveredUntil: Date | null }>;

export const handler = async (event: unknown): Promise<{ interval: CoverageInterval | null }> => {
  const parsed = command.safeParse(event);
  if (!parsed.success) throw new Error("invalid_website_analytics_coverage_command");
  const request = parsed.data;
  try {
    const database = await getPool();
    const { rows } = await database.query<CoverageInterval>(
      'SELECT covered_from AS "coveredFrom", covered_until AS "coveredUntil" '
      + 'FROM analytics.control_product_event_coverage($1, $2::timestamptz, $3::timestamptz)',
      [request.action, request.action === "status" ? null : request.coveredFrom,
        request.action === "close" ? request.coveredUntil : null],
    );
    return { interval: rows[0] ?? null };
  } catch (error) {
    const rejected = commandError.safeParse(error);
    throw new Error(rejected.success ? rejected.data.message : "website_analytics_coverage_unavailable");
  }
};
