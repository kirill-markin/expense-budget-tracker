import assert from "node:assert/strict";
import test from "node:test";
import { compileFunction } from "node:vm";

import { createStackParser, getDebugImagesForResources, GLOBAL_OBJ, linkedErrorsIntegration, Scope, type Envelope, type Event, type Transport } from "@sentry/core";
import { nodeStackLineParser, ServerRuntimeClient } from "@sentry/core/server";

import {
  createSentryBeforeSend,
  createSentryErrorTransport,
  getSentryPageRoute,
  getSentryRouteTemplate,
  isSentryHttpMethod,
  isSentryUserId,
  parseSentryConfig,
  sanitizeStoredChatRequestEnvelope,
  type SentryArtifact,
  type SentryReleaseMetadata,
} from "./index.js";

const DSN = "https://0123456789abcdef0123456789abcdef@example.invalid/123";
const RELEASE = "0123456789abcdef0123456789abcdef01234567";
const EVENT_ID = "1234567890abcdef1234567890abcdef";
const DEBUG_ID = "12345678-abcd-1234-abcd-123456789abc";
const USER_ID = "a2345678-abcd-4321-abcd-123456789abc";
const SECRET = "private-chat-message-and-account-amount";
const METADATA = { environment: "production", release: RELEASE } as const;
const BROWSER_PATH = "/_next/static/chunks/0fzwge_p95a-r.js";
const BROWSER_FILE = `app://${BROWSER_PATH}`;
const BROWSER_URL = `https://example.invalid${BROWSER_PATH}`;
const SERVER_PATH = "server/chunks/ssr/[root-of-the-server]__1ztdawc6hdxtu._.js";
const SERVER_FILE = `app:///_next/${SERVER_PATH}`;
const SERVER_RUNTIME_PATH = `/app/apps/web/.next/${SERVER_PATH}`;
const LAMBDA_FILE = "/var/task/index.mjs";
const AUTH_PATH = "apps/auth/dist/routes/oauth.js";
const AUTH_FILE = `app:///${AUTH_PATH}`;
const AUTH_RUNTIME_PATH = `/app/${AUTH_PATH}`;
const AUTH_DEBUG_ID = "22345678-abcd-1234-abcd-123456789abc";
const ARTIFACTS = [
  { codeFile: BROWSER_FILE, aliases: [BROWSER_URL], debugId: DEBUG_ID },
  { codeFile: SERVER_FILE, aliases: [SERVER_RUNTIME_PATH], debugId: DEBUG_ID },
  { codeFile: LAMBDA_FILE },
  { codeFile: AUTH_FILE, aliases: [AUTH_RUNTIME_PATH], debugId: AUTH_DEBUG_ID },
] as const satisfies readonly SentryArtifact[];

test("configuration is opt-in, and malformed settings never appear in errors", () => {
  assert.equal(parseSentryConfig({ dsn: "", environment: SECRET, release: SECRET }), undefined);
  assert.deepEqual(parseSentryConfig({ dsn: ` ${DSN} `, release: RELEASE, environment: undefined }), {
    dsn: DSN,
    environment: "production",
    release: RELEASE,
  });
  for (const dsn of [`https://${SECRET}@example.invalid/123`, `${DSN}?${SECRET}`, `http${DSN.slice(5)}`]) {
    assert.throws(() => parseSentryConfig({ dsn, environment: undefined, release: undefined }), /^Error: Invalid Sentry DSN:/u);
  }
  assert.throws(
    () => parseSentryConfig({ dsn: DSN, environment: "production", release: `release/${SECRET}` }),
    /^Error: Invalid SENTRY_RELEASE:/u,
  );
});

test("direct policy and transport construction validate the same metadata as DSN configuration", () => {
  for (const [metadata, error] of [
    [{ environment: `env/${SECRET}`, release: RELEASE }, "SENTRY_ENVIRONMENT"],
    [{ environment: "production", release: `release/${SECRET}` }, "SENTRY_RELEASE"],
  ] as const) {
    const policy = { service: "web", metadata, artifacts: () => [] } as const;
    const invalidMetadata = new RegExp(`^Error: Invalid ${error}:`, "u");
    assert.throws(() => createSentryBeforeSend(policy), invalidMetadata);
    assert.throws(() => createSentryErrorTransport(() => assert.fail("unexpected transport creation"), policy), invalidMetadata);
  }

  const metadata = { environment: " production ", release: ` ${RELEASE} ` };
  const event = createSentryBeforeSend({ service: "web", metadata, artifacts: () => [] })({});
  assert.equal(event?.environment, "production");
  assert.equal(event?.release, RELEASE);
});

test("retains only linked exception frames and Debug IDs from the artifact inventory", () => {
  const browserFile: string = `${BROWSER_URL}?token=${SECRET}`;
  const mimicFiles = [
    `https://${SECRET}.invalid${BROWSER_PATH}`,
    "https://example.invalid/_next/static/chunks/privateacc123.js",
    `app:///_next/server/app/${SECRET}/page.js`,
    `/app/apps/auth/dist/routes/${SECRET}.js`,
  ];
  const event: Event = {
    event_id: EVENT_ID,
    message: SECRET,
    logentry: { message: SECRET, params: [SECRET] },
    timestamp: 123,
    platform: "javascript",
    level: "error",
    release: SECRET,
    environment: SECRET,
    logger: SECRET,
    server_name: SECRET,
    request: { url: `https://example.invalid/chat?${SECRET}`, headers: { authorization: SECRET }, data: SECRET },
    user: { id: SECRET, email: `${SECRET}@example.invalid` },
    transaction: SECRET,
    breadcrumbs: [{ message: SECRET, data: { body: SECRET } }],
    fingerprint: [SECRET],
    contexts: { chat: { prompt: SECRET } },
    tags: { service: SECRET, workspace: SECRET },
    extra: { queries: [SECRET] },
    exception: {
      values: [
        {
          type: SECRET,
          value: SECRET,
          module: SECRET,
          mechanism: { type: SECRET, source: "cause", exception_id: 1, parent_id: 0, data: { input: SECRET } },
          stacktrace: { frames: [{
            filename: browserFile,
            abs_path: `${BROWSER_FILE}#${SECRET}`,
            debug_id: "00000000-0000-0000-0000-000000000000",
            lineno: 1,
            colno: 710,
            in_app: true,
            function: SECRET,
            context_line: SECRET,
            pre_context: [SECRET],
            post_context: [SECRET],
            vars: { sql: SECRET },
          }, ...[
            ...mimicFiles,
            `https://example.invalid/chat/${SECRET}.js`,
            `https://example.invalid/_next/static/chunks/${SECRET}.js`,
            `app:///_next/server/chunks/../../${SECRET}.js`,
            `app:///_next/static/chunks/%2F${SECRET}.js`,
            `file:///Users/${SECRET}/index.js`,
            `data:text/javascript,${SECRET}`,
            `/var/task/index.mjs\n${SECRET}`,
          ].map((filename: string) => ({ filename }))] },
        },
        {
          type: "AggregateError",
          value: SECRET,
          mechanism: { type: "onunhandledrejection", source: SECRET, handled: false, is_exception_group: true, exception_id: 0 },
          stacktrace: { frames: [
            { filename: SERVER_FILE, abs_path: LAMBDA_FILE, lineno: 20 },
            { filename: `file://${LAMBDA_FILE}`, lineno: 8, colno: 1 },
            { filename: AUTH_RUNTIME_PATH, lineno: 22 },
          ] },
        },
      ],
    },
    debug_meta: { images: [
      { type: "sourcemap", code_file: browserFile, debug_id: "00000000-0000-0000-0000-000000000000" },
      { type: "sourcemap", code_file: SERVER_FILE, debug_id: SECRET },
      { type: "sourcemap", code_file: LAMBDA_FILE, debug_id: DEBUG_ID },
      ...mimicFiles.map((code_file: string) => ({ type: "sourcemap" as const, code_file, debug_id: DEBUG_ID })),
      { type: "sourcemap", code_file: "app:///_next/static/chunks/28ypvqndexbm_.js", debug_id: DEBUG_ID },
      { type: "sourcemap", code_file: `https://example.invalid/${SECRET}.js`, debug_id: DEBUG_ID },
    ] },
  };

  const beforeSend = createSentryBeforeSend({ service: "web", metadata: METADATA, artifacts: () => ARTIFACTS });
  const filtered = beforeSend(event);
  assert.ok(filtered);
  assert.deepEqual(beforeSend(filtered), filtered);
  const serialized: string = JSON.stringify(filtered);
  assert.doesNotMatch(serialized, new RegExp(SECRET, "u"));
  assert.deepEqual(JSON.parse(serialized), {
    event_id: EVENT_ID,
    timestamp: 123,
    platform: "javascript",
    level: "error",
    ...METADATA,
    tags: { service: "web" },
    exception: { values: [
      {
        type: "Error",
        value: "An application error occurred.",
        mechanism: { type: "generic", source: "cause", exception_id: 1, parent_id: 0 },
        stacktrace: { frames: [{
          filename: BROWSER_FILE,
          abs_path: BROWSER_FILE,
          lineno: 1,
          colno: 710,
          in_app: true,
        }] },
      },
      {
        type: "AggregateError",
        value: "Multiple errors occurred.",
        mechanism: { type: "onunhandledrejection", handled: false, is_exception_group: true, exception_id: 0 },
        stacktrace: { frames: [
          { filename: LAMBDA_FILE, lineno: 8, colno: 1 },
          { filename: AUTH_FILE, lineno: 22 },
        ] },
      },
    ] },
    debug_meta: { images: [
      { type: "sourcemap", code_file: BROWSER_FILE, debug_id: DEBUG_ID },
      { type: "sourcemap", code_file: AUTH_FILE, debug_id: AUTH_DEBUG_ID },
    ] },
  });
  assert.equal(event.exception?.values?.[0].value, SECRET);
});

test("exception copying ignores input array methods and reads public scalars once", () => {
  const values = [{ type: "TypeError", value: SECRET }];
  Object.defineProperty(values, "map", { value: () => values });
  const event: Event = { exception: { values } };
  let reads = 0;
  Object.defineProperty(event, "event_id", { get: () => ++reads === 1 ? EVENT_ID : SECRET });

  const beforeSend = createSentryBeforeSend({ service: "web", metadata: METADATA, artifacts: () => ARTIFACTS });
  const filtered = beforeSend(event);
  assert.equal(filtered?.event_id, EVENT_ID);
  assert.equal(reads, 1);
  assert.equal(filtered?.exception?.values?.[0].value, "An operation received an incompatible value.");
  assert.doesNotMatch(JSON.stringify(filtered), new RegExp(SECRET, "u"));
});

test("only registered error events retain integer HTTP statuses", () => {
  const beforeSend = createSentryBeforeSend({ service: "web", metadata: METADATA, artifacts: () => [] });
  const issue = "web.transactions.load_failed";
  for (const status of [100, 200, 599]) {
    const filtered = beforeSend({ level: "error", tags: { app_issue: issue, http_status: status } });
    assert.deepEqual(filtered?.tags, { service: "web", app_issue: issue, http_status: status });
    assert.deepEqual(filtered?.fingerprint, [issue]);
  }
  for (const status of [0, 99, 600, 503.5, Infinity, NaN, "503", SECRET]) {
    const filtered = beforeSend({ level: "error", tags: { app_issue: issue, http_status: status } });
    assert.deepEqual(filtered?.tags, { service: "web", app_issue: issue });
  }
  assert.deepEqual(beforeSend({ level: "warning", tags: { app_issue: issue, http_status: 503 } })?.tags,
    { service: "web", app_issue: issue });
  assert.deepEqual(beforeSend({ level: "error", tags: { app_issue: SECRET, http_status: 503 } })?.tags, { service: "web" });
});

test("chat request failures retain only fixed diagnostics through repeated filtering", () => {
  const policy = createSentryBeforeSend({ service: "web", metadata: METADATA, artifacts: () => ARTIFACTS });
  const requestId = "c0ffeedd-abcd-4123-8abc-0123456789ab";
  const event: Event = {
    level: "error",
    tags: {
      service: SECRET, app_issue: "web.chat.request_failed", chat_operation: "send", chat_stage: "response",
      chat_kind: "http", http_status: 503, workspace: SECRET,
    },
    extra: { request_id: requestId, response: SECRET },
    fingerprint: [SECRET],
    user: { id: USER_ID, email: SECRET },
    transaction: "/chat",
    request: { url: `https://example.invalid/${SECRET}` },
    exception: { values: [
      { type: "TypeError", value: SECRET, stacktrace: { frames: [{ filename: BROWSER_URL, lineno: 1 }] } },
      { type: SECRET, value: SECRET },
    ] },
  };
  const filtered = policy(event);
  assert.ok(filtered);
  assert.deepEqual(policy(filtered), filtered);
  assert.deepEqual(filtered.tags, {
    service: "web", app_issue: "web.chat.request_failed", chat_operation: "send", chat_stage: "response",
    chat_kind: "http", http_status: 503,
  });
  assert.deepEqual(filtered.extra, { request_id: requestId });
  assert.deepEqual(filtered.fingerprint, ["web.chat.request_failed", "send", "http"]);
  assert.deepEqual(filtered.user, { id: USER_ID });
  assert.equal(filtered.transaction, "/chat");
  assert.equal(filtered.exception?.values?.length, 1);
  assert.equal(filtered.exception?.values?.[0].value, "Chat request failed.");
  assert.equal(filtered.exception?.values?.[0].stacktrace, undefined);
  assert.doesNotMatch(JSON.stringify(filtered), new RegExp(SECRET, "u"));

  for (const tag of ["chat_operation", "chat_stage", "chat_kind"]) {
    assert.equal(policy({ ...event, tags: { ...event.tags, [tag]: SECRET } }), null);
  }
  for (const status of [0, 99, 600, 503.5, "503", SECRET]) {
    const invalid = policy({ ...event, tags: { ...event.tags, http_status: status }, extra: { request_id: SECRET } });
    assert.ok(invalid);
    assert.equal(invalid.tags?.http_status, undefined);
    assert.equal(invalid.extra, undefined);
  }
});

test("stored chat envelopes retain a release only when it matches the current build", () => {
  const previousRelease = "a".repeat(40);
  const event: Event = {
    ...METADATA,
    event_id: EVENT_ID,
    level: "error",
    tags: {
      service: "web", app_issue: "web.chat.request_failed", chat_operation: "history",
      chat_stage: "retry", chat_kind: "http", http_status: 503,
    },
    request: { url: `https://example.invalid/chat?${SECRET}`, data: SECRET },
  };
  const headers = { event_id: EVENT_ID, sent_at: "2026-01-01T00:00:00.000Z" };
  const replay = (payload: Event, metadata: SentryReleaseMetadata) =>
    sanitizeStoredChatRequestEnvelope([{ ...headers, dsn: SECRET }, [[{ type: "event" }, payload]]], metadata);
  const sanitized = replay(event, METADATA);
  assert.deepEqual(sanitized?.[0], headers);
  const payload = sanitized?.[1][0][1] as Event | undefined;
  assert.equal(payload?.release, METADATA.release);
  assert.equal(payload?.environment, METADATA.environment);
  assert.deepEqual(payload?.tags, event.tags);
  assert.doesNotMatch(JSON.stringify(sanitized), new RegExp(SECRET, "u"));

  for (const environment of [SECRET, "", undefined]) {
    assert.equal(replay({ ...event, environment }, METADATA), null);
  }
  assert.equal(replay({ ...event, tags: {} }, METADATA), null);

  for (const release of [previousRelease, `release/${SECRET}`, `${SECRET}@example.invalid`, undefined]) {
    const filtered = replay({ ...event, release }, METADATA);
    assert.ok(filtered);
    assert.equal((filtered[1][0][1] as Event).release, undefined);
    assert.doesNotMatch(JSON.stringify(filtered), new RegExp(SECRET, "u"));
  }

  const withoutBuildRelease = replay(event, { environment: METADATA.environment });
  assert.ok(withoutBuildRelease);
  assert.equal((withoutBuildRelease[1][0][1] as Event).release, undefined);

  const selfHosted = { environment: "production", release: "web@1.2.3+local" };
  const matchingLabel = replay({ ...event, ...selfHosted }, selfHosted);
  assert.equal((matchingLabel?.[1][0][1] as Event | undefined)?.release, selfHosted.release);
  for (const release of [previousRelease, "web@1.2.2+local"]) {
    const filtered = replay({ ...event, release }, selfHosted);
    assert.ok(filtered);
    assert.equal((filtered[1][0][1] as Event).release, undefined);
  }
});

test("safe descriptions and known codes survive for each exception in a chain", () => {
  const beforeSend = createSentryBeforeSend({ service: "web", metadata: METADATA, artifacts: () => [] });
  const approved = "Failed to load business account state: query returned no row";
  const filtered = beforeSend({
    exception: { values: [
      { type: "Error", value: approved, mechanism: { type: "chained", source: "errors[0]" } },
      { type: "Error", value: `${approved} ${SECRET}` },
      { type: "TypeError", value: `Cannot read properties of undefined (reading '${SECRET}')` },
      { type: "ChunkLoadError", value: `Failed to load chunk https://example.invalid/${SECRET}.js` },
      { type: "Error", value: `getaddrinfo ENOTFOUND ${SECRET}.invalid`, mechanism: { type: "chained", source: "cause" } },
      {
        type: "TypeError",
        value: SECRET,
        mechanism: { type: "auto.browser.global_handlers.onerror", data: { code: "TENANT_PRIVATE_CODE", cause: SECRET } },
      },
      { type: "AggregateError", value: SECRET },
    ] },
  });
  assert.ok(filtered);
  assert.deepEqual(beforeSend(filtered), filtered);
  assert.deepEqual(filtered.exception?.values?.map(({ value }) => value), [
    approved,
    "An application error occurred.",
    "An operation accessed a property of undefined.",
    "A JavaScript chunk failed to load.",
    "DNS lookup could not resolve a host.",
    "An operation received an incompatible value.",
    "Multiple errors occurred.",
  ]);
  assert.deepEqual(filtered.exception?.values?.[4].mechanism?.data, { code: "ENOTFOUND" });
  assert.equal(filtered.exception?.values?.[5].mechanism?.type, "auto.browser.global_handlers.onerror");
  assert.doesNotMatch(JSON.stringify(filtered), new RegExp(`${SECRET}|TENANT_PRIVATE_CODE`, "u"));
});

test("React hydration errors retain a fixed description through both envelope filters", async () => {
  const policy = { service: "web", metadata: METADATA, artifacts: () => ARTIFACTS } as const;
  const beforeSend = createSentryBeforeSend(policy);
  const sent: Envelope[] = [];
  const transport = createSentryErrorTransport((): Transport => ({
    send: async (envelope: Envelope) => {
      sent.push(envelope);
      return { statusCode: 200 };
    },
    flush: async () => true,
  }), policy)(undefined);
  const productionPrefix = "Minified React error #418; visit https://react.dev/errors/418";
  const productionSuffix = " for the full message or use the non-minified dev environment for full errors and additional helpful warnings.";
  const developmentSuffix = ` didn't match the client. As a result this tree will be regenerated on the client.\n\nhttps://react.dev/link/hydration-mismatch\n+ <span>${SECRET}</span>`;
  const cases = [
    [`${productionPrefix}?args[]=text&args[]=${productionSuffix}`, "React error #418 (hydration text mismatch)."],
    [`${productionPrefix}?args[]=HTML&args[]=${productionSuffix}`, "React error #418 (hydration HTML mismatch)."],
    [`${productionPrefix}?args[]=text&args[]=${SECRET}${productionSuffix}`, "React error #418 (hydration text mismatch)."],
    [`${productionPrefix}?args[]=text-${SECRET}&args[]=HTML${productionSuffix}`, "React error #418 (hydration mismatch)."],
    [`${productionPrefix}${productionSuffix}`, "React error #418 (hydration mismatch)."],
    [`Hydration failed because the server rendered text${developmentSuffix}`, "React error #418 (hydration text mismatch)."],
    [`Hydration failed because the server rendered HTML${developmentSuffix}`, "React error #418 (hydration HTML mismatch)."],
    [`${productionPrefix}0?args[]=text${productionSuffix}`, "An application error occurred."],
    [`${productionPrefix.replace("react.dev", "example.invalid")}?args[]=HTML${productionSuffix}`, "An application error occurred."],
  ] as const;

  for (const [value, expected] of cases) {
    const filtered = beforeSend({
      event_id: EVENT_ID,
      level: "error",
      user: { id: USER_ID, email: SECRET },
      exception: { values: [{ type: "Error", value, stacktrace: { frames: [{ filename: BROWSER_URL, lineno: 1 }] } }] },
    });
    assert.ok(filtered);
    await transport.send([{ event_id: EVENT_ID, sent_at: "2026-01-01T00:00:00.000Z" }, [[{ type: "event" }, filtered]]]);
    const envelope = sent.at(-1);
    assert.ok(envelope);
    const event = envelope[1][0][1] as Event;
    assert.equal(event.exception?.values?.[0].value, expected);
    assert.equal(event.exception?.values?.[0].stacktrace?.frames?.[0].filename, BROWSER_FILE);
    assert.deepEqual(event, filtered);
    assert.doesNotMatch(JSON.stringify(envelope), new RegExp(`https://|<span>|${SECRET}`, "u"));
  }
  assert.equal(sent.length, cases.length);
});

test("original exception code lookup follows represented own data properties without invoking accessors", () => {
  const beforeSend = createSentryBeforeSend({ service: "web", metadata: METADATA, artifacts: () => [] });
  const getUnexpectedProperty = (): never => { throw new Error("Original error accessor was invoked"); };
  const codeAccessor = Object.defineProperty(new Error(SECRET), "code", { get: getUnexpectedProperty });
  const errors = [codeAccessor];
  Object.defineProperty(errors, "1", { get: getUnexpectedProperty });
  const cause = Object.defineProperty(new AggregateError([], SECRET), "errors", { value: errors });
  const original = Object.defineProperty(new Error(SECRET, { cause }), "suppressed", { get: getUnexpectedProperty });
  const event: Event = { exception: { values: [
    { value: SECRET, mechanism: { type: "chained", source: "suppressed", exception_id: 4, parent_id: 0 } },
    { value: SECRET, mechanism: { type: "chained", source: "errors[1]", exception_id: 3, parent_id: 1 } },
    { value: SECRET, mechanism: { type: "chained", source: "errors[0]", exception_id: 2, parent_id: 1 } },
    { value: SECRET, mechanism: { type: "chained", source: "cause", exception_id: 1, parent_id: 0 } },
    { value: SECRET, mechanism: { type: "auto.core.linked_errors", exception_id: 0 } },
  ] } };
  const filtered = beforeSend(event, { originalException: original });
  assert.ok(filtered);
  assert.ok(filtered.exception?.values?.every(({ mechanism }) => mechanism?.data === undefined));
  assert.doesNotMatch(JSON.stringify(filtered), new RegExp(SECRET, "u"));
});

test("web error context keeps only an opaque user ID and registered route templates", () => {
  const beforeSend = createSentryBeforeSend({ service: "web", metadata: METADATA, artifacts: () => [] });
  const user = { id: USER_ID, username: SECRET, email: SECRET, ip_address: SECRET, extra: SECRET };
  const request = { url: `https://example.invalid/${SECRET}`, method: "PATCH", headers: { cookie: SECRET } };
  assert.equal(getSentryPageRoute("/chat"), "/chat");
  assert.equal(getSentryPageRoute("/api/chat"), undefined);
  assert.equal(getSentryRouteTemplate("/(tracker)/page"), "/");
  assert.equal(getSentryRouteTemplate("/(public)/share/monthly/[token]/page"), "/share/monthly/[token]");
  assert.equal(isSentryHttpMethod("GET"), true);
  assert.equal(isSentryHttpMethod("get"), false);
  assert.equal(isSentryUserId(USER_ID), true);

  for (const [transaction, expected] of [
    ["/chat", "/chat"],
    ["GET /(tracker)/budget/page", "GET /budget"],
    ["DELETE /api/workspaces/[workspaceId]/delete/route", "DELETE /api/workspaces/[workspaceId]/delete"],
    ["GET /share/monthly/[token]", "GET /share/monthly/[token]"],
    [`/chat?${SECRET}`, undefined],
    [`GET /chat#${SECRET}`, undefined],
    [`GET /share/monthly/${USER_ID}`, undefined],
    [`GET /api/workspaces/${SECRET}/delete`, undefined],
    ["GET /api/chat/route/route", undefined],
    ["GET  /api/chat", undefined],
    ["get /chat", undefined],
    [`${SECRET} /chat`, undefined],
  ] as const) {
    const filtered = beforeSend({ user, transaction, request });
    assert.ok(filtered);
    assert.deepEqual(beforeSend(filtered), filtered);
    assert.deepEqual(filtered.user, { id: USER_ID });
    assert.equal(filtered.transaction, expected);
    assert.equal(filtered.request, undefined);
    assert.doesNotMatch(JSON.stringify(filtered), new RegExp(SECRET, "u"));
  }

  for (const id of [
    42, SECRET, USER_ID.toUpperCase(), `${USER_ID}\n`, "00000000-0000-0000-0000-000000000000",
    "a2345678-abcd-4321-1111-123456789abc",
  ]) {
    assert.equal(beforeSend({ user: { id }, request })?.user, undefined);
  }

  const adminBeforeSend = createSentryBeforeSend({ service: "admin", metadata: METADATA, artifacts: () => [] });
  assert.equal(adminBeforeSend({ transaction: "GET /", request })?.transaction, undefined);
});

test("invalid canonical artifacts and ambiguous aliases fail closed", () => {
  for (const [artifact, error] of [
    [{ codeFile: `${BROWSER_URL}?token=${SECRET}` }, /Invalid Sentry artifact codeFile/u],
    [{ codeFile: `app:///_next/server/../${SECRET}.js` }, /Invalid Sentry artifact codeFile/u],
    [{ codeFile: `/Users/${SECRET}/index.js` }, /Invalid Sentry artifact codeFile/u],
    [{ codeFile: LAMBDA_FILE, debugId: SECRET }, /Invalid Sentry artifact debugId/u],
    [{ codeFile: AUTH_FILE, aliases: [`${BROWSER_URL}#${SECRET}`] }, /Invalid Sentry artifact alias/u],
    [{ codeFile: AUTH_FILE, aliases: [BROWSER_URL] }, /Conflicting Sentry artifact path/u],
  ] as const) {
    const beforeSend = createSentryBeforeSend({ service: "web", metadata: METADATA, artifacts: () => [ARTIFACTS[0], artifact] });
    assert.throws(() => beforeSend({ message: SECRET }), error);
  }
});

test("preserves the source-map association for a real SDK stack with distinct filename and abs_path", async () => {
  const stackParser = createStackParser(nodeStackLineParser(undefined));
  const makeError = compileFunction("return new Error(message);", ["message"], { filename: `file://${SERVER_RUNTIME_PATH}` });
  const nested: Error = Object.assign(makeError(SECRET), { code: "23505" });
  const error = new Error(SECRET, { cause: nested });
  assert.ok(nested.stack);
  const priorDebugIds = GLOBAL_OBJ._debugIds;
  GLOBAL_OBJ._debugIds = { ...priorDebugIds, [nested.stack]: DEBUG_ID };
  const sent: Envelope[] = [];
  const beforeSend = createSentryBeforeSend({ service: "web", metadata: METADATA, artifacts: () => ARTIFACTS });
  let prepared: Event | undefined;
  const client = new ServerRuntimeClient({
    dsn: DSN,
    release: RELEASE,
    transport: createSentryErrorTransport((): Transport => ({
      send: async (envelope: Envelope) => {
        sent.push(envelope);
        return { statusCode: 200 };
      },
      flush: async () => true,
    }), { service: "web", metadata: METADATA, artifacts: () => ARTIFACTS }),
    beforeSend: (event, hint) => {
      prepared = event;
      return beforeSend(event, hint);
    },
    integrations: [linkedErrorsIntegration()],
    stackParser,
    dataCollection: { userInfo: false },
  });
  client.init();
  client.addEventProcessor((event: Event) => {
    const frame = event.exception?.values?.[0].stacktrace?.frames?.at(-1);
    assert.equal(frame?.filename, SERVER_RUNTIME_PATH);
    assert.ok(frame);
    frame.abs_path = frame.filename;
    frame.filename = SERVER_FILE;
    return event;
  });

  try {
    assert.deepEqual(getDebugImagesForResources(stackParser, [`file://${SERVER_RUNTIME_PATH}`]), [
      { type: "sourcemap", code_file: `file://${SERVER_RUNTIME_PATH}`, debug_id: DEBUG_ID },
    ]);
    const scope = new Scope();
    scope.setClient(client);
    scope.setUser({ id: USER_ID, email: SECRET });
    scope.setTransactionName("DELETE /api/workspaces/[workspaceId]/delete/route");
    scope.captureException(error);
    assert.equal(await client.close(1000), true);
    assert.ok(prepared);
    const frame = prepared.exception?.values?.[0].stacktrace?.frames?.at(-1);
    assert.equal(frame?.filename, SERVER_FILE);
    assert.equal(frame?.abs_path, SERVER_RUNTIME_PATH);
    assert.deepEqual(prepared.debug_meta?.images, [{ type: "sourcemap", code_file: SERVER_RUNTIME_PATH, debug_id: DEBUG_ID }]);

    assert.equal(sent.length, 1);
    const filtered = beforeSend(prepared, { originalException: error });
    assert.ok(filtered);
    assert.deepEqual(sent[0][1][0][1], filtered);
    assert.deepEqual(beforeSend(filtered), filtered);
    assert.equal(filtered.exception?.values?.[0].value, "A database uniqueness constraint was violated.");
    assert.equal(filtered.exception?.values?.[0].mechanism?.source, "cause");
    assert.deepEqual(filtered.exception?.values?.[0].mechanism?.data, { code: "23505" });
    assert.equal(filtered.exception?.values?.[1].mechanism?.data, undefined);
    assert.deepEqual(filtered.user, { id: USER_ID });
    assert.equal(filtered.transaction, "DELETE /api/workspaces/[workspaceId]/delete");
    assert.doesNotMatch(JSON.stringify(filtered), new RegExp(SECRET, "u"));
    assert.deepEqual(filtered.exception?.values?.[0].stacktrace?.frames, [
      { filename: SERVER_FILE, abs_path: SERVER_FILE, lineno: 1, colno: 8, in_app: true },
    ]);
    assert.deepEqual(filtered.debug_meta?.images, [{ type: "sourcemap", code_file: SERVER_FILE, debug_id: DEBUG_ID }]);
  } finally {
    GLOBAL_OBJ._debugIds = priorDebugIds;
  }
});

test("message-only errors retain exact approved text and discard arbitrary text and non-error event types", () => {
  const beforeSend = createSentryBeforeSend({ service: "auth", metadata: METADATA, artifacts: () => [] });
  assert.deepEqual(JSON.parse(JSON.stringify(beforeSend({ message: SECRET, logentry: { message: SECRET, params: [SECRET] } }))), {
    ...METADATA,
    tags: { service: "auth" },
    message: "An application error occurred.",
  });
  assert.equal(beforeSend({ message: "ResizeObserver loop limit exceeded" })?.message, "ResizeObserver loop limit exceeded");
  assert.equal(beforeSend({ message: `ResizeObserver loop limit exceeded ${SECRET}` })?.message, "An application error occurred.");
  for (const type of ["transaction", "profile", "replay_event", "feedback"] as const) {
    assert.equal(beforeSend({ type, message: SECRET }), null);
  }
});

test("the SDK transport only forwards filtered errors, including errors that bypass beforeSend", async () => {
  const sent: Envelope[] = [];
  const transportFactory = (): Transport => ({
    send: async (envelope: Envelope) => {
      sent.push(envelope);
      return { statusCode: 200 };
    },
    flush: async () => true,
  });
  const unsafeBeforeSend = (event: Event): Event => event;
  assert.throws(
    () => Reflect.apply(createSentryErrorTransport, undefined, [transportFactory, unsafeBeforeSend]),
    /Unsupported Sentry service/u,
  );
  const transport = createSentryErrorTransport(transportFactory, { service: "web", metadata: METADATA, artifacts: () => [] });
  let beforeSendCalls = 0;
  const client = new ServerRuntimeClient({
    dsn: DSN,
    transport,
    beforeSend: (event) => {
      beforeSendCalls += 1;
      return event;
    },
    integrations: [],
    stackParser: () => [],
  });
  client.captureEvent({ event_id: EVENT_ID, message: SECRET, user: { email: SECRET } }, {
    attachments: [{ filename: SECRET, data: SECRET }],
  });
  client.captureEvent({
    event_id: EVENT_ID,
    user: { id: USER_ID, username: SECRET },
    transaction: "POST /api/chat",
    tags: { code: SECRET },
    exception: { values: [
      { type: "Error", value: SECRET, mechanism: { type: "chained", source: "cause", data: { code: SECRET } } },
      { type: "TypeError", value: "Failed to fetch", mechanism: { type: "auto.browser.global_handlers.onunhandledrejection" } },
    ] },
    request: { url: `https://example.invalid/chat?${SECRET}`, data: SECRET },
  }, { data: { __sentry__: true } });
  await client.sendEnvelope([{ trace: { trace_id: SECRET } }, [[
    { type: "client_report" },
    { timestamp: 123, discarded_events: [] },
  ]]]);

  assert.equal(await client.close(1000), true);
  assert.equal(beforeSendCalls, 1);
  assert.equal(sent.length, 2);
  for (const [headers, items] of sent) {
    assert.deepEqual(Object.keys(headers).sort(), ["event_id", "sent_at"]);
    assert.equal(items.length, 1);
    assert.equal(items[0][0].type, "event");
    assert.doesNotMatch(JSON.stringify(items[0][1]), new RegExp(SECRET, "u"));
  }
  const bypassedEvent = sent[1][1][0][1] as Event;
  assert.deepEqual(bypassedEvent.user, { id: USER_ID });
  assert.equal(bypassedEvent.transaction, "POST /api/chat");
  assert.deepEqual(bypassedEvent.exception?.values?.map(({ value }) => value), [
    "An application error occurred.",
    "Failed to fetch",
  ]);
});
