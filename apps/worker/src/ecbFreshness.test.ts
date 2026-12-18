import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { ECB_CURRENCIES } from "./config";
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

test("ECB freshness bounds the raw USD lookup by publication date and includes cutover rates", async (t) => {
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

  t.mock.method(pg.Pool.prototype, "connect", async () => ({
    async query(statement: string, params: readonly [readonly string[], string]) {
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
    },
    release() {},
  }));

  assert.deepEqual(await checkEcbFreshness("2026-04-06"), {
    expectedDate: "2026-04-02",
    staleCurrencies: [
      { currency: "CAD", latestStoredDate: "2026-04-01" },
      { currency: "TRY", latestStoredDate: null },
    ],
  });
});
