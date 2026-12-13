import assert from "node:assert/strict";
import test from "node:test";
import { compileFunction } from "node:vm";

import { createStackParser, dedupeIntegration, linkedErrorsIntegration, withScope, type Envelope, type Event, type Transport } from "@sentry/core";
import { nodeStackLineParser, ServerRuntimeClient } from "@sentry/core/server";

import { captureLoggedError, captureLoggedWarning, createSentryBeforeSend, createSentryErrorTransport, type SentryEventPolicyOptions } from "./index.js";

const DSN = "https://0123456789abcdef0123456789abcdef@example.invalid/123";
const SECRET = "private-account-amount";
const RUNTIME_FILE = "/app/deploy/budget.js";
const CODE_FILE = "app:///deploy/budget.js";
const DEBUG_ID = "12345678-abcd-1234-abcd-123456789abc";
const WARNING = "web.budget.recovery_degraded";
const ERROR = "web.budget.operation_failed";
const POLICY: SentryEventPolicyOptions = {
  service: "web",
  metadata: { environment: "test", release: "build-42" },
  artifacts: () => [{ codeFile: CODE_FILE, aliases: [RUNTIME_FILE], debugId: DEBUG_ID }],
};

test("scoped capture reconstructs issue metadata at both SDK privacy passes", async () => {
  const makeError = compileFunction("return new TypeError(message);", ["message"], { filename: `file://${RUNTIME_FILE}` });
  const sent: Envelope[] = [];
  const prepared: Event[] = [];
  const beforeSend = createSentryBeforeSend(POLICY);
  const client = new ServerRuntimeClient({
    dsn: DSN,
    stackParser: createStackParser(nodeStackLineParser(undefined)),
    integrations: [dedupeIntegration()],
    beforeSend: (event, hint) => {
      const filtered = beforeSend(event, hint);
      if (filtered) prepared.push(structuredClone(filtered));
      return filtered;
    },
    transport: createSentryErrorTransport((): Transport => ({
      send: async (envelope) => {
        sent.push(envelope);
        return { statusCode: 200 };
      },
      flush: async () => true,
    }), POLICY),
  });
  client.on("beforeSendEvent", (event) => {
    event.message = SECRET;
    event.fingerprint = [SECRET];
    event.tags = { ...event.tags, extra: SECRET };
  });

  await withScope(async (scope) => {
    scope.setClient(client);
    client.init();
    try {
      captureLoggedWarning({ issue: WARNING, error: null });
      captureLoggedWarning({ issue: WARNING, error: Object.assign(makeError(SECRET), { code: "ETIMEDOUT" }) });
      captureLoggedError({ issue: ERROR, error: makeError(SECRET), status: 502 });
      captureLoggedError({ issue: "web.api.unexpected", error: makeError(SECRET) });
      const stackless = new Error(SECRET);
      delete stackless.stack;
      captureLoggedError({ issue: ERROR, error: stackless });
      Reflect.apply(captureLoggedWarning, undefined, [{ issue: `web.budget.${SECRET}`, error: null }]);
      scope.captureEvent({ level: "error", message: SECRET });
    } finally {
      assert.equal(await client.close(1000), true);
    }
  });

  assert.equal(prepared.length, 6);
  assert.deepEqual(sent.map((envelope) => envelope[1][0][1]), prepared);
  assert.ok(!JSON.stringify(sent).includes(SECRET));

  const [warning, warningWithStack, error, otherIssue, stacklessError, ordinary] = prepared;
  for (const event of [warning, warningWithStack]) {
    assert.equal(event.level, "warning");
    assert.equal(event.message, WARNING);
    assert.deepEqual(event.tags, { service: "web", app_issue: WARNING });
    assert.deepEqual(event.fingerprint, [WARNING]);
  }
  assert.equal(warning.exception, undefined);
  for (const [event, description] of [
    [warningWithStack, "A network operation timed out."],
    [error, "An operation received an incompatible value."],
    [otherIssue, "An operation received an incompatible value."],
  ] as const) {
    assert.deepEqual(event.exception?.values?.[0].stacktrace?.frames, [
      { filename: CODE_FILE, abs_path: undefined, lineno: 1, colno: 8, in_app: true },
    ]);
    assert.equal(event.exception?.values?.[0].value, description);
    assert.deepEqual(event.debug_meta?.images, [{ type: "sourcemap", code_file: CODE_FILE, debug_id: DEBUG_ID }]);
    assert.equal(event.release, POLICY.metadata.release);
  }
  assert.deepEqual(warningWithStack.exception?.values?.[0].mechanism?.data, { code: "ETIMEDOUT" });
  assert.equal(error.level, "error");
  assert.deepEqual(error.tags, { service: "web", app_issue: ERROR, http_status: 502 });
  assert.deepEqual(error.fingerprint, ["{{ default }}", ERROR]);
  assert.deepEqual(otherIssue.fingerprint, ["{{ default }}", "web.api.unexpected"]);
  assert.deepEqual(stacklessError.fingerprint, [ERROR]);
  assert.equal(stacklessError.exception?.values?.[0].stacktrace, undefined);
  assert.deepEqual(ordinary.tags, { service: "web" });
  assert.equal(ordinary.level, "error");
  assert.equal(ordinary.fingerprint, undefined);
  assert.equal(ordinary.message, "An application error occurred.");
});

test("the transport strips unregistered issue markers even when the SDK skips beforeSend", async () => {
  const sent: Envelope[] = [];
  const transport = createSentryErrorTransport((): Transport => ({
    send: async (envelope) => {
      sent.push(envelope);
      return { statusCode: 200 };
    },
    flush: async () => true,
  }), POLICY)(undefined);
  const beforeSend = createSentryBeforeSend(POLICY);
  const eventId = "0123456789abcdef0123456789abcdef";
  for (const { issue, level } of [
    { issue: `web.budget.${SECRET}`, level: "warning" },
    { issue: `${WARNING} `, level: "warning" },
    { issue: WARNING.toUpperCase(), level: "error" },
    { issue: WARNING, level: "info" },
  ] as const) {
    const raw: Event = {
      event_id: eventId,
      level,
      message: WARNING,
      tags: { app_issue: issue, extra: SECRET },
      fingerprint: [WARNING, SECRET],
    };
    await transport.send([{ event_id: eventId, sent_at: "2026-11-29T00:00:00.000Z" }, [[{ type: "event" }, raw]]]);
    const filtered = beforeSend(raw);
    assert.ok(filtered);
    assert.deepEqual(sent.at(-1)?.[1][0][1], filtered);
    assert.deepEqual(filtered.tags, { service: "web" });
    assert.equal(filtered.fingerprint, undefined);
    assert.equal(filtered.message, "An application error occurred.");
  }
  assert.equal(sent.length, 4);
  assert.ok(!JSON.stringify(sent).includes(SECRET));
});

test("an absent or disabled client leaves errors and reporting calls alone", async () => {
  const fault = new Error(SECRET);
  const keys = Reflect.ownKeys(fault);
  const client = new ServerRuntimeClient({
    dsn: DSN,
    enabled: false,
    stackParser: () => [],
    integrations: [],
    transport: () => ({
      send: async () => assert.fail("disabled transport received an event"),
      flush: async () => true,
    }),
  });

  for (const unavailable of [undefined, client]) {
    withScope((scope) => {
      scope.setClient(unavailable);
      captureLoggedError({ issue: ERROR, error: fault });
      captureLoggedWarning({ issue: WARNING, error: null });
    });
  }
  assert.equal(await client.close(1000), true);
  assert.deepEqual(Reflect.ownKeys(fault), keys);
});

test("reused errors stay pristine and a throwing stack accessor leaves the client flush healthy", async () => {
  const unreadable = new Error(SECRET);
  Object.defineProperty(unreadable, "stack", {
    get() { throw new Error(SECRET); },
  });
  const cause = Object.assign(new TypeError(SECRET), { code: "23505" });
  const reused = Object.assign(new Error(SECRET, { cause }), { digest: "test-digest" });
  const originalKeys = Reflect.ownKeys(reused);
  const sent: Envelope[] = [];
  const beforeSend = createSentryBeforeSend(POLICY);
  const client = new ServerRuntimeClient({
    dsn: DSN,
    stackParser: createStackParser(nodeStackLineParser(undefined)),
    integrations: [linkedErrorsIntegration()],
    beforeSend: (event, hint) => {
      const error = hint.originalException;
      assert.ok(error && typeof error === "object" && "digest" in error);
      assert.equal(error.digest, reused.digest);
      return beforeSend(event, hint);
    },
    transport: createSentryErrorTransport((): Transport => ({
      send: async (envelope) => {
        sent.push(envelope);
        return { statusCode: 200 };
      },
      flush: async () => true,
    }), POLICY),
  });
  client.init();
  try {
    await withScope(async (scope) => {
      scope.setClient(client);
      captureLoggedError({ issue: ERROR, error: unreadable });
      assert.equal(await client.flush(100), true);
      assert.equal(sent.length, 0);
    });
    for (let invocation = 0; invocation < 2; invocation += 1) {
      await withScope(async (scope) => {
        scope.setClient(client);
        captureLoggedError({ issue: ERROR, error: reused });
        assert.equal(await client.flush(1000), true);
      });
    }
  } finally {
    assert.equal(await client.close(1000), true);
  }
  assert.deepEqual(Reflect.ownKeys(reused), originalKeys);
  assert.equal(sent.length, 2);
  for (const envelope of sent) {
    const event = envelope[1][0][1] as Event;
    assert.deepEqual(event.tags, { service: "web", app_issue: ERROR });
    assert.deepEqual(event.exception?.values?.map((value) => value.type), ["TypeError", "Error"]);
    assert.deepEqual(event.exception?.values?.[0].mechanism?.data, { code: "23505" });
  }
  assert.ok(!JSON.stringify(sent).includes(SECRET));
});
