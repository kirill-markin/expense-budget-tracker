import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import {
  CBR_EARLIEST_DATE,
  ECB_CURRENCIES,
  KUCOIN_GRAM_EARLIEST_DATE,
  NBS_EARLIEST_DATE,
  NBU_EARLIEST_DATE,
} from "./config";
import { endPool } from "./db";
import { insertRows } from "./dbQueries";
import { addDays, todayIso } from "./dateUtils";
import { checkEcbFreshness } from "./ecbFreshness";
import { handler } from "./lambda";
import { rebuildDailyRates } from "./rebuildDailyRates";
import type { FxRawRateRow } from "./types";

const RECOVERY_EVENT = { kind: "ecb-recovery", scheduledAt: "2026-04-06T16:20:00Z" };
const EXPECTED_DATE = "2026-04-02";
const PREVIOUS_DATE = "2026-04-01";
const TRY_STALENESS = { currency: "TRY", lastActualRateDate: PREVIOUS_DATE };

const RECOVERED_TRY: FxRawRateRow = {
  base_currency: "TRY", quote_currency: "USD", rate_date: EXPECTED_DATE, rate: "2", source: "ecb",
};

type BlockedBackend = { pid: number; observed_at: string };

async function waitForBlockedBackend(db: pg.Pool, blockerPid: number): Promise<BlockedBackend> {
  const deadline = performance.now() + 2_000;
  while (performance.now() < deadline) {
    const { rows } = await db.query<BlockedBackend>(
      "SELECT pid, statement_timestamp()::text AS observed_at FROM pg_stat_activity " +
      "WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))",
      [blockerPid],
    );
    if (rows.length === 1) return rows[0];
    assert.equal(rows.length, 0, `Expected a single backend waiting on fixture PID ${blockerPid}`);
    await delay(10);
  }
  assert.fail(`No backend waited on fixture PID ${blockerPid}`);
}

test("malformed dedicated recovery events fail before starting the pipeline", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected provider request"));
  for (const scheduledAt of [undefined, 123, "2026-04-06", "2026-02-29T16:20:00Z", "2026-04-06T17:20:00+01:00"]) {
    await assert.rejects(handler({ kind: "ecb-recovery", scheduledAt }), /scheduledAt must be an ISO 8601 UTC timestamp/);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

const fixtureUrl = process.env.FX_RECOVERY_TEST_DATABASE_URL;
test("the FX Lambda recovers and publishes ECB rates using persisted dates", {
  skip: fixtureUrl === undefined && "FX_RECOVERY_TEST_DATABASE_URL is required for the Postgres fixture",
  timeout: 20_000,
}, async (t) => {
  assert.ok(fixtureUrl);
  const schema = `fx_recovery_${randomUUID().replaceAll("-", "")}`;
  const base = new pg.Pool({ connectionString: fixtureUrl });
  const url = new URL(fixtureUrl);
  url.searchParams.set("options", `-c search_path=${schema} -c statement_timeout=6000`);
  const db = new pg.Pool({ connectionString: url.toString() });
  const originalDatabaseUrl = process.env.DATABASE_URL;
  const originalSecretArn = process.env.DB_SECRET_ARN;
  process.env.DATABASE_URL = url.toString();
  delete process.env.DB_SECRET_ARN;
  t.after(async () => {
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
    if (originalSecretArn !== undefined) process.env.DB_SECRET_ARN = originalSecretArn;
    try {
      await db.end();
      await base.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await base.end();
    }
  });
  await base.query(`CREATE SCHEMA ${schema}`);
  const migration = readFileSync(join(__dirname, "../../../db/migrations/0034_fx_rates_cutover.sql"), "utf8");
  await db.query(migration.split("\nINSERT INTO fx_rates_raw", 1)[0]);

  const seed = async (currencies: readonly string[], date: string): Promise<void> => {
    await db.query(
      "INSERT INTO fx_rates_raw (base_currency, quote_currency, rate_date, rate, source) " +
      "SELECT currency, 'USD', $2::date, 1, 'ecb' FROM unnest($1::text[]) AS currency",
      [currencies, date],
    );
  };
  const seedStaleTry = async (): Promise<void> => {
    await db.query("TRUNCATE fx_rates_raw, fx_rates_daily");
    await seed(ECB_CURRENCIES.filter((currency) => currency !== "TRY"), EXPECTED_DATE);
    await seed(["TRY"], PREVIOUS_DATE);
  };
  const dailyTryRate = async (): Promise<number> => {
    const { rows } = await db.query<{ rate: number }>(
      "SELECT rate::float8 FROM fx_rates_daily " +
      "WHERE base_currency = 'TRY' AND quote_currency = 'USD' AND calendar_date = $1::date",
      [EXPECTED_DATE],
    );
    return rows[0].rate;
  };

  await t.test("targets the scheduled publication and skips a duplicate after publishing", async (t) => {
    await seedStaleTry();
    await seed(["TRY"], "2026-04-07");
    const fetch = t.mock.method(globalThis, "fetch", async (input: string) => {
      const request = new URL(input);
      assert.equal(request.hostname, "data-api.ecb.europa.eu");
      assert.ok(request.pathname.endsWith("/D.TRY+USD.EUR.SP00.A"));
      assert.equal(request.searchParams.get("startPeriod"), EXPECTED_DATE);
      assert.equal(request.searchParams.get("endPeriod"), EXPECTED_DATE);
      return new Response(`CURRENCY,TIME_PERIOD,OBS_VALUE\nUSD,${EXPECTED_DATE},1.2\nTRY,${EXPECTED_DATE},48`);
    });
    const gate = t.mock.fn(() => true);
    const first = await handler(RECOVERY_EVENT, undefined, { canCaptureLoggedIssue: gate });
    assert.equal(first.statusCode, 200);
    assert.equal(JSON.parse(first.body).expectedDate, EXPECTED_DATE);
    assert.equal(JSON.parse(first.body).inserted, 1);
    assert.deepEqual(JSON.parse(first.body).staleCurrencies, []);
    assert.equal(await dailyTryRate(), 0.025);

    const duplicate = await handler(RECOVERY_EVENT, undefined, { canCaptureLoggedIssue: gate });
    assert.equal(JSON.parse(duplicate.body).rebuild.inserted, 0);
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(gate.mock.callCount(), 0);
  });

  await t.test("logs confirmed staleness with an exhausted reporting deadline", async (t) => {
    await seedStaleTry();
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response(""));
    const warn = t.mock.method(console, "warn", () => {});
    const gate = t.mock.fn(() => false);
    const result = await handler(RECOVERY_EVENT, undefined, { canCaptureLoggedIssue: gate });
    assert.equal(result.statusCode, 200);
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(gate.mock.callCount(), 1);
    assert.deepEqual(warn.mock.calls.map(({ arguments: [message] }) => JSON.parse(message)), [{
      action: "ecb_staleness_confirmed",
      source: "ecb",
      expectedDate: EXPECTED_DATE,
      staleCurrencies: [TRY_STALENESS],
    }]);
    assert.equal(await dailyTryRate(), 1);
  });

  await t.test("confirms staleness and preserves a provider error for Lambda retry", async (t) => {
    await seedStaleTry();
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response("", { status: 400, statusText: "Bad Request" }));
    const warn = t.mock.method(console, "warn", () => {});
    const gate = t.mock.fn(() => true);
    await assert.rejects(
      handler(RECOVERY_EVENT, undefined, { canCaptureLoggedIssue: gate }),
      /ECB API error: 400 Bad Request/,
    );
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(gate.mock.callCount(), 1);
    assert.equal(warn.mock.callCount(), 1);
    assert.equal(await dailyTryRate(), 1);
  });

  await t.test("a disconnected raw writer preserves the database error and rechecks freshness", async (t) => {
    await seedStaleTry();
    t.mock.method(globalThis, "fetch", async () =>
      new Response(`CURRENCY,TIME_PERIOD,OBS_VALUE\nUSD,${EXPECTED_DATE},1.2\nTRY,${EXPECTED_DATE},48`));
    const warn = t.mock.method(console, "warn", (_message: string) => {});
    const errorLog = t.mock.method(console, "error", (_message: string) => {});
    const gate = t.mock.fn(() => false);
    const blocker = await db.connect();
    t.after(() => blocker.release(true));
    const { rows: [{ pid }] } = await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    await blocker.query("BEGIN");
    await blocker.query("LOCK TABLE fx_rates_raw IN SHARE MODE");

    const recovery = handler(RECOVERY_EVENT, undefined, { canCaptureLoggedIssue: gate });
    const settled = Promise.allSettled([recovery]);
    try {
      const writer = await waitForBlockedBackend(db, pid);
      const { rows: [{ terminated }] } = await db.query<{ terminated: boolean }>(
        "SELECT pg_terminate_backend($1, 2000) AS terminated", [writer.pid],
      );
      assert.equal(terminated, true);
    } finally {
      await blocker.query("ROLLBACK");
      await settled;
    }
    await assert.rejects(recovery, { code: "57P01" });
    assert.equal(gate.mock.callCount(), 1);
    assert.deepEqual(warn.mock.calls.map(({ arguments: [message] }) => JSON.parse(message)), [{
      action: "ecb_staleness_confirmed",
      source: "ecb",
      expectedDate: EXPECTED_DATE,
      staleCurrencies: [TRY_STALENESS],
    }]);
    assert.ok(errorLog.mock.calls.some(({ arguments: [message] }) => message === "Postgres pool error:"));
    assert.ok(errorLog.mock.calls.some(({ arguments: [message] }) => message.includes('"action":"fx_transaction_rollback_failed"')));
  });

  await t.test("a failed freshness recheck preserves the original provider failure", async (t) => {
    await seedStaleTry();
    t.mock.method(globalThis, "fetch", async () => {
      await db.query("ALTER TABLE fx_rates_raw RENAME COLUMN source TO fixture_source");
      return new Response("", { status: 400, statusText: "Bad Request" });
    });
    const errorLog = t.mock.method(console, "error", (_message: string) => {});
    const gate = t.mock.fn(() => true);
    try {
      await assert.rejects(handler(RECOVERY_EVENT, undefined, { canCaptureLoggedIssue: gate }), /ECB API error: 400 Bad Request/);
      assert.equal(gate.mock.callCount(), 0);
      assert.equal(errorLog.mock.callCount(), 1);
      assert.equal(JSON.parse(errorLog.mock.calls[0].arguments[0]).action, "ecb_freshness_recheck_failed");
      assert.equal(await dailyTryRate(), 1);
    } finally {
      await db.query("ALTER TABLE fx_rates_raw RENAME COLUMN fixture_source TO source");
    }
  });

  await t.test("a failed freshness recheck preserves both recovery failures", async (t) => {
    await seedStaleTry();
    t.mock.method(globalThis, "fetch", async () => {
      await db.query("ALTER TABLE fx_rates_raw RENAME COLUMN source TO fixture_source");
      await db.query("ALTER TABLE fx_rates_daily ADD CONSTRAINT fixture_rebuild_failure CHECK (false) NOT VALID");
      return new Response("", { status: 400, statusText: "Bad Request" });
    });
    const errorLog = t.mock.method(console, "error", (_message: string) => {});
    try {
      await assert.rejects(handler(RECOVERY_EVENT), (error) => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.errors.length, 2);
        assert.match(String(error.errors[0]), /ECB API error: 400 Bad Request/);
        assert.match(String(error.errors[1]), /fixture_rebuild_failure/);
        return true;
      });
      assert.equal(errorLog.mock.callCount(), 1);
      const event = JSON.parse(errorLog.mock.calls[0].arguments[0]);
      assert.equal(event.action, "ecb_freshness_recheck_failed");
      assert.match(event.error, /column "source" does not exist/);
    } finally {
      await db.query("ALTER TABLE fx_rates_raw RENAME COLUMN fixture_source TO source");
      await db.query("ALTER TABLE fx_rates_daily DROP CONSTRAINT fixture_rebuild_failure");
    }
  });

  await t.test("publishes fresh pending raw data after a rebuild fails and rolls back", async (t) => {
    await seedStaleTry();
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response(""));
    await handler(RECOVERY_EVENT);
    assert.equal(await insertRows([RECOVERED_TRY]), 1);
    await db.query("ALTER TABLE fx_rates_daily ADD CONSTRAINT fixture_rebuild_failure CHECK (false) NOT VALID");
    try {
      await assert.rejects(handler(RECOVERY_EVENT), /fixture_rebuild_failure/);
      assert.equal(await dailyTryRate(), 1);
    } finally {
      await db.query("ALTER TABLE fx_rates_daily DROP CONSTRAINT fixture_rebuild_failure");
    }

    await handler(RECOVERY_EVENT);
    assert.equal(await dailyTryRate(), 2);
    assert.equal(fetch.mock.callCount(), 1);
  });

  await t.test("overlapping rebuilds publish pending rows once", async () => {
    await seedStaleTry();
    await checkEcbFreshness("2026-04-06");
    try {
      const results = await Promise.all([rebuildDailyRates(), rebuildDailyRates()]);
      assert.equal(results.filter(({ inserted }) => inserted === 0).length, 1);
      assert.equal(await dailyTryRate(), 1);
    } finally {
      await endPool();
    }
  });

  await t.test("recovery waits for a pending raw commit and confirms the published rate", async (t) => {
    await seedStaleTry();
    await rebuildDailyRates();
    assert.equal(await dailyTryRate(), 1);
    // Give the rebuild a publish window even while TRY is uncommitted.
    await seed(["XAU"], EXPECTED_DATE);
    await db.query(`
      CREATE FUNCTION hold_raw_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock(5092, hashtext(current_schema()));
        RETURN NEW;
      END;
      $$;
      CREATE CONSTRAINT TRIGGER hold_raw_commit
        AFTER INSERT ON fx_rates_raw DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION hold_raw_commit()
    `);

    const blocker = await db.connect();
    const pending: Promise<unknown>[] = [];
    t.after(async () => {
      blocker.release(true);
      await Promise.all(pending);
      await endPool();
      await db.query("DROP TRIGGER hold_raw_commit ON fx_rates_raw; DROP FUNCTION hold_raw_commit()");
    });
    const { rows: [{ pid }] } = await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    await blocker.query("BEGIN");
    await blocker.query("SELECT pg_advisory_xact_lock(5092, hashtext(current_schema()))");
    const write = insertRows([RECOVERED_TRY]);
    pending.push(Promise.allSettled([write]));
    const writer = await waitForBlockedBackend(db, pid);

    const fetch = t.mock.method(globalThis, "fetch", async () => new Response(""));
    const warn = t.mock.method(console, "warn", () => {});
    const gate = t.mock.fn(() => false);
    const recovery = handler(RECOVERY_EVENT, undefined, { canCaptureLoggedIssue: gate });
    pending.push(Promise.allSettled([recovery]));
    const rebuild = await waitForBlockedBackend(db, writer.pid);
    await blocker.query("COMMIT");

    assert.equal(await write, 1);
    const result = await recovery;
    assert.deepEqual(JSON.parse(result.body).staleCurrencies, []);
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(gate.mock.callCount(), 0);
    assert.equal(warn.mock.callCount(), 0);
    assert.equal(await dailyTryRate(), 2);
    const { rows: [watermark] } = await db.query<{ written_after_wait: boolean }>(
      "SELECT MAX(inserted_at) > $1::timestamptz AS written_after_wait FROM fx_rates_daily",
      [rebuild.observed_at],
    );
    assert.equal(watermark.written_after_wait, true);
  });

  await t.test("a raw writer queued behind an open publish window is picked up by the next rebuild", async (t) => {
    await seedStaleTry();
    const blocker = await db.connect();
    const pending: Promise<unknown>[] = [];
    t.after(async () => {
      blocker.release(true);
      await Promise.all(pending);
      await endPool();
    });
    const { rows: [{ pid }] } = await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    await blocker.query("BEGIN");
    // SHARE permits the window reads and pauses the rebuild at its DELETE.
    await blocker.query("LOCK TABLE fx_rates_daily IN SHARE MODE");
    const rebuild = rebuildDailyRates();
    pending.push(Promise.allSettled([rebuild]));
    const publisher = await waitForBlockedBackend(db, pid);
    const write = insertRows([RECOVERED_TRY]);
    pending.push(Promise.allSettled([write]));
    await waitForBlockedBackend(db, publisher.pid);
    await blocker.query("COMMIT");

    assert.ok((await rebuild).inserted > 0);
    assert.equal(await write, 1);
    assert.equal(await dailyTryRate(), 1);
    assert.ok((await rebuildDailyRates()).inserted > 0);
    assert.equal(await dailyTryRate(), 2);
    assert.equal((await rebuildDailyRates()).inserted, 0);
  });

  await t.test("regular scheduled and payload-free invocations keep all six fetcher outcomes", async (t) => {
    await db.query("TRUNCATE fx_rates_raw, fx_rates_daily");
    await db.query(
      "INSERT INTO fx_rates_raw (base_currency, quote_currency, rate_date, rate, source, inserted_at) VALUES " +
      "('RUB', 'USD', $1, 1, 'cbr', '-infinity'), ('RSD', 'USD', $2, 1, 'nbs', '-infinity'), " +
      "('UAH', 'USD', $3, 1, 'nbu', '-infinity'), ('GRAM', 'USD', $4, 1, 'kucoin', '-infinity'), " +
      "('USDT', 'USD', '2009-01-03', 1, 'usdt', '-infinity')",
      [CBR_EARLIEST_DATE, NBS_EARLIEST_DATE, NBU_EARLIEST_DATE, KUCOIN_GRAM_EARLIEST_DATE],
    );
    const today = todayIso();
    await seed([...ECB_CURRENCIES, "RUB", "RSD", "UAH", "USDT", "GRAM"], today);
    let response = new Response("");
    const fetch = t.mock.method(globalThis, "fetch", async (input: string) => {
      assert.equal(new URL(input).hostname, "data-api.ecb.europa.eu");
      return response;
    });
    for (const event of [undefined, { source: "aws.events", "detail-type": "Scheduled Event", time: "2026-04-06T16:00:00Z" }]) {
      const result = await handler(event);
      assert.equal(result.statusCode, 200);
      assert.deepEqual(Object.keys(JSON.parse(result.body).fetchers), ["ecb", "cbr", "nbs", "nbu", "usdt", "kucoin"]);
    }
    assert.equal(fetch.mock.callCount(), 0);

    await seed(["TRY"], addDays(today, -1));
    await db.query("DELETE FROM fx_rates_raw WHERE base_currency = 'TRY' AND rate_date = $1", [today]);
    const gate = t.mock.fn(() => true);
    assert.equal((await handler(undefined, undefined, { canCaptureLoggedIssue: gate })).statusCode, 200);
    assert.equal(gate.mock.callCount(), 0);

    response = new Response("", { status: 400, statusText: "Bad Request" });
    await assert.rejects(handler(), /Fetchers failed: ecb/);
    assert.equal(fetch.mock.callCount(), 2);
  });
});
