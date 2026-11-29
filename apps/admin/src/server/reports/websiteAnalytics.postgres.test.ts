import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import pg from "pg";

import {
  loadWebsiteBuckets,
  loadWebsiteDetails,
  loadWebsiteReportStatus,
  WEBSITE_VISITS_PAGE_SIZE,
  type WebsiteDetailsFilters,
} from "./websiteAnalytics";

const migrationDatabaseUrl = process.env.MIGRATION_DATABASE_URL;
const adminDatabaseUrl = process.env.ADMIN_ANALYTICS_DATABASE_URL;
const missingDatabaseUrls = "MIGRATION_DATABASE_URL and ADMIN_ANALYTICS_DATABASE_URL are required for the website analytics report test";
const fixtureEventIds = [...Array.from({ length: 25 }, (_, index) => index + 1), ...Array.from({ length: 25 }, (_, index) => index + 101)]
  .map((id) => `10000000-0000-4000-8000-${String(id).padStart(12, "0")}`);
const noFilters = { dimension: "landing", value: null, engaged: null, page: 1 } satisfies WebsiteDetailsFilters;

test("website reports reconcile covered UTC visitor-days with browser counts as admin_analytics", {
  skip: (!migrationDatabaseUrl || !adminDatabaseUrl) && process.env.CI !== "true" ? missingDatabaseUrls : false,
}, async (): Promise<void> => {
  if (!migrationDatabaseUrl || !adminDatabaseUrl) throw new Error(missingDatabaseUrls);
  process.env.ADMIN_AUTH_MODE = "none";
  process.env.ADMIN_ORIGIN = "http://127.0.0.1:3001";
  process.env.ADMIN_EMAILS = "admin@example.invalid";
  process.env.ANALYTICS_EXCLUDED_EMAILS = "";
  process.env.DATABASE_URL = adminDatabaseUrl;
  const owner = new pg.Pool({ connectionString: migrationDatabaseUrl });
  const { rows: [dates] } = await owner.query<{ days: string[]; expired_day: string }>(`
    SELECT to_char(date_trunc('month', statement_timestamp() AT TIME ZONE 'UTC') - INTERVAL '1 month 122 days', 'YYYY-MM-DD') AS expired_day,
      ARRAY(
      SELECT to_char(day, 'YYYY-MM-DD')
      FROM generate_series(
        date_trunc('month', statement_timestamp() AT TIME ZONE 'UTC') - INTERVAL '1 month 3 days',
        date_trunc('month', statement_timestamp() AT TIME ZONE 'UTC') - INTERVAL '1 month' + INTERVAL '3 days',
        INTERVAL '1 day'
      ) AS day
    ) AS days
  `);
  assert.ok(dates);
  const [uncovered, day0, day1, outage, day3, zero, after] = dates.days;
  const range = { from: uncovered, to: after };

  let seeded = false;
  try {
    delete process.env.ADMIN_WEBSITE_ANALYTICS_ENABLED;
    assert.equal(await loadWebsiteReportStatus(), "disabled");
    process.env.ADMIN_WEBSITE_ANALYTICS_ENABLED = "true";
    assert.equal(await loadWebsiteReportStatus(), "ready");

    const dormant = await loadWebsiteDetails(range, "day", noFilters);
    assert.ok(dormant.buckets.every((bucket) => bucket.coverage === "none" && bucket.engaged === null));
    assert.deepEqual(dormant.visitorDays, []);
    assert.deepEqual(dormant.comparison, []);
    const seed = await readFile(new URL("./websiteAnalytics.fixture.sql", import.meta.url), "utf8");
    const result = await owner.query(seed);
    seeded = true;
    assert.equal(result.rowCount, 24);

    const daily = await loadWebsiteBuckets(range, "day");
    assert.deepEqual(daily.map(({ bucketStart, coverage, engaged, notEngaged }) => [bucketStart, coverage, engaged, notEngaged]), [
      [uncovered, "none", null, null],
      [day0, "partial", 2, 1],
      [day1, "full", 1, 1],
      [outage, "none", null, null],
      [day3, "full", 1, 1],
      [zero, "partial", 0, 0],
      [after, "none", null, null],
    ]);

    const expired = { from: dates.expired_day, to: dates.expired_day };
    const expiredBucket = (await loadWebsiteBuckets(expired, "day"))[0];
    assert.equal(expiredBucket?.coverage, "none");
    assert.equal(expiredBucket.engaged, null);

    const detail = await loadWebsiteDetails(range, "day", noFilters);
    assert.deepEqual(detail.buckets, daily);
    assert.equal(detail.engagedDays, 4);
    assert.equal(detail.notEngagedDays, 3);
    assert.equal(detail.matchingDays, 7);
    assert.equal(detail.visitorDays.length, 7);
    assert.doesNotMatch(JSON.stringify(detail), /subject_key|[12]0000000-0000-4000-8000-|a{64}/u);

    const firstTouch = detail.visitorDays.find(({ day, pageId }) => day === day0 && pageId.startsWith("blog:"));
    assert.deepEqual(firstTouch, {
      day: day0, subjectKind: "browser", engaged: true, pageId: "blog:budget-app-without-bank-linking",
      distinctPages: 2, readPage: false, clickedLinks: [], source: "search", referrer: "google", device: "desktop", locale: "en",
    });
    const source = await loadWebsiteDetails(range, "day", { ...noFilters, dimension: "source", value: "search", engaged: true });
    assert.deepEqual(source.visitorDays, [firstTouch]);
    assert.equal(source.matchingDays, 1);
    assert.deepEqual(source.comparison.find(({ value }) => value === "search"), { value: "search", engaged: 1, notEngaged: 0 });

    const links = await loadWebsiteDetails(range, "day", { ...noFilters, dimension: "link", value: "github", engaged: true });
    assert.equal(links.comparison.find(({ value }) => value === "github")?.engaged, 2);
    assert.equal(links.matchingDays, 2);
    const dailyHashDay = links.visitorDays.find(({ subjectKind }) => subjectKind === "daily_hash");
    assert.deepEqual(dailyHashDay?.clickedLinks, ["app_entry", "github"]);
    const allLinks = await loadWebsiteDetails(range, "day", { ...noFilters, dimension: "link" });
    assert.equal(allLinks.visitorDays.length, detail.visitorDays.length);

    const monthly = await loadWebsiteBuckets(range, "month");
    assert.deepEqual(monthly.map(({ selectedFrom, selectedTo, coverage, engaged, notEngaged }) =>
      [selectedFrom, selectedTo, coverage, engaged, notEngaged]), [
      [uncovered, day1, "partial", 3, 1],
      [outage, after, "partial", 1, 1],
    ]);
    assert.deepEqual((await loadWebsiteDetails(range, "month", noFilters)).buckets, monthly);
    const edgeWeek = await loadWebsiteBuckets({ from: day1, to: day1 }, "week");
    assert.equal(new Date(`${edgeWeek[0]?.bucketStart}T00:00:00Z`).getUTCDay(), 1);
    assert.deepEqual(edgeWeek.map(({ selectedFrom, selectedTo, coverage, engaged, notEngaged }) =>
      [selectedFrom, selectedTo, coverage, engaged, notEngaged]), [[day1, day1, "full", 1, 1]]);

    await owner.query(`
      INSERT INTO analytics.product_events (
        schema_version, event_id, occurred_at, received_at, source, trust_level, event_kind, page_id,
        acquisition_source, device_class, locale, subject_kind, subject_key
      )
      SELECT 1, ('10000000-0000-4000-8000-' || lpad(id::text, 12, '0'))::uuid,
        ($1::date + time '03:00') AT TIME ZONE 'UTC', statement_timestamp(), 'marketing_site', 'browser_unverified',
        'site_page_viewed', 'home', 'direct', 'desktop', 'en', 'browser', gen_random_uuid()::text
      FROM generate_series(101, 125) AS id
    `, [day3]);
    const first = await loadWebsiteDetails(range, "day", noFilters);
    const second = await loadWebsiteDetails(range, "day", { ...noFilters, page: 2 });
    assert.equal(first.matchingDays, 32);
    assert.equal(first.visitorDays.length, WEBSITE_VISITS_PAGE_SIZE);
    assert.equal(second.visitorDays.length, 32 - WEBSITE_VISITS_PAGE_SIZE);
    assert.equal(first.visitorDays[0]?.day, day3);
    assert.equal(second.visitorDays.at(-1)?.day, day0);
  } finally {
    try {
      if (seeded) {
        await owner.query("DELETE FROM analytics.product_events WHERE event_id = ANY($1::uuid[])", [fixtureEventIds]);
        await owner.query(`
          DELETE FROM analytics.product_event_coverage
          WHERE covered_from IN (
            ($1::date + time '12:00') AT TIME ZONE 'UTC',
            $2::date::timestamp AT TIME ZONE 'UTC',
            $3::date::timestamp AT TIME ZONE 'UTC'
          )
        `, [day0, day3, dates.expired_day]);
      }
    } finally {
      await owner.end();
    }
  }
});
