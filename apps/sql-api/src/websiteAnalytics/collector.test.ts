import { EDGE_PROOF_HEADER, parseVisitorPolicyRules, type PolicyRules } from "@expense-budget-tracker/agent-shared/website-analytics-policy";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { handler as deployedCollector } from "../website-analytics-collector-handler.js";
import { createEvent } from "../handlerTestUtils.js";
import { createCollector, type CollectorError, type CollectorOutcome } from "./collector.js";
import { API_DOMAIN, CATALOG_URL, MARKETING_ORIGIN, storedFact, type StoredFact } from "./contracts.js";
import { trustedEdgePeer } from "./edge.js";

const now = Date.parse("2026-11-29T12:00:00.000Z");
const EDGE_PEER = "192.0.2.31";
const EDGE_PROOF = Buffer.alloc(32, 1);
const VISITOR_KEY = Buffer.alloc(32, 2);
const DAILY_KEY = Buffer.alloc(32, 3);
const emptyLists = { consentExempt: "", dailyHash: "", aggregate: "" };
const configuredRules = parseVisitorPolicyRules(undefined, { consentExempt: "US", dailyHash: "GB", aggregate: "CA" });
const flashcardsRules = parseVisitorPolicyRules("flashcards", emptyLists);
const catalog = {
  schemaVersion: 1,
  pages: [
    { id: "home", kind: "home", locales: ["en", "es"] },
    { id: "blog:first", kind: "blog_article", locales: ["en"] },
  ],
  links: [{ id: "app_entry", pageIds: ["home"] }],
};

const request = (
  httpMethod: string,
  resource: string,
  body: unknown,
  headers: APIGatewayProxyEvent["headers"],
  peer: string,
): APIGatewayProxyEvent => {
  const event = createEvent({
    httpMethod, resource,
    path: `/analytics${resource}`,
    body: body === undefined ? null : JSON.stringify(body),
    headers: {
      Origin: MARKETING_ORIGIN,
      [EDGE_PROOF_HEADER]: EDGE_PROOF.toString("base64url"),
      "Content-Type": "application/json",
      "CF-IPCountry": "CA",
      "CF-Connecting-IP": "2001:db8::10",
      "User-Agent": "Synthetic browser",
      ...headers,
    },
  });
  return {
    ...event,
    requestContext: {
      ...event.requestContext,
      domainName: API_DOMAIN,
      identity: { ...event.requestContext.identity, sourceIp: peer },
    },
  };
};

const pageView = (occurredMs: number) => ({
  schemaVersion: 1, eventId: randomUUID(), name: "site_page_viewed", occurredAt: new Date(occurredMs).toISOString(),
  pageId: "home", locale: "en", source: "search", referrerSite: "google", device: "desktop",
});

const postEvent = (body: unknown, headers: APIGatewayProxyEvent["headers"]): APIGatewayProxyEvent =>
  request("POST", "/events", body, headers, EDGE_PEER);

const assertError = (result: APIGatewayProxyResult, statusCode: number, code: CollectorError): void => {
  assert.equal(result.statusCode, statusCode);
  assert.deepEqual(JSON.parse(result.body), { code });
  assert.equal(result.headers?.["Cache-Control"], "no-store");
  assert.equal(result.headers?.["Access-Control-Allow-Credentials"], undefined);
};

const setup = (rules: PolicyRules) => {
  const messages: StoredFact[] = [];
  const outcomes: CollectorOutcome[] = [];
  const state = { now, enabled: true, catalogsRead: 0, proofReads: 0, dailyKeyReads: 0 };
  const dailyKeyDays: string[] = [];
  const adapters: {
    fetch: () => Promise<Response>;
    publish: (fact: StoredFact) => Promise<void>;
    getDailyHashKey: () => Promise<Buffer | undefined>;
  } = {
    fetch: async () => Response.json(catalog),
    publish: async (fact) => { messages.push(storedFact.parse(JSON.parse(JSON.stringify(fact)))); },
    getDailyHashKey: async () => DAILY_KEY,
  };
  const runtime = {
    allowEdgePeer: trustedEdgePeer(["192.0.2.0/24", "2001:db8:1::/48"]),
    getEdgeProof: async () => { state.proofReads++; return EDGE_PROOF; },
    rules,
    getVisitorKey: async () => VISITOR_KEY,
    getDailyHashKey: (day: string) => {
      state.dailyKeyReads++;
      dailyKeyDays.push(day);
      return adapters.getDailyHashKey();
    },
    publish: (fact: StoredFact) => adapters.publish(fact),
  };
  const collect = createCollector({
    loadRuntime: () => state.enabled ? runtime : undefined,
    now: () => state.now,
    async fetchCatalog(url, init) {
      assert.equal(url, CATALOG_URL);
      assert.equal(init?.redirect, "error");
      assert.equal(init?.credentials, "omit");
      assert.ok(init?.signal);
      state.catalogsRead++;
      return adapters.fetch();
    },
    recordOutcome: (outcome) => { outcomes.push(outcome); },
  });
  return { collect, state, messages, outcomes, adapters, dailyKeyDays };
};

test("the collector is dormant by default and verifies canonical origin and the Cloudflare peer and proof", async () => {
  const { collect, state, messages } = setup(configuredRules);
  const view = pageView(now);
  const authorized = postEvent(view, {});
  const enabledSetting = process.env.ANALYTICS_ENABLED;
  delete process.env.ANALYTICS_ENABLED;
  try {
    assertError(await deployedCollector(authorized), 503, "analytics_disabled");
  } finally {
    if (enabledSetting !== undefined) process.env.ANALYTICS_ENABLED = enabledSetting;
  }
  state.enabled = false;
  assertError(await collect(authorized), 503, "analytics_disabled");
  state.enabled = true;

  const wrongOrigin = await collect(postEvent(view, { Origin: "https://www.nentaf.com" }));
  assertError(wrongOrigin, 403, "origin_not_allowed");
  assert.equal(wrongOrigin.headers?.["Access-Control-Allow-Origin"], undefined);
  assertError(await collect({ ...authorized, requestContext: { ...authorized.requestContext, domainName: "execute-api.example" } }),
    403, "untrusted_edge");
  assertError(await collect(request("POST", "/events", view, { "x-forwarded-for": EDGE_PEER }, "203.0.113.7")), 403, "untrusted_edge");
  assertError(await collect(postEvent(view, { [EDGE_PROOF_HEADER]: undefined })), 403, "untrusted_edge");
  assertError(await collect({ ...authorized, multiValueHeaders: { [EDGE_PROOF_HEADER]: ["spoofed", EDGE_PROOF.toString("base64url")] } }),
    403, "untrusted_edge");
  assert.equal(state.proofReads, 0);
  assertError(await collect(postEvent(view, { [EDGE_PROOF_HEADER]: Buffer.alloc(32, 4).toString("base64url") })), 403, "untrusted_edge");
  assert.equal(state.catalogsRead, 0);
  assert.equal(messages.length, 0);

  const preflight = await collect(request("OPTIONS", "/events", undefined, {
    "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type",
  }, "2001:db8:1::c1"));
  assert.equal(preflight.statusCode, 204);
  assert.equal(preflight.headers?.["Access-Control-Allow-Origin"], MARKETING_ORIGIN);
  assert.equal(preflight.headers?.["Access-Control-Allow-Methods"], "POST");
  assert.equal(preflight.headers?.["Access-Control-Allow-Credentials"], undefined);
  assert.equal(preflight.headers?.["Cache-Control"], "no-store");
});

test("privacy signals block every operation and cookieless policy requires recognized edge-derived country", async () => {
  const { collect, state } = setup(configuredRules);
  const getPolicy = (headers: APIGatewayProxyEvent["headers"]) => collect(request("GET", "/visitor", undefined, headers, EDGE_PEER));
  for (const country of [undefined, "XX", "T1", "ZZ", "ca", "CA, US", "FR"]) {
    const region = { "CF-IPCountry": country, "x-country": "US" };
    assert.deepEqual(JSON.parse((await getPolicy(region)).body), { schemaVersion: 1, consentRequired: true, cookielessMode: "off" });
    assertError(await collect(postEvent(pageView(now), region)), 403, "cookieless_unavailable");
  }
  assert.deepEqual(JSON.parse((await getPolicy({ "CF-IPCountry": "GB", "CF-Connecting-IP": "bad" })).body),
    { schemaVersion: 1, consentRequired: true, cookielessMode: "off" });
  assert.deepEqual(JSON.parse((await getPolicy({})).body), { schemaVersion: 1, consentRequired: true, cookielessMode: "aggregate" });
  assert.deepEqual(JSON.parse((await getPolicy({ "CF-IPCountry": "US" })).body),
    { schemaVersion: 1, consentRequired: false, cookielessMode: "off" });
  for (const headers of [{ "Sec-GPC": "1" }, { DNT: "1" }, { DNT: "0, 1" }]) {
    assertError(await getPolicy(headers), 403, "privacy_opt_out");
    assertError(await collect(request("POST", "/visitor", { schemaVersion: 1, consent: "granted" }, headers, EDGE_PEER)),
      403, "privacy_opt_out");
    assertError(await collect(postEvent(pageView(now), headers)), 403, "privacy_opt_out");
  }
  assert.equal(state.catalogsRead, 0);
});

test("visitor policy defaults to configured and rejects unknown modes and conflicting country lists", () => {
  const configured = { mode: "configured", consentExempt: new Set<string>(), dailyHash: new Set<string>(), aggregate: new Set<string>() };
  for (const mode of [undefined, "", "configured"]) {
    assert.deepEqual(parseVisitorPolicyRules(mode, emptyLists), configured);
  }
  for (const mode of ["unknown", "Flashcards", " flashcards "]) {
    assert.throws(() => parseVisitorPolicyRules(mode, emptyLists), /must be configured or flashcards/u);
  }
  for (const key of ["consentExempt", "dailyHash", "aggregate"]) {
    assert.throws(() => parseVisitorPolicyRules("flashcards", { ...emptyLists, [key]: "US" }), /requires empty country allowlists/u);
  }
  assert.throws(() => parseVisitorPolicyRules(undefined, { ...emptyLists, consentExempt: "ZZ" }), /ISO 3166-1/u);
  assert.throws(() => parseVisitorPolicyRules("configured", { ...emptyLists, dailyHash: "US, GB", aggregate: "GB" }), /disjoint/u);
});

test("Flashcards policy requires consent in the same jurisdictions and when edge country is unresolved", async () => {
  const { collect } = setup(flashcardsRules);
  const requiredCountries = (
    "AT BE BG CY CZ DE DK EE ES FI FR GR HR HU IE IS IT LI LT LU LV MT NL NO PL PT RO SE SI SK GB AX GF GP MQ MF RE YT"
  ).split(" ");
  const getPolicy = (country: string | undefined) => request("GET", "/visitor", undefined, { "CF-IPCountry": country }, EDGE_PEER);
  const required = { schemaVersion: 1, consentRequired: true, cookielessMode: "daily_hash" };
  for (const country of [...requiredCountries, undefined, "XX", "T1", "ZZ", "XK", "us", " US", "US, GB"]) {
    const result = await collect(getPolicy(country));
    assert.equal(result.statusCode, 200, `Edge country ${country}`);
    assert.deepEqual(JSON.parse(result.body), required, `Edge country ${country}`);
  }
  const repeatedCountry = { ...getPolicy("US"), multiValueHeaders: { "CF-IPCountry": ["US", "US"] } };
  assert.deepEqual(JSON.parse((await collect(repeatedCountry)).body), required);
  for (const country of ["CA", "CH", "GI", "US", "JP"]) {
    assert.deepEqual(JSON.parse((await collect(getPolicy(country))).body), { ...required, consentRequired: false }, country);
  }
});

test("Flashcards persistent identity works independently of cookieless inputs", async () => {
  const { collect, state, messages } = setup(flashcardsRules);
  const region = { "CF-IPCountry": "US", "CF-Connecting-IP": undefined, "User-Agent": undefined };
  const required = { ...region, "CF-IPCountry": "AX" };
  const mint = (consent: string, headers: APIGatewayProxyEvent["headers"]) =>
    collect(request("POST", "/visitor", { schemaVersion: 1, consent }, headers, EDGE_PEER));

  assert.deepEqual(JSON.parse((await collect(request("GET", "/visitor", undefined, region, EDGE_PEER))).body),
    { schemaVersion: 1, consentRequired: false, cookielessMode: "off" });
  const automatic = await mint("not_required", region);
  assert.equal(automatic.statusCode, 200);
  const view = { ...pageView(now), visitorToken: JSON.parse(automatic.body).visitorToken };
  assert.equal((await collect(postEvent(view, region))).statusCode, 202);
  assert.equal(messages[0]?.subject.subjectKind, "browser");
  assertError(await collect(postEvent(view, required)), 403, "consent_required");
  assertError(await mint("not_required", required), 403, "consent_required");
  assertError(await mint("denied", required), 400, "invalid_request");
  const granted = await mint("granted", required);
  assert.equal(granted.statusCode, 200);
  assert.equal((await collect(postEvent({ ...pageView(now), visitorToken: JSON.parse(granted.body).visitorToken }, required))).statusCode, 202);
  assert.equal(messages[1]?.subject.subjectKind, "browser");
  assert.equal(state.dailyKeyReads, 0);
});

test("Flashcards cookieless events need trusted IP and user agent and honor privacy opt-outs", async () => {
  const { collect, state, messages } = setup(flashcardsRules);
  const view = pageView(now);
  for (const headers of [
    { "CF-Connecting-IP": undefined, "x-forwarded-for": "2001:db8::10" },
    { "CF-Connecting-IP": "2001:db8::10, 203.0.113.70" },
    { "User-Agent": undefined }, { "User-Agent": "  " },
    { "User-Agent": "bad\tvalue" }, { "User-Agent": "é".repeat(513) },
  ]) {
    assert.deepEqual(JSON.parse((await collect(request("GET", "/visitor", undefined, headers, EDGE_PEER))).body),
      { schemaVersion: 1, consentRequired: false, cookielessMode: "off" });
    assertError(await collect(postEvent(view, headers)), 403, "cookieless_unavailable");
  }
  assertError(await collect({ ...postEvent(view, {}), multiValueHeaders: { "User-Agent": ["one", "two"] } }),
    403, "cookieless_unavailable");
  assertError(await collect(request("POST", "/events", view, {}, "203.0.113.7")), 403, "untrusted_edge");
  assertError(await collect(postEvent(view, { [EDGE_PROOF_HEADER]: undefined })), 403, "untrusted_edge");
  for (const headers of [{ "Sec-GPC": "1" }, { DNT: "1" }]) {
    assertError(await collect(request("GET", "/visitor", undefined, headers, EDGE_PEER)), 403, "privacy_opt_out");
    assertError(await collect(request("POST", "/visitor", { schemaVersion: 1, consent: "granted" }, headers, EDGE_PEER)),
      403, "privacy_opt_out");
    assertError(await collect(postEvent(view, headers)), 403, "privacy_opt_out");
  }
  assertError(await collect(postEvent({ ...view, visitorToken: "invalid" }, {})), 403, "invalid_visitor_token");
  assert.equal(state.dailyKeyReads, 0);
  assert.equal(messages.length, 0);

  for (const country of ["GB", "US", undefined]) {
    assert.equal((await collect(postEvent(pageView(now), { "CF-IPCountry": country }))).statusCode, 202);
  }
  assert.equal(state.dailyKeyReads, 3);
  assert.equal(messages[0]?.subject.subjectKind, "daily_hash");
  assert.equal(messages[0]?.subject.subjectDay, "2026-11-29");
  assert.deepEqual(messages.map(({ subject }) => subject), Array(3).fill(messages[0]?.subject));
});

test("visitor provenance is signed, expires and is checked against the current country", async () => {
  const { collect, state, messages } = setup(configuredRules);
  const mint = (consent: string, country: string) =>
    collect(request("POST", "/visitor", { schemaVersion: 1, consent }, { "CF-IPCountry": country }, EDGE_PEER));

  assertError(await mint("not_required", "XX"), 403, "consent_required");
  const automatic = await mint("not_required", "US");
  assert.equal(automatic.statusCode, 200);
  const automaticIdentity = JSON.parse(automatic.body);
  assert.equal(automaticIdentity.schemaVersion, 1);
  assert.ok(Date.parse(automaticIdentity.expiresAt) > now);
  const visitorToken = String(automaticIdentity.visitorToken);
  const view = { ...pageView(now), visitorToken };
  assert.equal((await collect(postEvent(view, { "CF-IPCountry": "US" }))).statusCode, 202);
  assert.equal(messages[0]?.subject.subjectKind, "browser");
  assert.equal(messages[0]?.event.trustLevel, "browser_unverified");
  assert.ok(!JSON.stringify(messages).includes(visitorToken));
  assertError(await collect(postEvent(view, {})), 403, "consent_required");

  const granted = await mint("granted", "XX");
  assert.equal(granted.statusCode, 200);
  const explicit = JSON.parse(granted.body);
  const explicitView = { ...pageView(now), visitorToken: String(explicit.visitorToken) };
  assert.equal((await collect(postEvent(explicitView, { "CF-IPCountry": "XX" }))).statusCode, 202);
  const click = {
    schemaVersion: 1, eventId: randomUUID(), occurredAt: explicitView.occurredAt,
    name: "site_link_clicked", pageId: explicitView.pageId, linkId: "app_entry", visitorToken: explicitView.visitorToken,
  };
  assert.equal((await collect(postEvent(click, { "CF-IPCountry": "XX" }))).statusCode, 202);
  assert.deepEqual(messages[2]?.subject, { subjectKind: "none", subjectKey: null, subjectDay: null });
  assert.equal(messages[2]?.event.pageViewId, null);
  const [version, payload, mac] = visitorToken.split(".");
  assert.ok(version && payload && mac);
  const changed = JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString()), consent: "granted" });
  assertError(await collect(postEvent({ ...view, visitorToken: `${version}.${Buffer.from(changed).toString("base64url")}.${mac}` }, {})),
    403, "invalid_visitor_token");
  state.now = Date.parse(explicit.expiresAt);
  assertError(await collect(postEvent({ ...explicitView, occurredAt: new Date(state.now).toISOString() }, {})), 403, "invalid_visitor_token");
  assert.equal(messages.length, 3);
});

test("strict event schemas, registered page and link scopes and byte limits stop invalid facts before enqueue", async () => {
  const { collect, state, messages, outcomes } = setup(configuredRules);
  const view = pageView(now);
  const base = { schemaVersion: 1, eventId: randomUUID(), occurredAt: view.occurredAt, pageId: view.pageId };
  const click = { ...base, name: "site_link_clicked", linkId: "app_entry" };
  for (const event of [
    [view], { ...view, visitorIp: "203.0.113.70" }, { ...view, trustLevel: "confirmed_automation" },
    { ...view, referrerSite: "https://example.test" }, { ...view, eventId: "not-a-uuid" },
    { ...view, occurredAt: "2026-02-30T12:00:00.000Z" }, { ...view, pageViewId: randomUUID() },
    { ...click, source: "direct" }, { ...click, locale: "en" }, { ...base, name: "site_link_clicked" },
  ]) assertError(await collect(postEvent(event, {})), 400, "invalid_request");
  assertError(await collect(postEvent({ ...view, raw: "🙂".repeat(512) }, {})), 413, "payload_too_large");
  assertError(await collect(postEvent(view, { Authorization: "secret" })), 400, "invalid_request");
  assertError(await collect(postEvent(view, { "content-type": "text/plain", "Content-Type": undefined })), 415, "unsupported_media_type");
  assertError(await collect(postEvent(pageView(now + 301_000), {})), 422, "event_time_invalid");
  assert.equal(state.catalogsRead, 0);

  for (const event of [{ ...view, pageId: "missing" }, { ...view, locale: "fr" }, { ...click, pageId: "blog:first" }]) {
    assertError(await collect(postEvent(event, {})), 422, "unregistered_event");
  }
  assertError(await collect(postEvent({ ...click, pageViewId: view.eventId }, {})), 422, "event_scope_invalid");
  assert.equal(state.catalogsRead, 1);
  assert.equal(messages.length, 0);
  const accepted = await collect(postEvent({ ...click, eventId: click.eventId.toUpperCase() }, {}));
  assert.equal(accepted.statusCode, 202);
  assert.equal(accepted.body, "");
  assert.equal(accepted.headers?.["Access-Control-Allow-Origin"], MARKETING_ORIGIN);
  assert.deepEqual(messages[0]?.subject, { subjectKind: "none", subjectKey: null, subjectDay: null });
  assert.equal(messages[0]?.event.pageViewId, null);
  assert.equal(messages[0]?.event.acquisitionSource, null);
  assert.equal(messages[0]?.event.linkId, "app_entry");
  assert.equal(messages[0]?.event.eventId, click.eventId);
  assert.deepEqual(outcomes.at(-1), { outcome: "accepted" });
});

test("daily facts use the trusted receipt day and keep the same subject for linked facts within that day", async () => {
  const { collect, state, messages, dailyKeyDays } = setup(configuredRules);
  const region = { "CF-IPCountry": "GB" };
  const view = pageView(now);
  const read = {
    schemaVersion: 1, eventId: randomUUID(), occurredAt: view.occurredAt, name: "site_page_engaged", pageId: view.pageId,
    pageViewId: view.eventId,
  };
  assert.equal((await collect(postEvent(view, region))).statusCode, 202);
  assert.equal((await collect(postEvent(read, { ...region, "CF-Connecting-IP": "2001:0db8:0000:0000:0000:0000:0000:0010" }))).statusCode, 202);
  assert.deepEqual(messages[0]?.subject, messages[1]?.subject);
  assert.equal(messages[1]?.subject.subjectDay, "2026-11-29");
  assert.equal(messages[1]?.event.pageViewId, messages[0]?.event.eventId);
  assert.notEqual(messages[0]?.event.eventId, view.eventId);
  assert.equal(messages[1]?.event.referrerSite, null);
  assert.equal((await collect(postEvent(view, region))).statusCode, 202);
  assert.equal(messages[2]?.event.eventId, messages[0]?.event.eventId);
  assert.equal((await collect(postEvent({ ...read, eventId: randomUUID(), pageViewId: undefined }, region))).statusCode, 202);
  assert.deepEqual(messages[3]?.subject, { subjectKind: "none", subjectKey: null, subjectDay: null });
  assert.equal(messages[3]?.event.pageViewId, null);
  assertError(await collect(postEvent({ ...read, pageViewId: read.eventId }, region)), 422, "event_scope_invalid");
  assertError(await collect(postEvent(view, { ...region, "CF-Connecting-IP": undefined, "x-forwarded-for": "203.0.113.70" })),
    403, "cookieless_unavailable");
  state.now = Date.parse("2026-11-30T00:00:01.000Z");
  assertError(await collect(postEvent(pageView(state.now - 2_000), region)), 422, "event_time_invalid");
  const nextView = { ...view, occurredAt: new Date(state.now).toISOString() };
  assert.equal((await collect(postEvent(nextView, region))).statusCode, 202);
  assert.equal((await collect(postEvent({ ...read, occurredAt: nextView.occurredAt }, region))).statusCode, 202);
  assert.notEqual(messages[4]?.subject.subjectKey, messages[0]?.subject.subjectKey);
  assert.notEqual(messages[4]?.event.eventId, messages[0]?.event.eventId);
  assert.equal(messages[5]?.event.pageViewId, messages[4]?.event.eventId);
  assert.deepEqual(dailyKeyDays, [...Array<string>(5).fill("2026-11-29"), "2026-11-30", "2026-11-30"]);
  assert.ok(!JSON.stringify(messages).includes("Synthetic browser"));
  assert.ok(!JSON.stringify(messages).includes("2001:db8::10"));
});

test("daily facts are refused when key retrieval or catalog loading crosses midnight", async () => {
  const midnight = Date.parse("2026-11-30T00:00:00.000Z");
  for (const boundary of ["key", "catalog"] as const) {
    const { collect, state, messages, adapters, dailyKeyDays } = setup(configuredRules);
    state.now = midnight - 1;
    if (boundary === "key") adapters.getDailyHashKey = async () => { state.now = midnight; return DAILY_KEY; };
    if (boundary === "catalog") adapters.fetch = async () => { state.now = midnight; return Response.json(catalog); };
    assertError(await collect(postEvent(pageView(state.now), { "CF-IPCountry": "GB" })), 422, "event_time_invalid");
    assert.deepEqual(dailyKeyDays, ["2026-11-29"]);
    assert.equal(messages.length, 0);
  }
});

test("catalog failure is closed after cache expiry and publisher failure never acknowledges an event", async () => {
  const { collect, state, messages, adapters, outcomes } = setup(configuredRules);
  const expectUnavailable = async () => {
    assertError(await collect(postEvent(pageView(state.now), {})), 503, "catalog_unavailable");
  };
  assert.equal((await collect(postEvent(pageView(state.now), {}))).statusCode, 202);
  state.now += 60_000;

  adapters.fetch = async () => new Response("a".repeat(1_048_577), { headers: { "content-type": "application/json" } });
  await expectUnavailable();
  adapters.fetch = async () => Response.json({ ...catalog, pages: [...catalog.pages, catalog.pages[0]] });
  await expectUnavailable();
  adapters.fetch = async () => Response.json({ ...catalog, links: [{ id: "app_entry", pageIds: ["missing"] }] });
  await expectUnavailable();
  adapters.fetch = async () => Response.redirect("https://example.test");
  await expectUnavailable();
  assert.equal(messages.length, 1);

  adapters.fetch = async () => Response.json(catalog);
  adapters.publish = async () => { throw new Error("do not expose this message"); };
  assertError(await collect(postEvent(pageView(state.now), {})), 503, "publisher_unavailable");
  assert.equal(messages.length, 1);
  assert.deepEqual(outcomes.at(-1), { outcome: "rejected", code: "publisher_unavailable" });
});
