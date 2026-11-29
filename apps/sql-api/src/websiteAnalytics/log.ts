import type { CollectorOutcome } from "./collector.js";
import type { WriterOutcome } from "./writer.js";

type AnalyticsLogEvent =
  | ({ action: "collector_outcome" } & CollectorOutcome)
  | ({ action: "writer_batch" } & WriterOutcome)
  | { action: "database_pool_error" | "retention_failed" }
  | { action: "retention_succeeded"; purged: number }
  | { action: "daily_key_expiry_succeeded"; advanced: boolean };

export const log = (event: AnalyticsLogEvent): void => {
  process.stdout.write(`${JSON.stringify({ domain: "website_analytics", ...event })}\n`);
};
