import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { SQSRecord } from "aws-lambda";
import pg from "pg";
import { createWriter, purgeExpiredFacts, type WriterOutcome } from "./websiteAnalytics/writer.js";

const migrationDatabaseUrl = process.env.MIGRATION_DATABASE_URL ?? "";
const adminDatabaseUrl = process.env.ADMIN_ANALYTICS_DATABASE_URL ?? "";
const writerDatabaseUrl = process.env.PRODUCT_EVENTS_WRITER_DATABASE_URL ?? "";
const retentionDatabaseUrl = process.env.PRODUCT_EVENTS_RETENTION_DATABASE_URL ?? "";
const databaseUrlsMissing = [migrationDatabaseUrl, adminDatabaseUrl, writerDatabaseUrl, retentionDatabaseUrl].includes("");
const MISSING_DATABASE_URLS_MESSAGE =
  "Product events integration requires MIGRATION_DATABASE_URL, ADMIN_ANALYTICS_DATABASE_URL, " +
  "PRODUCT_EVENTS_WRITER_DATABASE_URL and PRODUCT_EVENTS_RETENTION_DATABASE_URL";
const postgresTestSkip = databaseUrlsMissing && process.env.CI !== "true" ? MISSING_DATABASE_URLS_MESSAGE : false;

const INSERT_EVENT_SQL = `INSERT INTO analytics.product_events (
  schema_version, event_id, occurred_at, received_at, source, trust_level, event_kind, page_id, page_view_id,
  link_id, acquisition_source, referrer_site, device_class, locale, subject_kind, subject_key, subject_day
) VALUES (1, $1, $2, $3, 'marketing_site', 'browser_unverified', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
ON CONFLICT DO NOTHING`;
const PURGE_SQL = "SELECT analytics.purge_expired_product_events() AS purged";
const REPORT_COVERAGE_SQL = "SELECT covered_from, covered_until FROM analytics.product_event_report_coverage ORDER BY covered_from";

const failsWithCode = (code: string): ((error: unknown) => boolean) =>
  (error: unknown): boolean => error instanceof pg.DatabaseError && error.code === code;

type ProductEvent = Readonly<{
  eventId: string;
  occurredAt: string;
  receivedAt: string;
  eventKind: string;
  pageId: string;
  pageViewId: string | null;
  linkId: string | null;
  acquisitionSource: string | null;
  referrerSite: string | null;
  deviceClass: string | null;
  locale: string | null;
  subjectKind: string;
  subjectKey: string | null;
  subjectDay: string | null;
}>;

const eventParameters = (event: ProductEvent): (string | null)[] => [
  event.eventId, event.occurredAt, event.receivedAt, event.eventKind, event.pageId, event.pageViewId,
  event.linkId, event.acquisitionSource, event.referrerSite, event.deviceClass, event.locale,
  event.subjectKind, event.subjectKey, event.subjectDay,
];

const insertEvent = (writer: pg.Pool, event: ProductEvent): Promise<pg.QueryResult> =>
  writer.query(INSERT_EVENT_SQL, eventParameters(event));

const queueRecord = ({ subjectKind, subjectKey, subjectDay, ...event }: ProductEvent): SQSRecord => ({
  messageId: randomUUID(),
  receiptHandle: "synthetic-receipt",
  body: JSON.stringify({
    event: { ...event, schemaVersion: 1, source: "marketing_site", trustLevel: "browser_unverified" },
    subject: { subjectKind, subjectKey, subjectDay },
  }),
  attributes: { ApproximateReceiveCount: "1", SentTimestamp: "0", SenderId: "test", ApproximateFirstReceiveTimestamp: "0" },
  messageAttributes: {},
  md5OfBody: "",
  eventSource: "aws:sqs",
  eventSourceARN: "arn:aws:sqs:us-east-1:123456789012:analytics-test",
  awsRegion: "us-east-1",
});

test("the product events roles enforce append-only ingestion, private reporting and bounded retention", {
  skip: postgresTestSkip,
}, async (): Promise<void> => {
  if (databaseUrlsMissing) {
    throw new Error(`${MISSING_DATABASE_URLS_MESSAGE}; CI=true forbids skipping this test`);
  }

  const owner = new pg.Pool({ connectionString: migrationDatabaseUrl, max: 1 });
  const writer = new pg.Pool({ connectionString: writerDatabaseUrl, max: 1 });
  const retention = new pg.Pool({ connectionString: retentionDatabaseUrl, max: 1 });
  const admin = new pg.Pool({ connectionString: adminDatabaseUrl, max: 1 });
  const pageId = `blog:${randomUUID()}`;
  const now = new Date().toISOString();
  const browserView: ProductEvent = {
    eventId: randomUUID(), occurredAt: now, receivedAt: now, eventKind: "site_page_viewed", pageId,
    pageViewId: null, linkId: null, acquisitionSource: "search", referrerSite: "google", deviceClass: "desktop",
    locale: "en", subjectKind: "browser", subjectKey: randomUUID(), subjectDay: null,
  };
  const engagement: ProductEvent = {
    ...browserView, eventId: randomUUID(), eventKind: "site_page_engaged", pageViewId: browserView.eventId,
    acquisitionSource: null, referrerSite: null, deviceClass: null, locale: null,
  };
  const dailyView: ProductEvent = {
    ...browserView, eventId: randomUUID(), subjectKind: "daily_hash", subjectKey: "a".repeat(64),
    subjectDay: now.slice(0, 10),
  };
  const unlinkedClick: ProductEvent = {
    ...engagement, eventId: randomUUID(), eventKind: "site_link_clicked", linkId: "app_entry",
    pageViewId: null, subjectKind: "none", subjectKey: null,
  };

  try {
    const outcomes: WriterOutcome[] = [];
    const writeBatch = createWriter({
      getDatabase: async () => writer,
      now: Date.now,
      recordOutcome: (outcome) => { outcomes.push(outcome); },
    });
    // A queue can deliver engagement before its parent view.
    const firstBatch = [engagement, browserView, dailyView, unlinkedClick].map(queueRecord);
    const invalid = queueRecord({ ...dailyView, subjectDay: "2000-01-01" });
    const spoofed = queueRecord({ ...browserView, deviceClass: "raw-user-agent" });
    const duplicateRead = queueRecord({ ...engagement, eventId: randomUUID() });
    assert.deepEqual(await writeBatch({ Records: [firstBatch[0], invalid, ...firstBatch.slice(1), spoofed] }), {
      batchItemFailures: [{ itemIdentifier: invalid.messageId }, { itemIdentifier: spoofed.messageId }],
    });
    assert.deepEqual(await writeBatch({ Records: [...firstBatch, duplicateRead] }), { batchItemFailures: [] });
    assert.deepEqual(outcomes, [
      { accepted: 4, invalid: 2, writeFailed: 0 },
      { accepted: 5, invalid: 0, writeFailed: 0 },
    ]);
    const deniedWriteBatch = createWriter({
      getDatabase: async () => retention,
      now: Date.now,
      recordOutcome: (outcome) => { outcomes.push(outcome); },
    });
    assert.deepEqual(await deniedWriteBatch({ Records: [firstBatch[0]] }), {
      batchItemFailures: [{ itemIdentifier: firstBatch[0].messageId }],
    });
    assert.deepEqual(outcomes.at(-1), { accepted: 0, invalid: 0, writeFailed: 1 });

    const future = new Date(Date.parse(now) + 24 * 60 * 60_000).toISOString();
    for (const [event, reason] of [
      [{ ...browserView, pageId: "https://nentaf.com" }, "raw page URL"],
      [{ ...browserView, referrerSite: "https://example.org" }, "raw referrer URL"],
      [{ ...browserView, occurredAt: "infinity" }, "unbounded occurrence time"],
      [{ ...browserView, occurredAt: new Date(Date.parse(now) + 6 * 60_000).toISOString() }, "future event beyond clock tolerance"],
      [{ ...browserView, occurredAt: future, receivedAt: future }, "future occurrence and receipt agree"],
      [{ ...browserView, deviceClass: null }, "missing page-view dimensions"],
      [{ ...engagement, pageViewId: null }, "missing identified parent"],
      [{ ...unlinkedClick, pageViewId: browserView.eventId }, "linked aggregate event"],
      [{ ...unlinkedClick, linkId: null }, "missing click target"],
      [{ ...unlinkedClick, subjectKey: browserView.subjectKey }, "aggregate subject key"],
      [{ ...dailyView, subjectDay: "2000-01-01" }, "hash outside its UTC event day"],
      [{ ...dailyView, subjectKey: browserView.subjectKey }, "browser key used as a hash"],
    ] as const) {
      await assert.rejects(insertEvent(writer, { ...event, eventId: randomUUID() }), failsWithCode("23514"), reason);
    }

    for (const sql of [
      "SELECT event_id FROM analytics.product_events", "UPDATE analytics.product_events SET link_id = NULL",
      "DELETE FROM analytics.product_events", REPORT_COVERAGE_SQL, PURGE_SQL,
      "SELECT * FROM analytics.user_open_days", "SELECT * FROM public.ledger_entries",
      "SET ROLE product_events_retention",
    ]) {
      await assert.rejects(writer.query(sql), failsWithCode("42501"), sql);
    }
    await assert.rejects(writer.query(`${INSERT_EVENT_SQL} RETURNING event_id`, eventParameters(browserView)), failsWithCode("42501"));
    for (const sql of [
      "SELECT event_id FROM analytics.product_events", "DELETE FROM analytics.product_events",
      "SELECT * FROM public.ledger_entries", "SET ROLE product_events_writer",
    ]) {
      await assert.rejects(retention.query(sql), failsWithCode("42501"), sql);
    }
    await assert.rejects(insertEvent(retention, browserView), failsWithCode("42501"));

    const report = await admin.query<{ event_id: string; event_kind: string; page_view_id: string | null }>(
      "SELECT event_id, event_kind, page_view_id FROM analytics.product_events WHERE page_id = $1",
      [pageId],
    );
    assert.deepEqual(new Set(report.rows.map((row) => row.event_id)), new Set([
      browserView.eventId, engagement.eventId, dailyView.eventId, unlinkedClick.eventId,
    ]));
    for (const sql of ["SELECT received_at FROM analytics.product_events", "SELECT * FROM analytics.product_event_coverage"]) {
      await assert.rejects(admin.query(sql), failsWithCode("42501"), sql);
    }
    const adminClient = await admin.connect();
    try {
      await adminClient.query("BEGIN READ WRITE");
      await assert.rejects(adminClient.query(PURGE_SQL), failsWithCode("42501"));
      await adminClient.query("ROLLBACK");
      await adminClient.query("BEGIN READ WRITE");
      await assert.rejects(adminClient.query("DELETE FROM analytics.product_events"), failsWithCode("42501"));
    } finally {
      await adminClient.query("ROLLBACK");
      adminClient.release();
    }

    // Effective privilege checks count grants through PUBLIC and inherited roles, even without schema USAGE.
    const exposedRoles = await owner.query(
      `SELECT rolname FROM pg_roles
       WHERE rolname IN ('app', 'auth_service', 'worker', 'api_sql_reader', 'api_sql_executor', 'admin_reader')
         AND (has_any_column_privilege(oid, 'analytics.product_events', 'SELECT, INSERT, UPDATE, REFERENCES')
           OR has_table_privilege(oid, 'analytics.product_events', 'DELETE, TRUNCATE, TRIGGER, MAINTAIN')
           OR has_table_privilege(oid, 'analytics.product_event_coverage', 'SELECT, INSERT, UPDATE, DELETE')
           OR has_table_privilege(oid, 'analytics.product_event_report_coverage', 'SELECT')
           OR has_function_privilege(oid, 'analytics.product_events_retained_from()', 'EXECUTE')
           OR has_function_privilege(oid, 'analytics.purge_expired_product_events()', 'EXECUTE'))`,
    );
    assert.deepEqual(exposedRoles.rows, []);
    const inheritedRoles = await owner.query(
      `SELECT member::regrole::text FROM pg_auth_members
       WHERE roleid IN ('product_events_writer'::regrole, 'product_events_retention'::regrole, 'admin_analytics'::regrole)
         AND (inherit_option OR set_option)`,
    );
    assert.deepEqual(inheritedRoles.rows, []);

    const coverage = await owner.connect();
    try {
      await coverage.query("BEGIN");
      await coverage.query("DELETE FROM analytics.product_event_coverage");
      await coverage.query("SET LOCAL ROLE admin_analytics");
      assert.deepEqual((await coverage.query(REPORT_COVERAGE_SQL)).rows, []);
      await coverage.query("RESET ROLE");
      await coverage.query(`INSERT INTO analytics.product_event_coverage VALUES
        (now() - interval '100 days', now() - interval '2 days'), (now() - interval '1 day', NULL)`);
      await coverage.query("SET LOCAL ROLE admin_analytics");
      const bounds = await coverage.query<{ covered_from: Date; covered_until: Date; age_seconds: number }>(
        `SELECT covered_from, covered_until, extract(epoch FROM (statement_timestamp() - covered_from))::INTEGER AS age_seconds
         FROM analytics.product_event_report_coverage ORDER BY covered_from`,
      );
      assert.equal(bounds.rows.length, 2);
      const [first, second] = bounds.rows;
      assert.ok(first && second);
      assert.equal(first.age_seconds, 90 * 24 * 60 * 60);
      assert.ok(first.covered_until < second.covered_from);
      assert.ok(second.covered_until > second.covered_from);
    } finally {
      await coverage.query("ROLLBACK");
      coverage.release();
    }

    const purge = await owner.connect();
    try {
      await purge.query("BEGIN");
      await purge.query(
        `INSERT INTO analytics.product_events (
          schema_version, event_id, occurred_at, received_at, source, trust_level, event_kind, page_id,
          acquisition_source, device_class, locale, subject_kind
        ) SELECT 1, gen_random_uuid(), now() - interval '91 days', now() - interval '91 days',
            'marketing_site', 'browser_unverified', 'site_page_viewed', $1, 'direct', 'unknown', 'en', 'none'
          FROM generate_series(1, 1001)`,
        [pageId],
      );
      await purge.query("SET LOCAL ROLE product_events_retention");
      for (const purged of [1000, 1, 0]) {
        assert.equal(await purgeExpiredFacts(purge), purged);
      }
      await purge.query("RESET ROLE");
      const survivors = await purge.query<{ event_id: string }>(
        "SELECT event_id FROM analytics.product_events WHERE page_id = $1", [pageId],
      );
      assert.deepEqual(new Set(survivors.rows.map((row) => row.event_id)), new Set([
        browserView.eventId, engagement.eventId, dailyView.eventId, unlinkedClick.eventId,
      ]));
    } finally {
      await purge.query("ROLLBACK");
      purge.release();
    }
  } finally {
    try {
      await owner.query("DELETE FROM analytics.product_events WHERE page_id = $1", [pageId]);
    } finally {
      await Promise.all([owner.end(), writer.end(), retention.end(), admin.end()]);
    }
  }
});
