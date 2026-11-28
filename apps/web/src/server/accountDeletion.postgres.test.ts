import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";

const databaseUrl = process.env.MIGRATION_DATABASE_URL;
const skip = databaseUrl === undefined && process.env.CI !== "true"
  ? "MIGRATION_DATABASE_URL is required"
  : false;

const insertTranscriptionSpans = (
  client: pg.Client,
  workspaceId: string,
  userIds: ReadonlyArray<string>,
): Promise<pg.QueryResult> => client.query(
  `INSERT INTO public.llm_telemetry_spans
     (trace_id, span_id, name, operation_name, status_code, start_time, end_time,
      user_id, workspace_id, attributes, resource_attributes)
   SELECT $3, substr(replace(gen_random_uuid()::text, '-', ''), 1, 16),
          'transcribe fixture', 'transcribe', 'ok', now(), now(), user_id, $1, '{}', '{}'
     FROM unnest($2::text[]) AS subject(user_id)
   ON CONFLICT DO NOTHING`,
  [workspaceId, userIds, randomUUID().replaceAll("-", "")],
);

const assertDeletionBlocked = async (client: pg.Client, userId: string): Promise<void> => {
  await client.query("SAVEPOINT former_member");
  await client.query("SET LOCAL ROLE app");
  await client.query("SELECT set_config('app.user_id', $1, true), set_config('app.workspace_id', '', true)", [userId]);
  await assert.rejects(client.query("SELECT auth.request_current_account_deletion()"), { code: "P0093" });
  await client.query("ROLLBACK TO SAVEPOINT former_member");
  await client.query("RELEASE SAVEPOINT former_member");
};

const readBackendPid = async (client: pg.Client): Promise<number> => {
  const { rows: [row] } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  assert.ok(row);
  return row.pid;
};

const waitForBlockedQueries = async (
  observer: pg.Client,
  waiters: ReadonlyArray<number>,
  blocker: number,
): Promise<void> => {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { rows: [row] } = await observer.query<{ blocked: boolean }>(
      "SELECT bool_and($2 = ANY(pg_blocking_pids(pid))) AS blocked FROM unnest($1::int[]) AS waiter(pid)",
      [waiters, blocker],
    );
    if (row?.blocked) return;
    await delay(10);
  }
  assert.fail(`Expected database sessions ${waiters.join(", ")} to wait for session ${blocker}`);
};

const beginShareTransaction = async (client: pg.Client, userId: string, workspaceId: string): Promise<void> => {
  await client.query("BEGIN");
  await client.query("SET LOCAL ROLE app");
  await client.query("SELECT set_config('app.user_id', $1, true), set_config('app.workspace_id', $2, true)", [userId, workspaceId]);
};

test("terminal workspace resolution completes while OAuth consent waits for the same identity", { skip }, async (): Promise<void> => {
  assert.ok(databaseUrl, "MIGRATION_DATABASE_URL is required");
  const observer = new pg.Client({ connectionString: databaseUrl });
  const terminal = new pg.Client({ connectionString: databaseUrl, statement_timeout: 10000 });
  const oauth = new pg.Client({ connectionString: databaseUrl, statement_timeout: 10000 });
  await Promise.all([observer.connect(), terminal.connect(), oauth.connect()]);
  const userId = randomUUID();
  const email = `${userId}@example.invalid`;
  const syncIdentity = "SELECT auth.sync_authenticated_user($1, $2)";
  let workspaceId: string | undefined;
  try {
    for (const client of [terminal, oauth]) {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE auth_service");
    }
    const [terminalPid, oauthPid] = await Promise.all([readBackendPid(terminal), readBackendPid(oauth)]);
    await terminal.query(syncIdentity, [userId, email]);

    const resolveTerminalWorkspace = async (): Promise<void> => {
      await waitForBlockedQueries(observer, [oauthPid], terminalPid);
      const { rows: [row] } = await terminal.query<{ workspace_id: string }>(
        "SELECT auth.resolve_login_workspace_id($1, 'My Workspace', 'UTC') AS workspace_id",
        [userId],
      );
      assert.ok(row?.workspace_id);
      workspaceId = row.workspace_id;
      await terminal.query("COMMIT");
    };

    await Promise.all([oauth.query(syncIdentity, [userId, email]), resolveTerminalWorkspace()]);
    await oauth.query("COMMIT");
    assert.deepEqual((await observer.query("SELECT workspace_id FROM public.workspace_members WHERE user_id = $1", [userId])).rows,
      [{ workspace_id: workspaceId }]);
  } finally {
    await Promise.all([terminal.end(), oauth.end()]);
    try {
      await observer.query("DELETE FROM public.workspace_members WHERE user_id = $1", [userId]);
      if (workspaceId !== undefined) {
        await observer.query("DELETE FROM public.workspace_settings WHERE workspace_id = $1", [workspaceId]);
        await observer.query("DELETE FROM public.workspaces WHERE workspace_id = $1", [workspaceId]);
      }
      await observer.query("DELETE FROM public.users WHERE user_id = $1", [userId]);
    } finally {
      await observer.end();
    }
  }
});

test("account deletion preserves shared records, fences old identities and leases external cleanup", { skip }, async (): Promise<void> => {
  assert.ok(databaseUrl, "MIGRATION_DATABASE_URL is required");
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const departing = randomUUID();
  const remaining = randomUUID();
  const solo = randomUUID();
  const shared = randomUUID();
  const privateChat = randomUUID();
  const remainingChat = randomUUID();
  const formerMemberChat = randomUUID();
  const shareId = randomUUID();
  const publicToken = randomUUID().replaceAll("-", "");
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO public.users (user_id, email, email_verified, cognito_status, cognito_enabled)
       VALUES ($1, $1 || '@example.invalid', true, 'CONFIRMED', true),
              ($2, $2 || '@example.invalid', true, 'CONFIRMED', true)`,
      [departing, remaining],
    );
    await client.query("INSERT INTO public.workspaces (workspace_id, name) VALUES ($1, 'Solo'), ($2, 'Shared')", [solo, shared]);
    await client.query("INSERT INTO public.workspace_members VALUES ($1, $3), ($2, $3), ($2, $4)", [solo, shared, departing, remaining]);
    await client.query(
      `INSERT INTO public.ledger_entries (event_id, ts, account_id, amount, currency, kind, workspace_id)
       VALUES ('solo', now(), 'Cash', -1, 'USD', 'spend', $1), ('shared', now(), 'Cash', -2, 'USD', 'spend', $2)`,
      [solo, shared],
    );
    await client.query(
      `INSERT INTO public.chat_sessions (session_id, user_id, workspace_id, status)
       VALUES ($1, $4, $6, 'idle'), ($2, $5, $6, 'idle'), ($3, $5, $7, 'idle')`,
      [privateChat, remainingChat, formerMemberChat, departing, remaining, shared, solo],
    );
    await client.query("INSERT INTO public.user_settings (user_id, locale) VALUES ($1, 'en')", [departing]);
    await client.query(
      "INSERT INTO community.monthly_category_shares (share_id, workspace_id, created_by_user_id) VALUES ($1, $2, $3)",
      [shareId, shared, departing],
    );
    await client.query("SET LOCAL ROLE app");
    await client.query("SELECT set_config('app.user_id', $1, true), set_config('app.workspace_id', $2, true)", [remaining, shared]);
    assert.equal((await client.query(
      `UPDATE community.monthly_category_shares
          SET enabled = true, display_label = 'Shared spending', month_from = DATE '2026-01-01'
        WHERE share_id = $1`,
      [shareId],
    )).rowCount, 1);
    await client.query(
      `INSERT INTO community.monthly_category_share_items (share_id, direction, category, access_level)
       VALUES ($1, 'spend', 'Groceries', 'monthly_values')`,
      [shareId],
    );
    await client.query("INSERT INTO community.monthly_category_share_keys (share_id, public_token) VALUES ($1, $2)", [shareId, publicToken]);
    await client.query("RESET ROLE");
    await client.query("SET LOCAL app.user_id = ''");
    await client.query("SET LOCAL app.workspace_id = ''");

    await assertDeletionBlocked(client, departing);
    await client.query("DELETE FROM public.chat_sessions WHERE session_id = $1", [formerMemberChat]);
    assert.equal((await insertTranscriptionSpans(client, solo, [remaining])).rowCount, 1);
    await assertDeletionBlocked(client, departing);
    const { rows: [initialAccount] } = await client.query("SELECT user_id FROM public.users WHERE user_id = $1", [departing]);
    assert.equal(initialAccount?.user_id, departing);
    const formerSpan = await client.query(
      "DELETE FROM public.llm_telemetry_spans WHERE workspace_id = $1 AND user_id = $2 AND session_id IS NULL",
      [solo, remaining],
    );
    assert.equal(formerSpan.rowCount, 1);
    assert.equal((await insertTranscriptionSpans(client, shared, [departing])).rowCount, 1);

    await client.query("SET LOCAL ROLE app");
    await client.query("SELECT set_config('app.user_id', $1, true), set_config('app.workspace_id', '', true)", [departing]);
    for (let request = 0; request < 2; request += 1) {
      const result = await client.query("SELECT auth.request_current_account_deletion() AS status");
      assert.deepEqual(result.rows, [{ status: "accepted" }]);
    }
    assert.deepEqual((await client.query("SELECT public.is_account_deleted($1) AS deleted", [departing])).rows, [{ deleted: true }]);
    assert.deepEqual((await client.query("SELECT public.is_account_deleted($1) AS deleted", [remaining])).rows, [{ deleted: false }]);

    await client.query("SAVEPOINT stale_insert");
    await assert.rejects(
      client.query(
        `INSERT INTO public.users (user_id, email, email_verified, cognito_status, cognito_enabled)
         VALUES ($1, $1 || '@example.invalid', true, 'CONFIRMED', true)`,
        [departing],
      ),
      { code: "55000" },
    );
    await client.query("ROLLBACK TO SAVEPOINT stale_insert");

    await client.query("SET LOCAL app.user_id = ''");
    await client.query("SET LOCAL app.workspace_id = ''");
    const lateBatch = await insertTranscriptionSpans(client, shared, [departing, remaining]);
    assert.equal(lateBatch.rowCount, 1);

    const identityTask = await client.query("SELECT * FROM auth.claim_account_deletion()");
    assert.deepEqual(identityTask.rows, [{
      lease_id: identityTask.rows[0]?.lease_id,
      cognito_subject: departing,
      session_id: null,
    }]);
    assert.equal(typeof identityTask.rows[0]?.lease_id, "string");
    assert.equal((await client.query("SELECT * FROM auth.claim_account_deletion()")).rowCount, 0);

    await client.query("RESET ROLE");
    await client.query("UPDATE auth.account_deletions SET next_attempt_at = now() WHERE cognito_subject = $1", [departing]);
    await client.query("SET LOCAL ROLE app");
    const retry = await client.query("SELECT * FROM auth.claim_account_deletion()");
    assert.equal(retry.rows[0]?.cognito_subject, departing);
    assert.notEqual(retry.rows[0]?.lease_id, identityTask.rows[0]?.lease_id);
    await client.query("SELECT auth.complete_account_deletion_task($1)", [identityTask.rows[0]?.lease_id]);
    await client.query("RESET ROLE");
    assert.equal((await client.query("SELECT lease_id FROM auth.account_deletions WHERE cognito_subject = $1", [departing])).rows[0]?.lease_id, retry.rows[0]?.lease_id);
    await client.query("SET LOCAL ROLE app");
    await client.query("SELECT auth.complete_account_deletion_task($1)", [retry.rows[0]?.lease_id]);
    assert.equal((await client.query("SELECT * FROM auth.claim_account_deletion()")).rowCount, 0);

    await client.query("RESET ROLE");
    await client.query("UPDATE auth.account_deletions SET next_attempt_at = now() WHERE session_ids = ARRAY[$1::text]", [privateChat]);
    await client.query("SET LOCAL ROLE app");
    const fileTask = await client.query("SELECT * FROM auth.claim_account_deletion()");
    assert.equal(fileTask.rows[0]?.session_id, privateChat);
    assert.equal(fileTask.rows[0]?.cognito_subject, null);
    await client.query("SELECT auth.complete_account_deletion_task($1)", [fileTask.rows[0]?.lease_id]);

    await client.query("RESET ROLE");
    const status = await client.query(
      "SELECT cognito_subject, session_ids, completed_at IS NOT NULL AS complete FROM auth.account_deletions WHERE subject_hash = sha256(convert_to($1, 'UTF8'))",
      [departing],
    );
    assert.deepEqual(status.rows, [{ cognito_subject: null, session_ids: [], complete: true }]);
    assert.deepEqual((await client.query("SELECT user_id FROM public.users WHERE user_id = ANY($1)", [[departing, remaining]])).rows, [{ user_id: remaining }]);
    assert.deepEqual((await client.query("SELECT workspace_id FROM public.ledger_entries WHERE workspace_id = ANY($1)", [[solo, shared]])).rows, [{ workspace_id: shared }]);
    assert.deepEqual((await client.query("SELECT workspace_id, user_id FROM public.workspace_members WHERE workspace_id = ANY($1)", [[solo, shared]])).rows, [{ workspace_id: shared, user_id: remaining }]);
    assert.deepEqual((await client.query("SELECT session_id FROM public.chat_sessions WHERE session_id = ANY($1)", [[privateChat, remainingChat]])).rows, [{ session_id: remainingChat }]);
    assert.deepEqual((await client.query("SELECT user_id FROM public.llm_telemetry_spans WHERE workspace_id = $1", [shared])).rows, [{ user_id: remaining }]);
    assert.equal((await client.query("SELECT 1 FROM public.user_settings WHERE user_id = $1", [departing])).rowCount, 0);

    await client.query("SET LOCAL ROLE app");
    await client.query("SELECT set_config('app.user_id', $1, true), set_config('app.workspace_id', $2, true)", [remaining, shared]);
    assert.deepEqual((await client.query(
      `SELECT s.share_id, s.enabled, s.display_label, s.month_from::text, s.created_by_user_id,
              i.direction, i.category, i.access_level, k.public_token
         FROM community.monthly_category_shares AS s
         JOIN community.monthly_category_share_items AS i USING (share_id)
         JOIN community.monthly_category_share_keys AS k USING (share_id)
        WHERE s.workspace_id = $1 AND k.revoked_at IS NULL`,
      [shared],
    )).rows, [{
      share_id: shareId, enabled: true, display_label: "Shared spending", month_from: "2026-01-01",
      created_by_user_id: null, direction: "spend", category: "Groceries", access_level: "monthly_values",
      public_token: publicToken,
    }]);
  } finally {
    await client.query("ROLLBACK");
    await client.end();
  }
});

test("queued public share writes follow the outcome of the acting member's purge", { skip }, async (): Promise<void> => {
  assert.ok(databaseUrl, "MIGRATION_DATABASE_URL is required");
  const observer = new pg.Client({ connectionString: databaseUrl });
  const purge = new pg.Client({ connectionString: databaseUrl, statement_timeout: 10000 });
  const shareWriter = new pg.Client({ connectionString: databaseUrl, statement_timeout: 10000 });
  const itemWriter = new pg.Client({ connectionString: databaseUrl, statement_timeout: 10000 });
  const keyWriter = new pg.Client({ connectionString: databaseUrl, statement_timeout: 10000 });
  const writers = [shareWriter, itemWriter, keyWriter];
  await Promise.all([observer, purge, ...writers].map((client) => client.connect()));
  const departing = randomUUID();
  const remaining = randomUUID();
  const workspaceId = randomUUID();
  const shareId = randomUUID();
  const publicToken = randomUUID().replaceAll("-", "");
  const updateShare = `UPDATE community.monthly_category_shares
    SET enabled = true, indexing_enabled = true, display_label = $2 WHERE share_id = $1`;
  const requestPurge = async (): Promise<void> => {
    await beginShareTransaction(purge, departing, workspaceId);
    assert.deepEqual((await purge.query("SELECT auth.request_current_account_deletion() AS status")).rows, [{ status: "accepted" }]);
  };
  try {
    await observer.query(
      `INSERT INTO public.users (user_id, email, email_verified, cognito_status, cognito_enabled)
       SELECT user_id, user_id || '@example.invalid', true, 'CONFIRMED', true FROM unnest($1::text[]) AS subjects(user_id)`,
      [[departing, remaining]],
    );
    await observer.query("INSERT INTO public.workspaces (workspace_id, name) VALUES ($1, 'Shared')", [workspaceId]);
    await observer.query("INSERT INTO public.workspace_members VALUES ($1, $2), ($1, $3)", [workspaceId, departing, remaining]);
    await observer.query(
      `INSERT INTO community.monthly_category_shares (share_id, workspace_id, created_by_user_id, month_from)
       VALUES ($1, $2, $3, DATE '2026-01-01')`,
      [shareId, workspaceId, remaining],
    );
    await observer.query(
      `INSERT INTO community.monthly_category_share_items (share_id, direction, category, access_level)
       VALUES ($1, 'spend', 'Groceries', 'monthly_values')`,
      [shareId],
    );
    await observer.query("INSERT INTO community.monthly_category_share_keys (share_id, public_token) VALUES ($1, $2)", [shareId, publicToken]);
    const purgePid = await readBackendPid(purge);
    const shareWriterPid = await readBackendPid(shareWriter);
    const writerPids = [shareWriterPid, await readBackendPid(itemWriter), await readBackendPid(keyWriter)];

    await requestPurge();
    await beginShareTransaction(shareWriter, departing, workspaceId);
    const rollbackPurge = async (): Promise<void> => {
      await waitForBlockedQueries(observer, [shareWriterPid], purgePid);
      await purge.query("ROLLBACK");
    };
    const [allowedEdit] = await Promise.all([shareWriter.query(updateShare, [shareId, "Before purge"]), rollbackPurge()]);
    assert.equal(allowedEdit.rowCount, 1);
    await shareWriter.query("COMMIT");

    await requestPurge();
    for (const writer of writers) {
      await beginShareTransaction(writer, departing, workspaceId);
      assert.equal((await writer.query("SELECT 1 FROM community.monthly_category_shares WHERE share_id = $1", [shareId])).rowCount, 1);
    }
    const commitPurge = async (): Promise<void> => {
      await waitForBlockedQueries(observer, writerPids, purgePid);
      await purge.query("COMMIT");
    };
    await Promise.all([
      assert.rejects(shareWriter.query(updateShare, [shareId, "After purge"]), { code: "55000" }),
      assert.rejects(itemWriter.query("DELETE FROM community.monthly_category_share_items WHERE share_id = $1", [shareId]), { code: "55000" }),
      assert.rejects(keyWriter.query("UPDATE community.monthly_category_share_keys SET revoked_at = now() WHERE share_id = $1", [shareId]), { code: "55000" }),
      commitPurge(),
    ]);
    for (const writer of writers) await writer.query("ROLLBACK");

    await beginShareTransaction(shareWriter, "", "");
    assert.deepEqual((await shareWriter.query("SELECT * FROM community.read_public_monthly_category_share_metadata($1)", [publicToken])).rows,
      [{ indexing_enabled: true }]);
    await shareWriter.query("COMMIT");
    await beginShareTransaction(shareWriter, remaining, workspaceId);
    assert.deepEqual((await shareWriter.query(
      `SELECT s.display_label, s.created_by_user_id, i.category, k.public_token
       FROM community.monthly_category_shares AS s
       JOIN community.monthly_category_share_items AS i USING (share_id)
       JOIN community.monthly_category_share_keys AS k USING (share_id)
       WHERE s.share_id = $1 AND k.revoked_at IS NULL`,
      [shareId],
    )).rows, [{ display_label: "Before purge", created_by_user_id: remaining, category: "Groceries", public_token: publicToken }]);
    assert.equal((await shareWriter.query(updateShare, [shareId, "Remaining member edit"])).rowCount, 1);
    await shareWriter.query("COMMIT");
  } finally {
    await Promise.all([purge, ...writers].map((client) => client.end()));
    try {
      await observer.query("DELETE FROM public.workspace_members WHERE workspace_id = $1", [workspaceId]);
      await observer.query("DELETE FROM public.workspaces WHERE workspace_id = $1", [workspaceId]);
      await observer.query("DELETE FROM public.users WHERE user_id = ANY($1)", [[departing, remaining]]);
      await observer.query("DELETE FROM auth.account_deletions WHERE subject_hash = sha256(convert_to($1, 'UTF8'))", [departing]);
    } finally {
      await observer.end();
    }
  }
});
