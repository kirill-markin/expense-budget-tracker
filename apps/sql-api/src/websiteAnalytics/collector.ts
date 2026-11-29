import { EDGE_PROOF_HEADER, type PolicyRules } from "@expense-budget-tracker/agent-shared/website-analytics-policy";
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { createCatalogLoader, isRegisteredEvent } from "./catalog.js";
import {
  API_DOMAIN, MARKETING_ORIGIN, MAX_REQUEST_BYTES, eventRequest, eventTimeAllowed, parentAllowed,
  toStoredFact, utcDay, visitorRequest, type EventRequest, type FactSubject, type StoredFact,
} from "./contracts.js";
import {
  dailyHashInput, edgeProofMatches, parseSecretKey, permitsIdentity, privacyOptOut,
  requestHeaders, resolveVisitorPolicy, singleHeader, type VisitorPolicy,
} from "./edge.js";
import { dailySubject, mintVisitor, verifyVisitor } from "./identity.js";

const errorStatuses = {
  origin_not_allowed: 403,
  untrusted_edge: 403,
  privacy_opt_out: 403,
  consent_required: 403,
  cookieless_unavailable: 403,
  invalid_visitor_token: 403,
  route_not_found: 404,
  invalid_request: 400,
  payload_too_large: 413,
  unsupported_media_type: 415,
  event_time_invalid: 422,
  event_scope_invalid: 422,
  unregistered_event: 422,
  analytics_disabled: 503,
  catalog_unavailable: 503,
  publisher_unavailable: 503,
  collector_unavailable: 503,
} as const;
export type CollectorError = keyof typeof errorStatuses;
export type CollectorOutcome = Readonly<{ outcome: "accepted" } | { outcome: "rejected"; code: CollectorError }>;

type CollectorRuntime = Readonly<{
  allowEdgePeer: (address: string) => boolean;
  getEdgeProof: () => Promise<Buffer>;
  rules: PolicyRules;
  getVisitorKey: () => Promise<Buffer>;
  getDailyHashKey: (day: string) => Promise<Buffer | undefined>;
  publish: (fact: StoredFact) => Promise<void>;
}>;
type CollectorDependencies = Readonly<{
  loadRuntime: () => CollectorRuntime | undefined;
  fetchCatalog: typeof fetch;
  now: () => number;
  recordOutcome: (outcome: CollectorOutcome) => void;
}>;

const jsonResponse = (statusCode: number, originAllowed: boolean, body: string): APIGatewayProxyResult => ({
  statusCode,
  headers: {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    Vary: "Origin",
    ...(originAllowed ? { "Access-Control-Allow-Origin": MARKETING_ORIGIN } : {}),
  },
  body,
});

const preflightResponse = (method: string): APIGatewayProxyResult => ({
  statusCode: 204,
  headers: {
    "Cache-Control": "no-store",
    Vary: "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
    "Access-Control-Allow-Origin": MARKETING_ORIGIN,
    "Access-Control-Allow-Methods": method,
    "Access-Control-Allow-Headers": "Content-Type",
  },
  body: "",
});

const parseJson = (body: string): unknown => {
  try {
    return JSON.parse(body);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

type HeaderReader = ReturnType<typeof requestHeaders>;
const aggregateSubject = { subjectKind: "none", subjectKey: null, subjectDay: null } as const;

const resolveSubject = async (
  request: EventRequest,
  policy: VisitorPolicy,
  headers: HeaderReader,
  runtime: CollectorRuntime,
  nowMs: number,
  occurredAt: string,
  receivedAt: string,
  isCurrentDay: (day: string) => boolean,
): Promise<FactSubject | CollectorError> => {
  if (request.visitorToken !== undefined) {
    const claims = verifyVisitor(await runtime.getVisitorKey(), request.visitorToken, nowMs);
    if (claims === undefined) return "invalid_visitor_token";
    if (!permitsIdentity(claims.consent, policy)) return "consent_required";
    return { subjectKind: "browser", subjectKey: claims.id, subjectDay: null };
  }

  if (policy.cookielessMode === "aggregate") return aggregateSubject;
  if (policy.cookielessMode === "off") return "cookieless_unavailable";

  const day = utcDay(receivedAt);
  if (day !== utcDay(occurredAt)) return "event_time_invalid";
  const input = dailyHashInput(headers);
  if (input === undefined) return "cookieless_unavailable";
  const key = await runtime.getDailyHashKey(day);
  return key === undefined || !isCurrentDay(day) ? "event_time_invalid" : dailySubject(key, day, input);
};

export const createCollector = (dependencies: CollectorDependencies) => {
  const loadCatalog = createCatalogLoader(dependencies.fetchCatalog, dependencies.now);
  const isCurrentDay = (day: string): boolean => day === utcDay(new Date(dependencies.now()).toISOString());

  return async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
    const headers = requestHeaders(event);
    const originAllowed = singleHeader(headers, "origin") === MARKETING_ORIGIN;
    const reject = (code: CollectorError): APIGatewayProxyResult => {
      dependencies.recordOutcome({ outcome: "rejected", code });
      return jsonResponse(errorStatuses[code], originAllowed, JSON.stringify({ code }));
    };

    if (!originAllowed) return reject("origin_not_allowed");
    if (event.requestContext.domainName !== API_DOMAIN) return reject("untrusted_edge");

    try {
      const runtime = dependencies.loadRuntime();
      if (runtime === undefined) return reject("analytics_disabled");

      // API Gateway supplies the immediate peer. The zone must overwrite the proof header.
      const peer = event.requestContext.identity.sourceIp;
      const proofHeader = singleHeader(headers, EDGE_PROOF_HEADER);
      const proof = proofHeader === undefined ? undefined : parseSecretKey(proofHeader);
      if (!runtime.allowEdgePeer(peer) || proof === undefined || !edgeProofMatches(proof, await runtime.getEdgeProof())) {
        return reject("untrusted_edge");
      }

      const visitorRoute = event.resource === "/visitor";
      if (!visitorRoute && event.resource !== "/events") return reject("route_not_found");
      if (event.queryStringParameters !== null || event.multiValueQueryStringParameters !== null
        || headers("cookie").length !== 0 || headers("authorization").length !== 0) return reject("invalid_request");
      if (privacyOptOut(headers)) return reject("privacy_opt_out");

      const method = event.httpMethod;
      if (method === "OPTIONS") {
        const requestedMethod = singleHeader(headers, "access-control-request-method");
        const requestedHeaders = headers("access-control-request-headers");
        if ((requestedMethod !== "POST" && !(visitorRoute && requestedMethod === "GET"))
          || (requestedHeaders.length !== 0 && (requestedHeaders.length !== 1 || requestedHeaders[0]?.toLowerCase() !== "content-type"))) {
          return reject("invalid_request");
        }
        return preflightResponse(requestedMethod);
      }

      const policy = resolveVisitorPolicy(headers, runtime.rules);
      if (visitorRoute && method === "GET") {
        if (event.body !== null || event.isBase64Encoded) return reject("invalid_request");
        return jsonResponse(200, true, JSON.stringify(policy));
      }
      if (method !== "POST") return reject("route_not_found");

      const contentType = singleHeader(headers, "content-type");
      if (contentType === undefined || !/^application\/json(?:;\s*charset=utf-8)?$/iu.test(contentType)) {
        return reject("unsupported_media_type");
      }
      if (event.body === null || event.isBase64Encoded) return reject("invalid_request");
      if (Buffer.byteLength(event.body) > MAX_REQUEST_BYTES) return reject("payload_too_large");

      const body = parseJson(event.body);
      const nowMs = dependencies.now();
      if (visitorRoute) {
        const visitor = visitorRequest.safeParse(body);
        if (!visitor.success) return reject("invalid_request");
        if (!permitsIdentity(visitor.data.consent, policy)) return reject("consent_required");
        const identity = mintVisitor(await runtime.getVisitorKey(), visitor.data.consent, nowMs);
        return jsonResponse(200, true, JSON.stringify(identity));
      }

      const parsed = eventRequest.safeParse(body);
      if (!parsed.success) return reject("invalid_request");
      const request = parsed.data;
      const occurredMs = Date.parse(request.occurredAt);
      if (!eventTimeAllowed(occurredMs, nowMs)) return reject("event_time_invalid");
      const occurredAt = new Date(occurredMs).toISOString();
      const receivedAt = new Date(nowMs).toISOString();

      const eligibleSubject = await resolveSubject(request, policy, headers, runtime, nowMs, occurredAt, receivedAt, isCurrentDay);
      if (typeof eligibleSubject === "string") return reject(eligibleSubject);
      // The producer omits the parent when a view has not been acknowledged or the binding changes.
      const subject = request.name !== "site_page_viewed" && request.pageViewId === undefined
        ? aggregateSubject
        : eligibleSubject;
      if (request.name !== "site_page_viewed" && !parentAllowed(request.pageViewId ?? null, request.eventId, subject)) {
        return reject("event_scope_invalid");
      }

      try {
        if (!isRegisteredEvent(await loadCatalog(), request)) return reject("unregistered_event");
      } catch {
        return reject("catalog_unavailable");
      }

      if (eligibleSubject.subjectKind === "daily_hash" && !isCurrentDay(eligibleSubject.subjectDay)) {
        return reject("event_time_invalid");
      }
      try {
        await runtime.publish(toStoredFact(request, occurredAt, receivedAt, subject));
      } catch {
        return reject("publisher_unavailable");
      }

      dependencies.recordOutcome({ outcome: "accepted" });
      return jsonResponse(202, true, "");
    } catch {
      return reject("collector_unavailable");
    }
  };
};
