import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";

const ownerUrl = process.env.MIGRATION_DATABASE_URL;
const coverageUrl = process.env.PRODUCT_EVENTS_COVERAGE_DATABASE_URL;
const missingUrls = "Coverage tests require MIGRATION_DATABASE_URL and PRODUCT_EVENTS_COVERAGE_DATABASE_URL";
const control = "SELECT * FROM analytics.control_product_event_coverage($1, $2, $3)";

test("coverage login can manage single intervals without table or purge access", {
  skip: (!ownerUrl || !coverageUrl) && process.env.CI !== "true" ? missingUrls : false,
}, async (): Promise<void> => {
  assert.ok(ownerUrl && coverageUrl, missingUrls);
  const owner = new pg.Pool({ connectionString: ownerUrl, max: 1 });
  const coverage = new pg.Client({ connectionString: coverageUrl });
  const now = Date.now();
  const start = new Date(now - 60_000);
  const stop = new Date(now - 30_000);
  const resume = new Date(now - 20_000);

  try {
    await coverage.connect();
    const grants = await owner.query<{ role: string }>(`
      SELECT rolname::text AS role FROM pg_roles
      WHERE rolname IN ('app', 'auth_service', 'admin_analytics', 'product_events_writer', 'product_events_retention', 'product_events_coverage')
        AND has_function_privilege(oid, 'analytics.control_product_event_coverage(text,timestamptz,timestamptz)', 'EXECUTE')
      ORDER BY rolname
    `);
    assert.deepEqual(grants.rows, [{ role: "product_events_coverage" }]);
    for (const sql of [
      "SELECT * FROM analytics.product_event_coverage",
      "DELETE FROM analytics.product_event_coverage",
      "SELECT * FROM analytics.product_events",
      "SELECT analytics.purge_expired_product_events()",
      "SELECT * FROM public.workspaces",
    ]) {
      await assert.rejects(coverage.query(sql), { code: "42501" });
    }
    await coverage.query("BEGIN");
    try {
      const reject = async (params: (string | Date | null)[], message: RegExp): Promise<void> => {
        await coverage.query("SAVEPOINT rejected_command");
        await assert.rejects(coverage.query(control, params), message);
        await coverage.query("ROLLBACK TO SAVEPOINT rejected_command");
        await coverage.query("RELEASE SAVEPOINT rejected_command");
      };
      assert.deepEqual((await coverage.query(control, ["status", null, null])).rows, []);
      const open = await coverage.query(control, ["open", start, null]);
      assert.deepEqual(open.rows, [{ covered_from: start, covered_until: null }]);
      assert.deepEqual((await coverage.query(control, ["open", start, null])).rows, open.rows);
      await reject(["open", resume, null], /coverage_cannot_open_at_requested_time/u);
      await reject(["close", resume, new Date(now - 10_000)], /coverage_does_not_match_current_interval/u);
      await reject(["close", start, new Date(now + 60_000)], /invalid_coverage_interval/u);
      const closed = await coverage.query(control, ["close", start, stop]);
      assert.deepEqual(closed.rows, [{ covered_from: start, covered_until: stop }]);
      assert.deepEqual((await coverage.query(control, ["close", start, stop])).rows, closed.rows);
      await reject(["open", start, null], /coverage_cannot_open_at_requested_time/u);
      await coverage.query(control, ["open", resume, null]);
      assert.deepEqual((await coverage.query(control, ["status", null, null])).rows, [
        { covered_from: resume, covered_until: null },
      ]);
      await reject(["close", start, stop], /coverage_does_not_match_current_interval/u);
    } finally {
      await coverage.query("ROLLBACK");
    }
  } finally {
    await Promise.all([coverage.end(), owner.end()]);
  }
});
