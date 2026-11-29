import { log } from "./websiteAnalytics/log.js";
import { createPoolProvider } from "./websiteAnalytics/database.js";
import { createWriter, purgeExpiredFacts } from "./websiteAnalytics/writer.js";

const getWriterPool = createPoolProvider("product_events_writer", "ANALYTICS_WRITER_DB_SECRET_ARN");
const getRetentionPool = createPoolProvider("product_events_retention", "ANALYTICS_RETENTION_DB_SECRET_ARN");

export const handler = createWriter({
  getDatabase: getWriterPool,
  now: Date.now,
  recordOutcome: (outcome) => log({ action: "writer_batch", ...outcome }),
});

export const retentionHandler = async (): Promise<{ purged: number }> => {
  try {
    const purged = await purgeExpiredFacts(await getRetentionPool());
    log({ action: "retention_succeeded", purged });
    return { purged };
  } catch {
    log({ action: "retention_failed" });
    throw new Error("website_analytics_retention_unavailable");
  }
};
