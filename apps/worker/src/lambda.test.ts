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
  ECB_RECENT_URL,
  KUCOIN_GRAM_EARLIEST_DATE,
  NBS_EARLIEST_DATE,
  NBU_EARLIEST_DATE,
} from "./config";
import { endPool } from "./db";
import { insertRows } from "./dbQueries";
import { checkEcbFreshness } from "./ecbFreshness";
import { isRecentEcbProviderError, run as runEcb } from "./fetchers/ecb";
import { handler } from "./lambda";
import { rebuildDailyRates } from "./rebuildDailyRates";
import type { FxRawRateRow } from "./types";

const RECOVERY_EVENT = { kind: "ecb-recovery", scheduledAt: "2026-04-06T16:20:00Z" };
const EXPECTED_DATE = "2026-04-02";
const PREVIOUS_DATE = "2026-04-01";
const SCHEDULED_EVENT = { source: "aws.events", "detail-type": "Scheduled Event", time: "2026-04-02T16:00:00Z" };
const TRY_STALENESS = { currency: "TRY", lastActualRateDate: PREVIOUS_DATE };

const RECOVERED_TRY: FxRawRateRow = {
  base_currency: "TRY", quote_currency: "USD", rate_date: EXPECTED_DATE, rate: "2", source: "ecb",
};

function ecbXml(...dates: string[]): string {
  const publications = dates.map((date) => `<Cube time="${date}">
    <Cube currency="USD" rate="1.2"/><Cube currency="TRY" rate="48"/>
    <Cube currency="CAD" rate="1.5"/><Cube currency="DKK" rate="7.5"/>
    <Cube currency="GBP" rate="0.9"/><Cube currency="JPY" rate="160"/>
  </Cube>`);
  return `<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01">
    <Cube>${publications.join("")}</Cube>
  </gesmes:Envelope>`;
}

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
      assert.equal(input, ECB_RECENT_URL);
      return new Response(ecbXml("2026-04-07", EXPECTED_DATE, PREVIOUS_DATE));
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

  await t.test("missing publication fails recovery even with an exhausted reporting deadline", async (t) => {
    await seedStaleTry();
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response(ecbXml(PREVIOUS_DATE)));
    const warn = t.mock.method(console, "warn", () => {});
    const gate = t.mock.fn(() => false);
    await assert.rejects(
      handler(RECOVERY_EVENT, undefined, { canCaptureLoggedIssue: gate }),
      /still stale after recovery for 2026-04-02: TRY .*2026-04-01/,
    );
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

  await t.test("a failed XML request does not trigger an outage when another writer supplies fresh rates", async (t) => {
    await seedStaleTry();
    await db.query("UPDATE fx_rates_raw SET rate_date = '2025-01-02' WHERE base_currency = 'TRY'");
    t.mock.method(globalThis, "fetch", async () => {
      await seed(["TRY"], EXPECTED_DATE);
      return new Response("", { status: 400, statusText: "Bad Request" });
    });
    const warn = t.mock.method(console, "warn", (_message: string) => {});
    const result = await handler(RECOVERY_EVENT);
    assert.deepEqual(JSON.parse(result.body).staleCurrencies, []);
    assert.match(JSON.parse(warn.mock.calls[0].arguments[0]).error, /ECB API error: 400 Bad Request/);
    assert.equal(await dailyTryRate(), 1);
  });

  await t.test("confirms staleness and preserves a provider error for Lambda retry", async (t) => {
    await seedStaleTry();
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response("", { status: 400, statusText: "Bad Request" }));
    const warn = t.mock.method(console, "warn", () => {});
    const gate = t.mock.fn(() => true);
    await assert.rejects(
      handler(RECOVERY_EVENT, undefined, { canCaptureLoggedIssue: gate }),
      (error) => {
        assert.ok(error instanceof Error && isRecentEcbProviderError(error));
        assert.match(String(error.cause), /ECB API error: 400 Bad Request/);
        return true;
      },
    );
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(gate.mock.callCount(), 1);
    assert.equal(warn.mock.callCount(), 1);
    assert.equal(await dailyTryRate(), 1);
  });

  await t.test("a disconnected raw writer preserves the database error and rechecks freshness", async (t) => {
    await seedStaleTry();
    t.mock.method(globalThis, "fetch", async () =>
      new Response(ecbXml(EXPECTED_DATE)));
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

  await t.test("a failed final check retries even after a successful fetch and rebuild", async (t) => {
    await seedStaleTry();
    t.mock.method(globalThis, "fetch", async () => {
      await seed(["TRY"], EXPECTED_DATE);
      await db.query("ALTER TABLE fx_rates_raw RENAME COLUMN source TO fixture_source");
      return new Response(ecbXml(PREVIOUS_DATE));
    });
    try {
      await assert.rejects(handler(RECOVERY_EVENT), /column "source" does not exist/);
      assert.equal(await dailyTryRate(), 1);
    } finally {
      await db.query("ALTER TABLE fx_rates_raw RENAME COLUMN fixture_source TO source");
    }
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
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response(ecbXml(PREVIOUS_DATE)));
    await assert.rejects(handler(RECOVERY_EVENT), /still stale/);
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

    const fetch = t.mock.method(globalThis, "fetch", async () => new Response(ecbXml(PREVIOUS_DATE)));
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

  await t.test("joins SDMX to the oldest XML publication across the Easter closure", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-04-08T16:00:00Z") });
    t.after(endPool);
    await db.query("TRUNCATE fx_rates_raw, fx_rates_daily");
    await seed(ECB_CURRENCIES, PREVIOUS_DATE);
    const requests: string[] = [];
    let history = "";
    t.mock.method(globalThis, "fetch", async (input: string) => {
      requests.push(input);
      if (input === ECB_RECENT_URL) return new Response(ecbXml("2026-04-08", "2026-04-07"));
      return new Response(history);
    });

    await assert.rejects(runEcb(), (error) => {
      assert.equal(isRecentEcbProviderError(error), false);
      assert.match(String(error), /Missing ECB history for 2026-04-02/);
      return true;
    });
    assert.equal(requests.length, 2);
    const request = new URL(requests[1]);
    assert.equal(request.hostname, "data-api.ecb.europa.eu");
    assert.equal(request.searchParams.get("startPeriod"), EXPECTED_DATE);
    assert.equal(request.searchParams.get("endPeriod"), EXPECTED_DATE);

    await assert.rejects(
      handler({ kind: "ecb-recovery", scheduledAt: "2026-04-08T16:20:00Z" }),
      /cannot skip missing history from 2026-04-02/,
    );
    assert.deepEqual(requests.slice(2), [ECB_RECENT_URL]);

    history = "CURRENCY,TIME_PERIOD,OBS_VALUE\n" +
      ["USD", "CAD", "DKK", "GBP", "TRY"].map((c) => `${c},${EXPECTED_DATE},1`).join("\n") +
      "\nUSD,2026-04-07,99";
    assert.deepEqual(await runEcb(), { inserted: 15, latest_date: "2026-04-08", missing_currencies: [] });
    assert.equal((await runEcb()).inserted, 0);
    assert.equal(requests.length, 5);
    const { rows } = await db.query(
      "SELECT base_currency, rate::float8 FROM fx_rates_raw WHERE rate_date = '2026-04-07' ORDER BY base_currency",
    );
    assert.deepEqual(rows, [
      { base_currency: "CAD", rate: 0.8 },
      { base_currency: "DKK", rate: 0.16 },
      { base_currency: "EUR", rate: 1.2 },
      { base_currency: "GBP", rate: 1.333333333 },
      { base_currency: "TRY", rate: 0.025 },
    ]);
  });

  await t.test("recovery fills all outstanding XML publications across holidays", async (t) => {
    await db.query("TRUNCATE fx_rates_raw, fx_rates_daily");
    await seed(["TRY"], PREVIOUS_DATE);
    await seed(ECB_CURRENCIES.filter((currency) => currency !== "TRY"), EXPECTED_DATE);
    t.mock.method(globalThis, "fetch", async () => new Response(ecbXml("2026-04-08", "2026-04-07", EXPECTED_DATE)));
    const result = await handler({ kind: "ecb-recovery", scheduledAt: "2026-04-08T16:20:00Z" });
    assert.equal(JSON.parse(result.body).inserted, 11);
    assert.deepEqual(JSON.parse(result.body).staleCurrencies, []);
    assert.equal(await dailyTryRate(), 0.025);
  });

  const seedRegularRun = async (): Promise<void> => {
    await seedStaleTry();
    await db.query(
      "INSERT INTO fx_rates_raw (base_currency, quote_currency, rate_date, rate, source, inserted_at) VALUES " +
      "('RUB', 'USD', $1, 1, 'cbr', '-infinity'), ('RSD', 'USD', $2, 1, 'nbs', '-infinity'), " +
      "('UAH', 'USD', $3, 1, 'nbu', '-infinity'), ('GRAM', 'USD', $4, 1, 'kucoin', '-infinity'), " +
      "('USDT', 'USD', '2009-01-03', 1, 'usdt', '-infinity')",
      [CBR_EARLIEST_DATE, NBS_EARLIEST_DATE, NBU_EARLIEST_DATE, KUCOIN_GRAM_EARLIEST_DATE],
    );
    await seed(["RUB", "RSD", "UAH", "USDT", "GRAM"], EXPECTED_DATE);
  };

  await t.test("regular scheduled and payload-free invocations keep all six fetcher outcomes", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(SCHEDULED_EVENT.time) });
    await seedRegularRun();
    await seed(["TRY"], EXPECTED_DATE);
    const fetch = t.mock.method(globalThis, "fetch", async (input: string) => {
      assert.equal(input, ECB_RECENT_URL);
      return new Response(ecbXml(PREVIOUS_DATE));
    });
    for (const event of [undefined, SCHEDULED_EVENT]) {
      const result = await handler(event);
      assert.equal(result.statusCode, 200);
      assert.deepEqual(Object.keys(JSON.parse(result.body).fetchers), ["ecb", "cbr", "nbs", "nbu", "usdt", "kucoin"]);
    }
    assert.equal(fetch.mock.callCount(), 0);

    await db.query("DELETE FROM fx_rates_raw WHERE base_currency = 'TRY' AND rate_date = $1", [EXPECTED_DATE]);
    const gate = t.mock.fn(() => true);
    assert.equal((await handler(undefined, undefined, { canCaptureLoggedIssue: gate })).statusCode, 200);
    assert.equal(gate.mock.callCount(), 0);

    assert.equal(fetch.mock.callCount(), 1);
  });

  await t.test("only the scheduled run defers a recent ECB failure and recovery publishes the missing rate", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(SCHEDULED_EVENT.time) });
    await seedRegularRun();
    const fetch = t.mock.method(globalThis, "fetch", async () =>
      new Response("", { status: 400, statusText: "Bad Request" }));
    const result = await handler(SCHEDULED_EVENT);
    assert.equal(result.statusCode, 200);
    const { fetchers } = JSON.parse(result.body);
    assert.deepEqual(Object.keys(fetchers), ["ecb", "cbr", "nbs", "nbu", "usdt", "kucoin"]);
    assert.equal(fetchers.ecb.status, "error");
    assert.match(fetchers.ecb.error, /ECB API error: 400 Bad Request/);
    assert.equal(await dailyTryRate(), 1);
    await assert.rejects(handler(), /Fetchers failed: ecb/);
    await assert.rejects(handler({ source: "aws.events" }), /Fetchers failed: ecb/);

    fetch.mock.mockImplementation(async () => new Response(ecbXml(EXPECTED_DATE)));
    await handler({ kind: "ecb-recovery", scheduledAt: "2026-04-02T16:20:00Z" });
    assert.equal(await dailyTryRate(), 0.025);
  });

  await t.test("scheduled XML failures keep regular retries when a currency needs history", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(SCHEDULED_EVENT.time) });
    await seedRegularRun();
    await db.query("DELETE FROM fx_rates_raw WHERE base_currency = 'TRY'");
    const fetch = t.mock.method(globalThis, "fetch", async (_input: string) => new Response("", { status: 400 }));
    await assert.rejects(handler(SCHEDULED_EVENT), /Fetchers failed: ecb/);
    await seed(["TRY"], "2025-01-02");
    await assert.rejects(handler(SCHEDULED_EVENT), /Fetchers failed: ecb/);
    assert.deepEqual(fetch.mock.calls.map((call) => call.arguments[0]), [ECB_RECENT_URL, ECB_RECENT_URL]);
  });

  await t.test("scheduled ECB deferral counts missing publications across the Easter closure", async (t) => {
    const event = { ...SCHEDULED_EVENT, time: "2026-04-06T16:00:00Z" };
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(event.time) });
    await seedRegularRun();
    await seed(["RUB", "RSD", "UAH", "USDT", "GRAM"], "2026-04-06");
    await db.query("DELETE FROM fx_rates_raw WHERE base_currency = 'TRY'");
    await seed(["TRY"], "2026-01-02");
    t.mock.method(globalThis, "fetch", async () => new Response("", { status: 400 }));
    const result = await handler(event);
    assert.equal(JSON.parse(result.body).fetchers.ecb.status, "error");
  });

  await t.test("scheduled non-ECB and mixed provider failures still fail the invocation", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(SCHEDULED_EVENT.time) });
    await seedRegularRun();
    await seed(["RSD"], PREVIOUS_DATE);
    await db.query("DELETE FROM fx_rates_raw WHERE base_currency = 'RSD' AND rate_date = $1", [EXPECTED_DATE]);
    t.mock.method(globalThis, "fetch", async () => new Response("", { status: 400, statusText: "Bad Request" }));
    await assert.rejects(handler(SCHEDULED_EVENT), /Fetchers failed: ecb, nbs/);
    await seed(["TRY"], EXPECTED_DATE);
    await assert.rejects(handler(SCHEDULED_EVENT), /Fetchers failed: nbs/);
  });

  await t.test("scheduled ECB insert and daily rebuild errors are never deferred", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(SCHEDULED_EVENT.time) });
    await seedRegularRun();
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response(ecbXml(EXPECTED_DATE)));
    const errorLog = t.mock.method(console, "error", (_message: string, _details: string) => {});
    await db.query("ALTER TABLE fx_rates_raw ADD CONSTRAINT fixture_insert_failure CHECK (false) NOT VALID");
    try {
      await assert.rejects(handler(SCHEDULED_EVENT), /Fetchers failed: ecb/);
      assert.match(errorLog.mock.calls[0].arguments[1], /fixture_insert_failure/);
    } finally {
      await db.query("ALTER TABLE fx_rates_raw DROP CONSTRAINT fixture_insert_failure");
    }

    fetch.mock.mockImplementation(async () => new Response("", { status: 400 }));
    await db.query("TRUNCATE fx_rates_daily");
    await db.query("ALTER TABLE fx_rates_daily ADD CONSTRAINT fixture_rebuild_failure CHECK (false) NOT VALID");
    try {
      await assert.rejects(handler(SCHEDULED_EVENT), /fixture_rebuild_failure/);
    } finally {
      await db.query("ALTER TABLE fx_rates_daily DROP CONSTRAINT fixture_rebuild_failure");
    }
  });
});
