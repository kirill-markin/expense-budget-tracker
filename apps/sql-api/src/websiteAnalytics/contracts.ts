import { createHmac } from "node:crypto";
import { z } from "zod";

export const SCHEMA_VERSION = 1;
export const MARKETING_ORIGIN = "https://nentaf.com";
export const API_DOMAIN = "api.nentaf.com";
export const CATALOG_URL = `${MARKETING_ORIGIN}/analytics-catalog.v1.json`;
export const MAX_REQUEST_BYTES = 2_048;
export const MAX_CLOCK_SKEW_MS = 5 * 60_000;
const MAX_EVENT_AGE_MS = 24 * 60 * 60_000;

const version = z.literal(SCHEMA_VERSION);
export const uuidV4 = z.uuidv4().lowercase();
const wireUuidV4 = z.uuidv4().toLowerCase();
export const pageId = z.string().max(160).regex(/^[a-z][a-z0-9_-]*(?::[a-z0-9][a-z0-9_-]*)?$/u);
export const linkId = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u);
export const locale = z.string().regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/u);
const acquisitionSource = z.enum(["direct", "search", "social", "ai_assistant", "referral", "internal", "other"]);
const deviceClass = z.enum(["desktop", "mobile", "tablet", "unknown"]);
const referrerSite = z.enum([
  "baidu", "bing", "brave", "chatgpt", "claude", "duckduckgo", "facebook", "gemini", "github", "google",
  "instagram", "linkedin", "perplexity", "reddit", "x", "yahoo", "yandex", "youtube",
]);

export const visitorConsent = z.enum(["granted", "not_required"]);
export type VisitorConsent = z.infer<typeof visitorConsent>;
export const visitorRequest = z.strictObject({ schemaVersion: version, consent: visitorConsent });

const commonEvent = {
  schemaVersion: version,
  eventId: wireUuidV4,
  occurredAt: z.iso.datetime(),
  pageId,
  visitorToken: z.string().min(1).max(512).optional(),
};
export const eventRequest = z.discriminatedUnion("name", [
  z.strictObject({
    ...commonEvent,
    name: z.literal("site_page_viewed"),
    locale,
    source: acquisitionSource,
    device: deviceClass,
    referrerSite: referrerSite.optional(),
  }),
  z.strictObject({ ...commonEvent, name: z.literal("site_page_engaged"), pageViewId: wireUuidV4.optional() }),
  z.strictObject({ ...commonEvent, name: z.literal("site_link_clicked"), pageViewId: wireUuidV4.optional(), linkId }),
]);
export type EventRequest = z.infer<typeof eventRequest>;

const canonicalTimestamp = z.iso.datetime({ precision: 3 });
const subjectDay = z.iso.date();
const factSubject = z.discriminatedUnion("subjectKind", [
  z.strictObject({ subjectKind: z.literal("browser"), subjectKey: uuidV4, subjectDay: z.null() }),
  z.strictObject({
    subjectKind: z.literal("daily_hash"),
    subjectKey: z.string().regex(/^[a-f0-9]{64}$/u),
    subjectDay,
  }),
  z.strictObject({ subjectKind: z.literal("none"), subjectKey: z.null(), subjectDay: z.null() }),
]);
export type FactSubject = z.infer<typeof factSubject>;

const commonFact = {
  schemaVersion: version,
  eventId: uuidV4,
  occurredAt: canonicalTimestamp,
  receivedAt: canonicalTimestamp,
  source: z.literal("marketing_site"),
  trustLevel: z.literal("browser_unverified"),
  pageId,
};
const noAttribution = { acquisitionSource: z.null(), referrerSite: z.null(), deviceClass: z.null(), locale: z.null() };
const factEvent = z.discriminatedUnion("eventKind", [
  z.strictObject({
    ...commonFact,
    eventKind: z.literal("site_page_viewed"),
    pageViewId: z.null(),
    linkId: z.null(),
    acquisitionSource,
    referrerSite: referrerSite.nullable(),
    deviceClass,
    locale,
  }),
  z.strictObject({
    ...commonFact, ...noAttribution,
    eventKind: z.literal("site_page_engaged"), pageViewId: uuidV4.nullable(), linkId: z.null(),
  }),
  z.strictObject({
    ...commonFact, ...noAttribution,
    eventKind: z.literal("site_link_clicked"), pageViewId: uuidV4.nullable(), linkId,
  }),
]);

export const eventTimeAllowed = (occurredMs: number, receivedMs: number): boolean =>
  occurredMs >= receivedMs - MAX_EVENT_AGE_MS && occurredMs <= receivedMs + MAX_CLOCK_SKEW_MS;

export const utcDay = (timestamp: string): string => timestamp.slice(0, 10);

export const parentAllowed = (pageViewId: string | null, eventId: string, subject: FactSubject): boolean =>
  pageViewId !== eventId && (pageViewId === null) === (subject.subjectKind === "none");

// SQS carries the complete storage fact in two parts so each discriminant can be validated independently.
export const storedFact = z.strictObject({ event: factEvent, subject: factSubject }).refine(({ event, subject }) => (
  eventTimeAllowed(Date.parse(event.occurredAt), Date.parse(event.receivedAt))
  && (event.eventKind === "site_page_viewed" || parentAllowed(event.pageViewId, event.eventId, subject))
  && (subject.subjectKind !== "daily_hash"
    || (subject.subjectDay === utcDay(event.occurredAt) && subject.subjectDay === utcDay(event.receivedAt)))
));
export type StoredFact = z.infer<typeof storedFact>;

const scopedEventId = (eventId: string, subject: FactSubject): string => {
  if (subject.subjectKind !== "daily_hash") return eventId;
  const bytes = createHmac("sha256", Buffer.from(subject.subjectKey, "hex"))
    .update(`website-daily-event:v1:${subject.subjectDay}:${eventId}`)
    .digest()
    .subarray(0, 16);
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x40, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

export const toStoredFact = (
  request: EventRequest,
  occurredAt: string,
  receivedAt: string,
  subject: FactSubject,
): StoredFact => {
  const common = {
    schemaVersion: SCHEMA_VERSION,
    eventId: scopedEventId(request.eventId, subject),
    occurredAt,
    receivedAt,
    source: "marketing_site",
    trustLevel: "browser_unverified",
    pageId: request.pageId,
  } as const;

  if (request.name === "site_page_viewed") {
    return {
      subject,
      event: {
        ...common,
        eventKind: request.name,
        pageViewId: null,
        linkId: null,
        acquisitionSource: request.source,
        referrerSite: request.referrerSite ?? null,
        deviceClass: request.device,
        locale: request.locale,
      },
    };
  }

  const event = {
    ...common,
    acquisitionSource: null,
    referrerSite: null,
    deviceClass: null,
    locale: null,
    pageViewId: request.pageViewId === undefined ? null : scopedEventId(request.pageViewId, subject),
  };
  return request.name === "site_link_clicked"
    ? { subject, event: { ...event, eventKind: request.name, linkId: request.linkId } }
    : { subject, event: { ...event, eventKind: request.name, linkId: null } };
};
