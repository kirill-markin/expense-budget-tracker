import pg from "pg";
import { z } from "zod";
import { log } from "./websiteAnalytics/log.js";
import { loadSecretString, requireSetting } from "./websiteAnalytics/secrets.js";
import { createWriter, purgeExpiredFacts } from "./websiteAnalytics/writer.js";

const databaseCredentials = z.object({ username: z.string(), password: z.string().min(1) });
type AnalyticsRole = "product_events_writer" | "product_events_retention";

const createPoolProvider = (expectedRole: AnalyticsRole, secretSetting: string): (() => Promise<pg.Pool>) => {
  let pool: Promise<pg.Pool> | undefined;

  const initializePool = async (): Promise<pg.Pool> => {
    const host = requireSetting(process.env, "ANALYTICS_DB_HOST");
    const database = requireSetting(process.env, "ANALYTICS_DB_NAME");
    const secret = await loadSecretString(requireSetting(process.env, secretSetting));
    const { username, password } = databaseCredentials.parse(JSON.parse(secret));
    if (username !== expectedRole) throw new Error(`Website analytics database login must use ${expectedRole}`);

    const db = new pg.Pool({
      host, database, user: username, password, port: 5432,
      ssl: { rejectUnauthorized: true },
      max: 1,
      connectionTimeoutMillis: 2_000,
      statement_timeout: 3_000,
      query_timeout: 4_000,
      allowExitOnIdle: true,
    });
    db.on("error", () => log({ action: "database_pool_error" }));
    return db;
  };

  return (): Promise<pg.Pool> => {
    pool ??= initializePool().catch((error: unknown) => {
      pool = undefined;
      throw error;
    });
    return pool;
  };
};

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
