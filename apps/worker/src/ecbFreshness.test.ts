import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import pg from "pg";
import { ECB_CURRENCIES } from "./config";
import { endPool, withClient } from "./db";
import { assessEcbFreshness, checkEcbFreshness, expectedEcbPublicationDate } from "./ecbFreshness";

test("ECB publication follows the TARGET calendar", () => {
  const expectedByRecoveryDate = {
    "2025-12-25": "2025-12-24",
    "2025-12-26": "2025-12-24",
    "2026-01-01": "2025-12-31",
    "2026-04-02": "2026-04-02",
    "2026-04-03": "2026-04-02",
    "2026-04-06": "2026-04-02",
    "2026-04-07": "2026-04-07",
    "2026-05-01": "2026-04-30",
    "2026-07-12": "2026-07-10",
    "2026-12-24": "2026-12-24",
    "2027-03-29": "2027-03-25",
  };
  for (const [recoveryDate, expectedDate] of Object.entries(expectedByRecoveryDate)) {
    assert.equal(expectedEcbPublicationDate(recoveryDate), expectedDate, recoveryDate);
  }
});

test("ECB publication rejects dates that are not UTC calendar days", () => {
  assert.throws(() => expectedEcbPublicationDate("2026-02-29"), RangeError);
  assert.throws(() => expectedEcbPublicationDate("2026-04-02T16:20:00Z"), RangeError);
});

test("ECB freshness reports all currencies when only previous rates are stored", () => {
  const latestDates = new Map(ECB_CURRENCIES.map((currency) => [currency, "2026-04-01"]));
  assert.deepEqual(assessEcbFreshness("2026-04-02", latestDates), {
    expectedDate: "2026-04-02",
    staleCurrencies: ECB_CURRENCIES.map((currency) => ({ currency, latestStoredDate: "2026-04-01" })),
  });
});

test("ECB freshness identifies a missing currency even when the others are current", () => {
  const latestDates = new Map(
    ECB_CURRENCIES.filter((currency) => currency !== "TRY").map((currency) => [currency, "2026-04-02"]),
  );
  assert.deepEqual(assessEcbFreshness("2026-04-02", latestDates), {
    expectedDate: "2026-04-02",
    staleCurrencies: [{ currency: "TRY", latestStoredDate: null }],
  });
});

test("ECB freshness accepts stored rates on the expected date", () => {
  const latestDates = new Map(ECB_CURRENCIES.map((currency) => [currency, "2026-04-02"]));
  assert.deepEqual(assessEcbFreshness("2026-04-02", latestDates), {
    expectedDate: "2026-04-02",
    staleCurrencies: [],
  });
});

test("ECB freshness assessment requires dates bounded by the expected publication date", () => {
  assert.throws(
    () => assessEcbFreshness("2026-04-02", new Map([["TRY", "2026-04-07"]])),
    {
      name: "RangeError",
      message: "ECB freshness for TRY requires a stored date on or before 2026-04-02, received 2026-04-07",
    },
  );
});

type ConnectCallback = Parameters<pg.Pool["connect"]>[0];

function isolateDatabaseEnvironment(t: TestContext): void {
  const credentials = Object.entries({
    DB_SECRET_ARN: process.env.DB_SECRET_ARN,
    DATABASE_URL: process.env.DATABASE_URL,
  });
  t.after(() => {
    for (const [name, value] of credentials) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  delete process.env.DB_SECRET_ARN;
  process.env.DATABASE_URL = "postgresql://localhost/ecb_freshness_test";
  t.after(endPool);
}

test("ECB freshness bounds the raw USD lookup by publication date and includes cutover rates", async (t) => {
  isolateDatabaseEnvironment(t);
  const release = t.mock.fn();
  const client = Object.assign(new pg.Client(), { release });
  t.mock.method(client, "query", async (statement: string, params: readonly [readonly string[], string]) => {
    assert.match(statement, /MAX\(rate_date\)/);
    assert.match(statement, /FROM fx_rates_raw/);
    assert.match(statement, /base_currency = ANY\(\$1\) AND quote_currency = 'USD'/);
    assert.match(statement, /source IN \('ecb', 'legacy_exchange_rates'\)/);
    assert.match(statement, /rate_date <= \$2::date/);
    assert.match(statement, /GROUP BY base_currency/);
    assert.deepEqual(params, [ECB_CURRENCIES, "2026-04-02"]);

    return {
      rows: [
        { base_currency: "CAD", latest_date: "2026-04-01" },
        { base_currency: "DKK", latest_date: "2026-04-02" },
        { base_currency: "EUR", latest_date: "2026-04-02" },
        { base_currency: "GBP", latest_date: "2026-04-02" },
      ],
    };
  });
  t.mock.method(pg.Pool.prototype, "connect", (callback: ConnectCallback) => {
    callback(undefined, client, release);
  });

  assert.deepEqual(await checkEcbFreshness("2026-04-06"), {
    expectedDate: "2026-04-02",
    staleCurrencies: [
      { currency: "CAD", latestStoredDate: "2026-04-01" },
      { currency: "TRY", latestStoredDate: null },
    ],
  });
  assert.equal(client.listenerCount("error"), 0);
  assert.equal(release.mock.callCount(), 1);
});

test("withClient catches a fatal error in the synchronous pool handoff before running work", async (t) => {
  isolateDatabaseEnvironment(t);
  const fatalError = new Error("Postgres terminated the checked-out connection");
  const run = t.mock.fn(async () => {});
  const poolEmit = t.mock.method(pg.Pool.prototype, "emit");
  t.mock.method(console, "error", () => {});
  t.mock.method(pg.Client.prototype, "connect", function (this: pg.Client, ready: () => void): void {
    ready();
    if (this.listenerCount("error") === 0) {
      (this as pg.PoolClient).release(fatalError);
      assert.fail("The client needs an error listener before checkout returns");
    }
    this.emit("error", fatalError);
  });

  await assert.rejects(withClient(run), (error) => error === fatalError);
  assert.equal(run.mock.callCount(), 0);
  const releases = poolEmit.mock.calls.filter(({ arguments: [event] }) => event === "release");
  assert.equal(releases.length, 1);
  assert.equal(releases[0].arguments[1], fatalError);
});

test("withClient preserves a checkout failure without running work or releasing a client", async (t) => {
  isolateDatabaseEnvironment(t);
  const checkoutError = new Error("Postgres rejected the connection");
  const run = t.mock.fn(async () => {});
  const release = t.mock.fn();
  t.mock.method(pg.Pool.prototype, "connect", (callback: ConnectCallback) => {
    callback(checkoutError, undefined, release);
  });

  await assert.rejects(withClient(run), (error) => error === checkoutError);
  assert.equal(run.mock.callCount(), 0);
  assert.equal(release.mock.callCount(), 0);
});
