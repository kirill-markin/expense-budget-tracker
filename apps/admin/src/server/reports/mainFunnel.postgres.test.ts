import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";

import { loadMainFunnel } from "./mainFunnel";
import type { ActivitySurface } from "./usersList";

const migrationUrl = process.env.MIGRATION_DATABASE_URL ?? "";
const adminUrl = process.env.ADMIN_ANALYTICS_DATABASE_URL ?? "";
const urlsMissing = migrationUrl === "" || adminUrl === "";
const MISSING_URLS = "MIGRATION_DATABASE_URL and ADMIN_ANALYTICS_DATABASE_URL are required for the Postgres-backed main funnel test";
const HOUR_MS = 60 * 60 * 1000;

type Open = Readonly<[surface: ActivitySurface, hour: number, precision?: "day"]>;
type Fixture = Readonly<{
  person: string;
  opens: ReadonlyArray<Open>;
  messages?: ReadonlyArray<number>;
  saves?: ReadonlyArray<number>;
}>;

const FIXTURES: ReadonlyArray<Fixture> = [
  // The next-day save is both the return and the repeat save. Duplicate facts count once.
  { person: "complete", opens: [["web", 0]], messages: [1, 1, 4], saves: [2, 24, 25] },
  { person: "return-only", opens: [["web", 0], ["api", 24]], messages: [2], saves: [23.75] },
  // The exact 168-hour endpoint, untimed opens and same-day repeats are all ineligible.
  { person: "return-cutoff", opens: [["web", 0], ["mcp", 3], ["api", 24, "day"], ["web", 168]], messages: [1], saves: [2, 5, 168] },
  { person: "save-before-message", opens: [["web", 0], ["mcp", 25]], messages: [3], saves: [2, 3] },
  { person: "message-before-open", opens: [["web", 0]], messages: [-1, 0], saves: [2] },
  { person: "message-cutoff", opens: [["web", 0]], messages: [168], saves: [169] },
  { person: "save-cutoff", opens: [["web", 0]], messages: [1], saves: [168] },
  // Their window closes later than the initial as-of time. The later save is inside it.
  { person: "in-progress", opens: [["web", 2]], messages: [3], saves: [167.75, 169.5] },
  { person: "next-cohort", opens: [["web", 24]], messages: [25], saves: [26] },
  { person: "legacy-open", opens: [["mcp", -72, "day"], ["web", 0], ["web", 24]], messages: [1], saves: [2] },
  { person: "untimed-web", opens: [["web", 0, "day"]], messages: [1], saves: [2] },
  { person: "unorderable-surface", opens: [["api", 0, "day"], ["web", 1]], messages: [2], saves: [3] },
  { person: "other-surface-first", opens: [["mcp", 0], ["web", 1]], messages: [2], saves: [3] },
  { person: "web-first", opens: [["web", 0], ["mcp", 1]], messages: [1.5], saves: [3] },
  { person: "pre-coverage", opens: [["web", -72]], messages: [-71], saves: [-70] },
  { person: "admin", opens: [["web", 0]], messages: [1], saves: [2] },
  { person: "excluded", opens: [["web", 0]], messages: [1], saves: [2] },
  { person: "local", opens: [["web", 0]] },
];

test(
  "admin_analytics counts the covered, ordered new-user funnel over exact UTC windows",
  { skip: urlsMissing && process.env.CI !== "true" ? MISSING_URLS : false },
  async (): Promise<void> => {
    if (urlsMissing) throw new Error(`${MISSING_URLS}. CI=true forbids skipping this test.`);

    const prefix = `main-funnel-${randomUUID()}-`;
    const adminDatabase = new URL(adminUrl);
    adminDatabase.searchParams.set("options", "-c timezone=America/New_York");
    process.env.DATABASE_URL = adminDatabase.toString();
    process.env.ADMIN_AUTH_MODE = "none";
    process.env.ADMIN_ORIGIN = "http://127.0.0.1:3001";
    process.env.ADMIN_EMAILS = `${prefix}admin@example.invalid`;
    process.env.ANALYTICS_EXCLUDED_EMAILS = `${prefix}excluded@example.invalid`;

    const ownerPool = new pg.Pool({ connectionString: migrationUrl });
    const userIds = FIXTURES.filter(({ person }) => person !== "local").map(({ person }) => prefix + person);
    let localOpenAt: Date | undefined;
    try {
      const { rows: [coverage] } = await ownerPool.query<{ recording_started_at: Date }>(
        "SELECT recording_started_at FROM analytics.user_activity_coverage",
      );
      assert.ok(coverage, "Migration 0098 must supply a recording start");
      const recordingStartedAt = coverage.recording_started_at;
      const coverageMidnight = Date.parse(`${recordingStartedAt.toISOString().slice(0, 10)}T00:00:00Z`);
      // Future fixtures leave the shared migration boundary and other reports' real cohorts intact.
      const time = (hours: number): Date => new Date(coverageMidnight + (48 + hours) * HOUR_MS);
      const day = (hours: number): string => time(hours).toISOString().slice(0, 10);
      const insertOpen = async (userId: string, [surface, hour, precision]: Open): Promise<void> => {
        const recordedAt = precision === "day" ? null : time(hour);
        await ownerPool.query(
          "INSERT INTO analytics.user_open_days (user_id, activity_date, surface, recorded_at) VALUES ($1, $2, $3, $4)",
          [userId, day(hour), surface, recordedAt],
        );
        if (userId === "local" && recordedAt !== null) localOpenAt = recordedAt;
      };
      for (const { person, opens, messages = [], saves = [] } of FIXTURES) {
        const userId = person === "local" ? person : prefix + person;
        if (person !== "local") {
          const email = `${userId}@example.invalid`;
          await ownerPool.query(
            "INSERT INTO public.users (user_id, email, email_verified, cognito_status, cognito_enabled) VALUES ($1, $2, true, 'CONFIRMED', true)",
            [userId, person === "admin" ? email.toUpperCase() : email],
          );
        }
        for (const open of opens) await insertOpen(userId, open);
        for (const [event, hours] of [["chat_message_sent", messages], ["ledger_transaction_saved", saves]] as const) {
          for (const hour of hours) {
            await ownerPool.query(
              "INSERT INTO analytics.user_activity_events (user_id, event_name, occurred_at) VALUES ($1, $2, $3)",
              [userId, event, time(hour)],
            );
          }
        }
      }
      await ownerPool.query("INSERT INTO analytics.user_track_days (user_id, activity_date) VALUES ($1, $2)", [
        prefix + "return-cutoff", day(24),
      ]);

      const cohort = { from: day(0), to: day(0) };
      const counts = { opened: 9, messaged: 7, saved: 5, returned: 2, savedAgain: 1 };
      assert.deepEqual(await loadMainFunnel(cohort, time(1.5)), {
        status: "ready", coverage: "full", recordingStartedAt,
        counts: { opened: 8, messaged: 4, saved: 0, returned: 0, savedAgain: 0 }, openWindows: 8,
      });
      assert.deepEqual(await loadMainFunnel(cohort, time(168)), {
        status: "ready", coverage: "full", recordingStartedAt, counts, openWindows: 1,
      });
      assert.deepEqual(await loadMainFunnel(cohort, time(192)), {
        status: "ready", coverage: "full", recordingStartedAt,
        counts: { ...counts, returned: 3, savedAgain: 2 }, openWindows: 0,
      });
      assert.deepEqual(await loadMainFunnel({ from: day(24), to: day(24) }, time(192)), {
        status: "ready", coverage: "full", recordingStartedAt,
        counts: { opened: 1, messaged: 1, saved: 1, returned: 0, savedAgain: 0 }, openWindows: 0,
      });
      assert.deepEqual(await loadMainFunnel({ from: day(-72), to: day(0) }, time(192)), {
        status: "ready", coverage: "partial", recordingStartedAt,
        counts: { ...counts, returned: 3, savedAgain: 2 }, openWindows: 0,
      });
      assert.deepEqual(await loadMainFunnel({ from: day(-72), to: day(-72) }, time(192)), {
        status: "no_coverage", recordingStartedAt,
      });
      assert.deepEqual(await loadMainFunnel({ from: day(48), to: day(48) }, time(192)), {
        status: "ready", coverage: "full", recordingStartedAt,
        counts: { opened: 0, messaged: 0, saved: 0, returned: 0, savedAgain: 0 }, openWindows: 0,
      });
    } finally {
      try {
        if (localOpenAt !== undefined) {
          await ownerPool.query("DELETE FROM analytics.user_open_days WHERE user_id = 'local' AND surface = 'web' AND recorded_at = $1", [localOpenAt]);
        }
        await ownerPool.query("DELETE FROM public.users WHERE user_id = ANY($1::text[])", [userIds]);
      } finally {
        await ownerPool.end();
      }
    }
  },
);
