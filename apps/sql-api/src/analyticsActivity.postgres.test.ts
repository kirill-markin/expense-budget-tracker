import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";

const migrationDatabaseUrl = process.env.MIGRATION_DATABASE_URL ?? "";
const appDatabaseUrl = process.env.APP_DATABASE_URL ?? "";
const databaseUrlsMissing = migrationDatabaseUrl === "" || appDatabaseUrl === "";
const MISSING_DATABASE_URLS_MESSAGE =
  "MIGRATION_DATABASE_URL and APP_DATABASE_URL are required for the Postgres-backed analytics activity test";
const postgresTestSkip: boolean | string = databaseUrlsMissing && process.env.CI !== "true"
  ? MISSING_DATABASE_URLS_MESSAGE
  : false;

const INSERT_LEDGER_ENTRY_SQL = `INSERT INTO public.ledger_entries (event_id, ts, account_id, amount, currency, kind, workspace_id)
  VALUES ($1, now(), 'Cash', -1, 'USD', 'spend', $2)`;
const INSERT_ZERO_LEDGER_ENTRIES_SQL = `INSERT INTO public.ledger_entries (event_id, ts, account_id, amount, currency, kind, workspace_id)
  SELECT $1::text, now(), 'Cash', -1, 'USD', 'spend', $2::text WHERE false`;
const TRACK_DAYS_SQL = "SELECT activity_date::text AS activity_date FROM analytics.user_track_days WHERE user_id = $1";
const INSERT_CHAT_ITEM_SQL = `INSERT INTO public.chat_items (session_id, item_kind, state, payload)
  VALUES ($1, 'message', 'completed', jsonb_build_object('role', $2::text, 'content', '[]'::jsonb))`;

const onlyRow = <T extends pg.QueryResultRow>(result: pg.QueryResult<T>, label: string): T => {
  const [row, ...rest] = result.rows;
  if (row === undefined || rest.length > 0) {
    throw new Error(`${label}: expected exactly 1 row, got ${String(result.rows.length)}`);
  }
  return row;
};

const readDates = async (ownerPool: pg.Pool, sql: string, userId: string): Promise<ReadonlyArray<string>> => {
  const result = await ownerPool.query<{ activity_date: string }>(sql, [userId]);
  return result.rows.map((row) => row.activity_date);
};

const readLiveEventNames = async (ownerPool: pg.Pool, userId: string): Promise<ReadonlyArray<string>> => {
  const { rows } = await ownerPool.query<{ event_name: string; within_coverage: boolean }>(
    `SELECT event_name, occurred_at BETWEEN
       (SELECT recording_started_at FROM analytics.user_activity_coverage) AND clock_timestamp() AS within_coverage
     FROM analytics.user_activity_events
     WHERE user_id = $1
     ORDER BY occurred_at, event_name`,
    [userId],
  );
  assert.ok(rows.every((row) => row.within_coverage));
  return rows.map((row) => row.event_name);
};

const beginAs = async (client: pg.PoolClient, userId: string, workspaceId: string): Promise<void> => {
  await client.query("BEGIN");
  await client.query("SELECT set_config('app.user_id', $1, true), set_config('app.workspace_id', $2, true)", [userId, workspaceId]);
};

test(
  "database writes preserve daily activity and record timestamped user messages and nonzero saves",
  { skip: postgresTestSkip },
  async (): Promise<void> => {
    if (databaseUrlsMissing) {
      throw new Error(`${MISSING_DATABASE_URLS_MESSAGE}; CI=true forbids skipping this test`);
    }

    const suffix = randomUUID().replaceAll("-", "");
    const userId = `analytics-activity-user-${suffix}`;
    const collaboratorId = `analytics-activity-collaborator-${suffix}`;
    const workspaceId = `analytics-activity-ws-${suffix}`;
    const sessionId = `analytics-activity-session-${suffix}`;
    const placeholderIds = [`analytics-placeholder-1-${suffix}`, `analytics-placeholder-2-${suffix}`];
    const expectedActorEvents = ["chat_message_sent", "ledger_transaction_saved", "ledger_transaction_saved"];
    const expectedCollaboratorEvents = ["ledger_transaction_saved", "ledger_transaction_saved"];
    const ownerPool = new pg.Pool({ connectionString: migrationDatabaseUrl });
    const appPool = new pg.Pool({ connectionString: appDatabaseUrl, max: 1 });

    try {
      await ownerPool.query(
        `INSERT INTO public.users (user_id, email, email_verified, cognito_status, cognito_enabled)
         SELECT id, id || '@example.invalid', true, 'CONFIRMED', true FROM unnest($1::text[]) AS actor(id)`,
        [[userId, collaboratorId]],
      );
      await ownerPool.query("INSERT INTO public.workspaces (workspace_id, name) VALUES ($1, 'Analytics')", [workspaceId]);
      await ownerPool.query(
        "INSERT INTO public.workspace_members (workspace_id, user_id) SELECT $1, unnest($2::text[])",
        [workspaceId, [userId, collaboratorId]],
      );

      const appClient = await appPool.connect();
      try {
        // The zero-row insert commits alone: app cannot read analytics tables and the owner sees only committed rows.
        await beginAs(appClient, userId, workspaceId);
        await appClient.query(INSERT_ZERO_LEDGER_ENTRIES_SQL, [`analytics-activity-event-zero-${suffix}`, workspaceId]);
        await appClient.query("COMMIT");
        assert.deepEqual(await readDates(ownerPool, TRACK_DAYS_SQL, userId), []);
        assert.deepEqual(await readLiveEventNames(ownerPool, userId), []);

        await beginAs(appClient, userId, workspaceId);
        const today = onlyRow(
          await appClient.query<{ today: string }>("SELECT (now() AT TIME ZONE 'UTC')::date::text AS today"),
          "UTC today",
        ).today;
        await appClient.query("SELECT analytics.record_user_open_day('web')");
        await appClient.query("SELECT analytics.record_user_open_day('web')");
        await appClient.query(
          "INSERT INTO public.chat_sessions (session_id, user_id, workspace_id, status) VALUES ($1, $2, $3, 'idle')",
          [sessionId, userId, workspaceId],
        );
        await appClient.query(INSERT_CHAT_ITEM_SQL, [sessionId, "assistant"]);
        await appClient.query(INSERT_CHAT_ITEM_SQL, [sessionId, "user"]);
        // The role switch below loses schema USAGE, so the function is resolved while still app.
        const functionOid = onlyRow(
          await appClient.query<{ oid: number }>("SELECT 'analytics.record_user_open_day(text)'::regprocedure::oid AS oid"),
          "record_user_open_day oid",
        ).oid;
        await appClient.query("SET LOCAL ROLE api_sql_executor");
        const privilege = onlyRow(
          await appClient.query<{ allowed: boolean }>("SELECT has_function_privilege($1::oid, 'EXECUTE') AS allowed", [functionOid]),
          "api_sql_executor EXECUTE privilege",
        );
        assert.equal(privilege.allowed, false);
        // AI inserts run as api_sql_executor, which has no USAGE on the analytics schema.
        await appClient.query(INSERT_LEDGER_ENTRY_SQL, [`analytics-activity-event-1-${suffix}`, workspaceId]);
        await appClient.query(INSERT_LEDGER_ENTRY_SQL, [`analytics-activity-event-2-${suffix}`, workspaceId]);
        await appClient.query("COMMIT");
        assert.deepEqual(await readDates(ownerPool, TRACK_DAYS_SQL, userId), [today]);

        await beginAs(appClient, userId, workspaceId);
        await appClient.query(
          `INSERT INTO public.ledger_entries (entry_id, event_id, ts, account_id, amount, currency, kind, workspace_id)
           SELECT id, id, '2000-01-01', 'Cash', 0, 'USD', 'spend', $1 FROM unnest($2::text[]) AS placeholder(id)`,
          [workspaceId, placeholderIds],
        );
        await appClient.query(
          "UPDATE public.ledger_entries SET amount = 0 WHERE entry_id = ANY ($1::text[])",
          [placeholderIds],
        );
        await appClient.query("COMMIT");
        assert.deepEqual(await readLiveEventNames(ownerPool, userId), expectedActorEvents);

        await beginAs(appClient, collaboratorId, workspaceId);
        for (const amount of [-1, -2]) {
          const updated = await appClient.query(
            "UPDATE public.ledger_entries SET amount = $2 WHERE entry_id = ANY ($1::text[])",
            [placeholderIds, amount],
          );
          assert.equal(updated.rowCount, placeholderIds.length);
        }
        await appClient.query("COMMIT");
        assert.deepEqual(await readLiveEventNames(ownerPool, collaboratorId), expectedCollaboratorEvents);
        assert.deepEqual(await readDates(ownerPool, TRACK_DAYS_SQL, collaboratorId), []);

        await beginAs(appClient, userId, workspaceId);
        await appClient.query(INSERT_CHAT_ITEM_SQL, [sessionId, "user"]);
        await appClient.query(INSERT_LEDGER_ENTRY_SQL, [`analytics-activity-event-rollback-${suffix}`, workspaceId]);
        await appClient.query("ROLLBACK");
        assert.deepEqual(await readLiveEventNames(ownerPool, userId), expectedActorEvents);

        await assert.rejects(
          appClient.query("SELECT analytics.record_user_open_day('web')"),
          /analytics\.record_user_open_day: app\.user_id must be set by the caller's user context/u,
        );
      } catch (error) {
        await appClient.query("ROLLBACK");
        throw error;
      } finally {
        appClient.release();
      }

      const liveOpen = await ownerPool.query<{ is_live: boolean }>(
        `SELECT (recorded_at AT TIME ZONE 'UTC')::date = activity_date
           AND recorded_at BETWEEN (SELECT recording_started_at FROM analytics.user_activity_coverage)
             AND clock_timestamp() AS is_live
         FROM analytics.user_open_days WHERE user_id = $1 AND surface = 'web'`,
        [userId],
      );
      assert.deepEqual(liveOpen.rows, [{ is_live: true }]);

      // The snapshot isolates owner maintenance writes from concurrent test activity.
      const ownerClient = await ownerPool.connect();
      try {
        await ownerClient.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        const readActivityCounts = async (): Promise<Readonly<{ track_days: string; events: string }>> =>
          onlyRow(
            await ownerClient.query<{ track_days: string; events: string }>(
              `SELECT (SELECT count(*)::text FROM analytics.user_track_days) AS track_days,
                      (SELECT count(*)::text FROM analytics.user_activity_events) AS events`,
            ),
            "activity counts",
          );
        const before = await readActivityCounts();
        await ownerClient.query(INSERT_LEDGER_ENTRY_SQL, [`analytics-activity-event-owner-${suffix}`, workspaceId]);
        assert.deepEqual(await readActivityCounts(), before);
        await ownerClient.query("COMMIT");
      } catch (error) {
        await ownerClient.query("ROLLBACK");
        throw error;
      } finally {
        ownerClient.release();
      }

      await ownerPool.query("DELETE FROM public.workspace_members WHERE user_id = $1", [collaboratorId]);
      await ownerPool.query("DELETE FROM public.users WHERE user_id = $1", [collaboratorId]);
      assert.deepEqual(await readLiveEventNames(ownerPool, collaboratorId), []);
    } finally {
      await ownerPool.query("DELETE FROM public.chat_sessions WHERE session_id = $1", [sessionId]);
      await ownerPool.query("DELETE FROM public.ledger_entries WHERE workspace_id = $1", [workspaceId]);
      await ownerPool.query("DELETE FROM public.workspace_members WHERE workspace_id = $1", [workspaceId]);
      await ownerPool.query("DELETE FROM public.workspaces WHERE workspace_id = $1", [workspaceId]);
      await ownerPool.query("DELETE FROM public.users WHERE user_id = ANY ($1::text[])", [[userId, collaboratorId]]);
      await appPool.end();
      await ownerPool.end();
    }
  },
);
