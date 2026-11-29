import assert from "node:assert/strict";
import test from "node:test";
import { compileFunction } from "node:vm";

import { createStackParser, getDebugImagesForResources, GLOBAL_OBJ, type Envelope, type Event, type Transport } from "@sentry/core";
import { nodeStackLineParser, ServerRuntimeClient } from "@sentry/core/server";

import { createSentryBeforeSend, createSentryErrorTransport, parseSentryConfig, type SentryArtifact } from "./index.js";

const DSN = "https://0123456789abcdef0123456789abcdef@example.invalid/123";
const RELEASE = "0123456789abcdef0123456789abcdef01234567";
const EVENT_ID = "1234567890abcdef1234567890abcdef";
const DEBUG_ID = "12345678-abcd-1234-abcd-123456789abc";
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
    user: { email: `${SECRET}@example.invalid` },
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
        value: "Error details withheld",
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
        value: "Error details withheld",
        mechanism: { type: "generic", handled: false, is_exception_group: true, exception_id: 0 },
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
  assert.equal(filtered?.exception?.values?.[0].value, "Error details withheld");
  assert.doesNotMatch(JSON.stringify(filtered), new RegExp(SECRET, "u"));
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
  const error: Error = makeError(SECRET);
  assert.ok(error.stack);
  const priorDebugIds = GLOBAL_OBJ._debugIds;
  GLOBAL_OBJ._debugIds = { ...priorDebugIds, [error.stack]: DEBUG_ID };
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
    beforeSend: (event) => {
      prepared = event;
      return beforeSend(event);
    },
    integrations: [],
    stackParser,
  });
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
    client.captureException(error);
    assert.equal(await client.close(1000), true);
    assert.ok(prepared);
    const frame = prepared.exception?.values?.[0].stacktrace?.frames?.at(-1);
    assert.equal(frame?.filename, SERVER_FILE);
    assert.equal(frame?.abs_path, SERVER_RUNTIME_PATH);
    assert.deepEqual(prepared.debug_meta?.images, [{ type: "sourcemap", code_file: SERVER_RUNTIME_PATH, debug_id: DEBUG_ID }]);

    assert.equal(sent.length, 1);
    const filtered = beforeSend(prepared);
    assert.ok(filtered);
    assert.deepEqual(sent[0][1][0][1], filtered);
    assert.deepEqual(filtered.exception?.values?.[0].stacktrace?.frames, [
      { filename: SERVER_FILE, abs_path: SERVER_FILE, lineno: 1, colno: 8, in_app: true },
    ]);
    assert.deepEqual(filtered.debug_meta?.images, [{ type: "sourcemap", code_file: SERVER_FILE, debug_id: DEBUG_ID }]);
  } finally {
    GLOBAL_OBJ._debugIds = priorDebugIds;
  }
});

test("message-only errors use a constant and non-error event types are discarded", () => {
  const beforeSend = createSentryBeforeSend({ service: "auth", metadata: METADATA, artifacts: () => [] });
  assert.deepEqual(JSON.parse(JSON.stringify(beforeSend({ message: SECRET }))), {
    ...METADATA,
    tags: { service: "auth" },
    message: "Error details withheld",
  });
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
  const transport = createSentryErrorTransport(transportFactory, { service: "api", metadata: METADATA, artifacts: () => [] });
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
    exception: { values: [{ type: "TypeError", value: SECRET }] },
    request: { data: SECRET },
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
});
