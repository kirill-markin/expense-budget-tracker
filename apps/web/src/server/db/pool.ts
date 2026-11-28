import pg from "pg";
import { parseDatabasePoolLimit } from "@expense-budget-tracker/agent-shared";
import { getDatabaseConnectionSettings } from "@/server/db/connectionSettings";
import { log } from "@/server/logger";

const createPool = (max: number | undefined): pg.Pool => {
  const dbPool = new pg.Pool({ ...getDatabaseConnectionSettings(process.env), max });

  // The server can close idle connections during maintenance or failover.
  dbPool.on("error", (error: Error): void => {
    log({ domain: "db", action: "pool_error", error: error.message });
  });
  return dbPool;
};

// Next's standalone server loads this module in multiple entry points.
const processPools = globalThis as typeof globalThis & { expenseTrackerWebPool?: pg.Pool };
const poolLimit = parseDatabasePoolLimit(process.env.DB_POOL_MAX_CONNECTIONS);
const pool = poolLimit === undefined
  ? createPool(poolLimit)
  : (processPools.expenseTrackerWebPool ??= createPool(poolLimit));

/** Execute a query without RLS context (global tables only). */
export const query = (text: string, params: ReadonlyArray<unknown>): Promise<pg.QueryResult> =>
  pool.query(text, params as Array<unknown>);

export const getPool = (): pg.Pool => pool;
