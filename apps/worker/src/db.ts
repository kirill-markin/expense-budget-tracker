/**
 * Postgres connection pool and query helper.
 *
 * Pool is created lazily on first query. In Lambda, the connection string
 * is resolved from Secrets Manager (async), so eager creation is not possible.
 */

import pg from "pg";
import { getDatabaseUrl } from "./config";
import { logError } from "./logger";

let pool: pg.Pool | undefined;

async function getPool(): Promise<pg.Pool> {
  if (!pool) {
    const connectionString = await getDatabaseUrl();
    // ssl:true enables full certificate verification. RDS certs are signed by
    // Amazon's CA (not in Node.js defaults), so NODE_EXTRA_CA_CERTS must point
    // to the RDS CA bundle (set in CDK, bundle downloaded during Lambda bundling).
    const ssl = process.env.DB_SECRET_ARN ? true : false;
    pool = new pg.Pool({ connectionString, ssl });
    // The server can close a pooled connection while it is idle (RDS maintenance,
    // restart, failover). Without this listener the pool emits an unhandled
    // 'error' event and Node terminates the process.
    pool.on("error", (error: Error): void => {
      logError({ action: "database_pool_error", error });
    });
  }
  return pool;
}

export const query = async (text: string, params: ReadonlyArray<unknown>): Promise<pg.QueryResult> =>
  (await getPool()).query(text, params as Array<unknown>);

export const withClient = async <T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> => {
  let connectionError: Error | undefined;
  let operationError: Error | true | undefined;
  const onError = (error: Error): void => {
    connectionError ??= error;
    logError({ action: "database_pool_error", error });
  };
  const dbPool = await getPool();
  const client = await new Promise<pg.PoolClient>((resolve, reject) => {
    dbPool.connect((error, checkedOutClient) => {
      if (error) {
        reject(error);
        return;
      }
      if (!checkedOutClient) {
        reject(new Error("Postgres pool checkout completed without a client"));
        return;
      }
      // pg-pool removes its idle error listener before handing off the client.
      checkedOutClient.on("error", onError);
      resolve(checkedOutClient);
    });
  });
  try {
    if (connectionError) throw connectionError;
    const result = await fn(client);
    if (connectionError) throw connectionError;
    return result;
  } catch (error) {
    operationError = error instanceof Error ? error : true;
    throw error;
  } finally {
    client.removeListener("error", onError);
    client.release(connectionError ?? operationError);
  }
};

// Raw batches and rebuilds share the lock and stamp writes in later statements.
// The window query must see preceding commits, including transactions that made it wait.
export const withFxRatesTransaction = async <T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> =>
  withClient(async (client) => {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    try {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('fx_rates_daily'))");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        logError({ action: "fx_transaction_rollback_failed", error: rollbackError });
      }
      throw error;
    }
  });

export const endPool = async (): Promise<void> => {
  if (pool) {
    await pool.end();
    pool = undefined;
  }
};
