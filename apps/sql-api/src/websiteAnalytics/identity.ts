import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { MARKETING_ORIGIN, uuidV4, visitorConsent, type FactSubject, type VisitorConsent } from "./contracts.js";
import { parseSecretKey, type DailyHashInput } from "./edge.js";

const VISITOR_LIFETIME_MS = 90 * 24 * 60 * 60_000;
const claimsSchema = z.strictObject({ id: uuidV4, consent: visitorConsent, expiresMs: z.int().positive() });
type Claims = z.infer<typeof claimsSchema>;

const visitorMac = (key: Buffer, payload: string): Buffer =>
  createHmac("sha256", key).update(`website-visitor:v1:${MARKETING_ORIGIN}:${payload}`).digest();

export const mintVisitor = (key: Buffer, consent: VisitorConsent, nowMs: number) => {
  const claims: Claims = { id: randomUUID(), consent, expiresMs: nowMs + VISITOR_LIFETIME_MS };
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signature = visitorMac(key, payload).toString("base64url");
  return { schemaVersion: 1, visitorToken: `v1.${payload}.${signature}`, expiresAt: new Date(claims.expiresMs).toISOString() };
};

export const verifyVisitor = (key: Buffer, token: string, nowMs: number): Claims | undefined => {
  const [version, payload, signature, ...extra] = token.split(".");
  if (version !== "v1" || payload === undefined || signature === undefined || extra.length !== 0
    || !/^[A-Za-z0-9_-]{1,256}$/u.test(payload)) return undefined;

  const mac = parseSecretKey(signature);
  if (mac === undefined || !timingSafeEqual(mac, visitorMac(key, payload))) return undefined;

  const decoded: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  const claims = claimsSchema.safeParse(decoded);
  if (!claims.success || claims.data.expiresMs <= nowMs) return undefined;
  return claims.data;
};

export const dailySubject = (key: Buffer, day: string, input: DailyHashInput): FactSubject => ({
  subjectKind: "daily_hash",
  subjectDay: day,
  subjectKey: createHmac("sha256", key)
    .update(JSON.stringify(["website-daily-subject:v1", MARKETING_ORIGIN, day, input.address, input.userAgent]))
    .digest("hex"),
});
