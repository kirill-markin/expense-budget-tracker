import pg from "pg";
import { z } from "zod";
import { log } from "./log.js";
import { loadSecretString, requireSetting } from "./secrets.js";

const databaseCredentials = z.object({ username: z.string(), password: z.string().min(1) });
type AnalyticsRole = "product_events_writer" | "product_events_retention" | "product_events_coverage";

export const createPoolProvider = (expectedRole: AnalyticsRole, secretSetting: string): (() => Promise<pg.Pool>) => {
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
