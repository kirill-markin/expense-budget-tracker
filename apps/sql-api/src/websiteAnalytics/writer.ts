import type { SQSBatchResponse, SQSEvent } from "aws-lambda";
import type { Pool } from "pg";
import { MAX_CLOCK_SKEW_MS, MAX_REQUEST_BYTES, storedFact, type StoredFact } from "./contracts.js";

export const insertFact = async (db: Pick<Pool, "query">, { event, subject }: StoredFact): Promise<void> => {
  await db.query(`INSERT INTO analytics.product_events (
    schema_version, event_id, occurred_at, received_at, source, trust_level, event_kind, page_id, page_view_id,
    link_id, acquisition_source, referrer_site, device_class, locale, subject_kind, subject_key, subject_day
  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
  ON CONFLICT DO NOTHING`, [
    event.schemaVersion, event.eventId, event.occurredAt, event.receivedAt, event.source, event.trustLevel,
    event.eventKind, event.pageId, event.pageViewId, event.linkId, event.acquisitionSource, event.referrerSite,
    event.deviceClass, event.locale, subject.subjectKind, subject.subjectKey, subject.subjectDay,
  ]);
};

const parseFact = (body: string, nowMs: number): StoredFact | undefined => {
  if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const fact = storedFact.safeParse(value);
  if (!fact.success || Math.max(Date.parse(fact.data.event.occurredAt), Date.parse(fact.data.event.receivedAt))
    > nowMs + MAX_CLOCK_SKEW_MS) return undefined;
  return fact.data;
};

export type WriterOutcome = Readonly<{ accepted: number; invalid: number; writeFailed: number }>;
type WriterDependencies = Readonly<{
  getDatabase: () => Promise<Pick<Pool, "query">>;
  now: () => number;
  recordOutcome: (outcome: WriterOutcome) => void;
}>;

export const createWriter = (dependencies: WriterDependencies) =>
  async (event: SQSEvent): Promise<SQSBatchResponse> => {
    const batchItemFailures: SQSBatchResponse["batchItemFailures"] = [];
    const nowMs = dependencies.now();
    let database: ReturnType<WriterDependencies["getDatabase"]> | undefined;
    let accepted = 0;
    let invalid = 0;
    let writeFailed = 0;

    for (const record of event.Records) {
      const fact = parseFact(record.body, nowMs);
      if (fact === undefined) {
        invalid += 1;
        batchItemFailures.push({ itemIdentifier: record.messageId });
        continue;
      }
      try {
        database ??= dependencies.getDatabase();
        await insertFact(await database, fact);
        accepted += 1;
      } catch {
        writeFailed += 1;
        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
    }

    dependencies.recordOutcome({ accepted, invalid, writeFailed });
    return { batchItemFailures };
  };

export const purgeExpiredFacts = async (db: Pick<Pool, "query">): Promise<number> => {
  const result = await db.query<{ purged: number }>("SELECT analytics.purge_expired_product_events() AS purged");
  const purged = result.rows[0]?.purged;
  if (result.rows.length !== 1 || purged === undefined || !Number.isInteger(purged) || purged < 0 || purged > 1_000) {
    throw new Error("Website analytics purge must return a count between 0 and 1000");
  }
  return purged;
};
