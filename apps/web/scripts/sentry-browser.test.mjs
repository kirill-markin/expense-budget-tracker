import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { runInThisContext } from "node:vm";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import * as Sentry from "@sentry/nextjs";

import { captureNextBrowserError, initNextBrowserSentry, reportBrowserDataRequestError, reportChatRequestFailure } from "../src/lib/sentryBrowser.ts";
import { fetchBalancesSummary, saveAccountGroup, saveAccountMetadata } from "../src/ui/tables/balances/balancesTableApi.ts";
import { deleteBudgetAdjustment, fetchBudgetRange, postBudgetPlan, readBudgetAdjustmentResponse } from "../src/ui/tables/budget/budgetTableApi.ts";
import { createBudgetAdjustmentRowsController } from "../src/ui/tables/budget/controller/budgetAdjustmentRowsController.ts";
import {
  BudgetRangeSupersededError,
  logBudgetTableError,
  logBudgetTableWarning,
} from "../src/ui/tables/budget/table/logBudgetTableError.ts";

const ORIGIN = "http://127.0.0.1:3000";
const CHUNK = `${ORIGIN}/_next/static/chunks/entry.js`;
const CANONICAL_CHUNK = "app:///_next/static/chunks/entry.js";
const LAZY_CHUNK = `${ORIGIN}/_next/static/chunks/lazy.js`;
const FOREIGN_CHUNK = "http://localhost:3000/_next/static/chunks/entry.js";
const UNLOADED_CHUNK = `${ORIGIN}/_next/static/chunks/unloaded.js`;
const ENTRY_ID = "11111111-1111-1111-1111-111111111111";
const LAZY_ID = "22222222-2222-2222-2222-222222222222";
const OTHER_ID = "33333333-3333-3333-3333-333333333333";
const USER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SWITCHED_USER_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SIGN_IN_MARKER = "ab".repeat(16);
const PRIVATE = "synthetic-private-value";

const browserEvents = new EventTarget();
const originalAddEventListener = Object.getOwnPropertyDescriptor(globalThis, "addEventListener");

test.before(() => {
  // Sentry instruments global events only once, during its first client initialization.
  Object.defineProperty(globalThis, "addEventListener", {
    configurable: true,
    value: browserEvents.addEventListener.bind(browserEvents),
  });
});

test.after(() => {
  if (originalAddEventListener) Object.defineProperty(globalThis, "addEventListener", originalAddEventListener);
  else delete globalThis.addEventListener;
});

function registerChunk(filename, id, lineOffset) {
  runInThisContext(
    `(globalThis._debugIds ??= {})[new Error().stack] = "${id}"\n//# sourceURL=${filename}`,
    { lineOffset },
  );
}

function browserError(filename, lineOffset) {
  return runInThisContext(`new TypeError("${PRIVATE}")\n//# sourceURL=${filename}`, { lineOffset });
}

const DSN = "https://00000000000000000000000000000000@127.0.0.1:1/1";

function browserAt(path, userId) {
  return {
    document: { documentElement: { dataset: { sentryUserId: userId }, inert: false } },
    location: new URL(path, ORIGIN),
  };
}

function startBrowserSentry(sent, browser) {
  assert.match(import.meta.resolve("@sentry/nextjs"), /index\.client\.js$/u);
  initNextBrowserSentry({
    dsn: DSN,
    environment: "local",
    release: "synthetic-build",
  }, browser, () => ({
    send: async (envelope) => {
      sent.push(envelope);
      return { statusCode: 200 };
    },
    flush: async () => true,
  }));

  const client = Sentry.getClient();
  assert.ok(client);
  return client;
}

test("Next browser transport trusts only registered same-origin URLs", async () => {
  const sent = [];
  const client = startBrowserSentry(sent, browserAt("/", undefined));
  try {
    assert.equal(client.getIntegrationByName("NextjsClientStackFrameNormalization"), undefined);
    registerChunk(CHUNK, ENTRY_ID, 0);
    registerChunk(FOREIGN_CHUNK, OTHER_ID, 0);

    let codeReads = 0;
    const unknownCode = Object.assign(browserError(CHUNK), { code: PRIVATE });
    const codeAccessor = Object.defineProperty(browserError(CHUNK), "code", {
      get() {
        codeReads += 1;
        throw new Error("Original error code accessor was invoked");
      },
    });
    const databaseError = Object.assign(browserError(CHUNK), { code: "23505" });
    const group = new AggregateError([unknownCode, databaseError, codeAccessor], PRIVATE);
    const error = Object.assign(browserError(CHUNK), { cause: group, code: "ETIMEDOUT" });
    captureNextBrowserError(error);
    assert.equal(await Sentry.flush(1000), true);
    assert.equal(codeReads, 0);

    registerChunk(CHUNK, OTHER_ID, 2);
    registerChunk(LAZY_CHUNK, LAZY_ID, 0);
    captureNextBrowserError(browserError(LAZY_CHUNK));
    captureNextBrowserError(browserError(CHUNK));
    captureNextBrowserError(browserError(FOREIGN_CHUNK));
    captureNextBrowserError(browserError(UNLOADED_CHUNK));

    const canonicalError = browserError(CANONICAL_CHUNK);
    assert.ok(Sentry.defaultStackParser(canonicalError.stack).some((frame) => frame.filename === CANONICAL_CHUNK));
    captureNextBrowserError(canonicalError);
    client.captureEvent({
      exception: { values: [{ type: "Error", value: PRIVATE, stacktrace: { frames: [{ filename: CANONICAL_CHUNK }] } }] },
      debug_meta: { images: [{ type: "sourcemap", code_file: CANONICAL_CHUNK, debug_id: ENTRY_ID }] },
    }, { data: { __sentry__: true } });
    Sentry.captureException(Object.assign(browserError(LAZY_CHUNK), { digest: "synthetic-next-server-error" }));
    assert.equal(await Sentry.flush(1000), true);

    assert.equal(sent.length, 7);
    const linked = sent[0][1][0][1].exception.values;
    assert.deepEqual(linked.map(({ mechanism }) => [mechanism.source, mechanism.data?.code]), [
      ["errors[2]", undefined],
      ["errors[1]", "23505"],
      ["errors[0]", undefined],
      ["cause", undefined],
      [undefined, "ETIMEDOUT"],
    ]);
    const databaseException = linked[1];
    assert.equal(databaseException.value, "A database uniqueness constraint was violated.");
    assert.equal(databaseException.stacktrace.frames.at(-1).filename, CANONICAL_CHUNK);
    for (const [index, codeFile, debugId] of [
      [0, CANONICAL_CHUNK, ENTRY_ID],
      [1, "app:///_next/static/chunks/lazy.js", LAZY_ID],
      [2, CANONICAL_CHUNK, ENTRY_ID],
    ]) {
      const event = sent[index][1][0][1];
      assert.deepEqual(event.debug_meta, { images: [{ type: "sourcemap", code_file: codeFile, debug_id: debugId }] });
      assert.equal(event.exception.values[0].stacktrace.frames.at(-1).filename, codeFile);
      assert.equal(event.release, "synthetic-build");
    }
    for (const index of [3, 4, 5, 6]) {
      const event = sent[index][1][0][1];
      assert.equal(event.debug_meta, undefined);
      assert.equal(event.exception.values[0].stacktrace, undefined);
    }

    const embedded = Object.assign(browserError(CHUNK), { code: "ETIMEDOUT" });
    Sentry.captureException({ error: embedded, code: "ECONNRESET" });
    assert.equal(await Sentry.flush(1000), true);
    assert.equal(sent.length, 8);
    const synthetic = sent[7][1][0][1].exception.values[0];
    assert.equal(synthetic.mechanism.synthetic, true);
    assert.equal(synthetic.mechanism.data?.code, undefined);
    assert.equal(synthetic.stacktrace.frames.at(-1).filename, CANONICAL_CHUNK);

    const wrapped = Object.assign(browserError(CHUNK), { code: "ETIMEDOUT" });
    Sentry.captureException(Object.assign(new ErrorEvent("error", { error: wrapped }), { code: "ECONNRESET" }));
    assert.equal(await Sentry.flush(1000), true);
    assert.equal(sent.length, 9);
    const errorEvent = sent[8][1][0][1].exception.values[0];
    assert.equal(errorEvent.mechanism.synthetic, undefined);
    assert.equal(errorEvent.mechanism.data?.code, undefined);
    assert.equal(errorEvent.stacktrace.frames.at(-1).filename, CANONICAL_CHUNK);
    assert.ok(!JSON.stringify(sent).includes(PRIVATE));
  } finally {
    await client.close(1000);
    delete globalThis._debugIds;
  }
});

test("browser envelopes use the active document's user ID and allowlisted pathnames without a request", async (t) => {
  const sent = [];
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected browser fetch"));
  const browser = { ...browserAt(`/budget?filter=${PRIVATE}#${PRIVATE}`, USER_ID), fetch };
  const marker = { dataset: { signInMarker: SIGN_IN_MARKER } };
  const readMarker = t.mock.fn(() => marker);
  const readCookies = t.mock.fn(() => `logged_in=${SIGN_IN_MARKER}`);
  browser.document.querySelector = readMarker;
  Object.defineProperty(browser.document, "cookie", { get: readCookies });
  const client = startBrowserSentry(sent, browser);
  t.after(async () => {
    await client.close(1000);
    delete globalThis._debugIds;
  });
  registerChunk(CHUNK, ENTRY_ID, 0);
  const capture = async (callback) => {
    const previousCount = sent.length;
    const error = browserError(CHUNK);
    error.message = `${PRIVATE}-${previousCount}`;
    callback(error);
    assert.equal(await Sentry.flush(1000), true);
    assert.equal(sent.length, previousCount + 1);
    return sent.at(-1)[1][0][1];
  };

  const globalError = await capture((error) => {
    Object.assign(error, { code: "ETIMEDOUT" });
    browserEvents.dispatchEvent(new ErrorEvent("error", {
      message: error.message, filename: CHUNK, lineno: 1, colno: 1, error, cancelable: true,
    }));
  });
  assert.deepEqual(globalError.user, { id: USER_ID });
  assert.equal(globalError.transaction, "/budget");
  assert.equal(globalError.exception.values[0].mechanism.type, "auto.browser.global_handlers.onerror");
  assert.deepEqual(globalError.exception.values[0].mechanism.data, { code: "ETIMEDOUT" });

  browser.location = new URL(`/chat?conversation=${PRIVATE}`, ORIGIN);
  const rejection = await capture((error) => {
    browserEvents.dispatchEvent(Object.assign(new Event("unhandledrejection", { cancelable: true }), { reason: error }));
  });
  assert.deepEqual(rejection.user, { id: USER_ID });
  assert.equal(rejection.transaction, "/chat");
  assert.equal(rejection.exception.values[0].mechanism.type, "auto.browser.global_handlers.onunhandledrejection");

  assert.equal(readMarker.mock.callCount(), 0);
  assert.equal(readCookies.mock.callCount(), 0);

  Object.assign(browser, browserAt("/transactions", SWITCHED_USER_ID));
  const reloaded = await capture(captureNextBrowserError);
  assert.deepEqual(reloaded.user, { id: SWITCHED_USER_ID });
  assert.equal(reloaded.transaction, "/transactions");

  const unlistedPath = `/settings/${PRIVATE}`;
  browser.location = new URL(unlistedPath, ORIGIN);
  const unlistedRoute = await capture(captureNextBrowserError);
  assert.deepEqual(unlistedRoute.user, { id: SWITCHED_USER_ID });
  assert.equal(unlistedRoute.transaction, undefined);

  Object.assign(browser, browserAt(unlistedPath, undefined));
  const unrecognizedPage = await capture(captureNextBrowserError);
  assert.equal(unrecognizedPage.user, undefined);
  assert.equal(unrecognizedPage.transaction, undefined);

  Object.assign(browser, browserAt("/account-deleted", undefined));
  const publicPage = await capture((error) => Sentry.withScope((scope) => {
    scope.setUser({ id: SWITCHED_USER_ID, email: PRIVATE });
    scope.setTransactionName("/chat");
    captureNextBrowserError(error);
  }));
  assert.equal(publicPage.user, undefined);
  assert.equal(publicPage.transaction, "/account-deleted");

  browser.location = new URL(`/share/monthly/${PRIVATE}?item=${PRIVATE}`, ORIGIN);
  const sharedPage = await capture(captureNextBrowserError);
  assert.equal(sharedPage.user, undefined);
  assert.equal(sharedPage.transaction, "/share/monthly/[token]");

  for (const invalidUserId of ["local", USER_ID.toUpperCase()]) {
    Object.assign(browser, browserAt("/budget", invalidUserId));
    const invalidPage = await capture(captureNextBrowserError);
    assert.equal(invalidPage.user, undefined);
    assert.equal(invalidPage.transaction, "/budget");
  }

  browser.document.documentElement.dataset.sentryUserId = USER_ID;
  browser.document.documentElement.inert = true;
  const inertPage = await capture(captureNextBrowserError);
  assert.equal(inertPage.user, undefined);
  assert.equal(inertPage.transaction, undefined);

  browser.document = { documentElement: null };
  const rootlessPage = await capture(captureNextBrowserError);
  assert.equal(rootlessPage.user, undefined);
  assert.equal(rootlessPage.transaction, undefined);

  assert.equal(fetch.mock.callCount(), 0);
  assert.ok(sent.every((envelope) => envelope[1][0][1].debug_meta.images[0].debug_id === ENTRY_ID));
  const serializedEnvelopes = JSON.stringify(sent);
  for (const value of [PRIVATE, SIGN_IN_MARKER, "logged_in"]) {
    assert.ok(!serializedEnvelopes.includes(value));
  }
});

test("budget reporting captures handled browser failures and keeps routine diagnostics local", async (t) => {
  const sent = [];
  const browser = browserAt(`/budget?filter=${PRIVATE}`, USER_ID);
  const client = startBrowserSentry(sent, browser);
  t.after(async () => {
    await client.close(1000);
    delete globalThis._debugIds;
  });
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(PRIVATE, { status: 500 }));
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { cookie: "__Host-csrf=synthetic" },
  });
  t.after(() => {
    if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument);
    else Reflect.deleteProperty(globalThis, "document");
  });

  const readRange = () => fetchBudgetRange("2026-01", "2026-12", "2026-01", "2026-11", PRIVATE, new AbortController().signal);
  const saveBase = () => postBudgetPlan({ month: "2026-11", direction: "spend", category: PRIVATE, kind: "base", plannedValue: 1 });

  const originalDsn = process.env.NEXT_PUBLIC_SENTRY_DSN;
  t.after(() => {
    if (originalDsn === undefined) delete process.env.NEXT_PUBLIC_SENTRY_DSN;
    else process.env.NEXT_PUBLIC_SENTRY_DSN = originalDsn;
  });
  process.env.NEXT_PUBLIC_SENTRY_DSN = "";
  logBudgetTableError({ operation: "save-base", error: browserError(CHUNK) });
  process.env.NEXT_PUBLIC_SENTRY_DSN = DSN;
  registerChunk(CHUNK, ENTRY_ID, 0);

  await assert.rejects(saveBase, (error) => {
    logBudgetTableError({ operation: "save-base", error });
    return /Budget plan update failed: 500/u.test(error.message);
  });
  await assert.rejects(readRange, (error) => {
    logBudgetTableError({ operation: "load-viewport-range", error: new Error("retry cycle exhausted", { cause: error }) });
    return /Budget API error: 500/u.test(error.message);
  });
  await assert.rejects(readBudgetAdjustmentResponse(new Response(PRIVATE, { status: 429 }), "Read adjustment"), (error) => {
    logBudgetTableWarning({ operation: "recover-adjustment", error });
    return error.status === 429;
  });
  fetch.mock.mockImplementationOnce(async () => { throw new TypeError(PRIVATE); });
  await assert.rejects(readRange, (error) => {
    logBudgetTableError({ operation: "load-year-totals", error });
    return error.message === PRIVATE;
  });
  logBudgetTableError({
    operation: "load-viewport-range",
    error: new Error("retry cycle exhausted", { cause: new BudgetRangeSupersededError(PRIVATE) }),
  });
  logBudgetTableWarning({ operation: "recover-adjustment", error: new DOMException(PRIVATE, "AbortError") });
  logBudgetTableWarning({ operation: "visible-range-retry", error: browserError(CHUNK) });
  logBudgetTableError({ operation: "save-base", error: { message: PRIVATE } });
  logBudgetTableError({
    operation: "delete-adjustment",
    error: Object.assign(browserError(CHUNK), { digest: "synthetic-next-server-error" }),
  });

  globalThis.document.cookie = "";
  await assert.rejects(saveBase, (error) => {
    logBudgetTableError({ operation: "save-base", error });
    return error.message === "Missing CSRF token cookie";
  });

  const adjustmentId = "00000000-0000-4000-8000-000000000001";
  const createController = (deleteAdjustment) => createBudgetAdjustmentRowsController({
    initialAdjustments: [{
      adjustmentId,
      month: "2026-11",
      direction: "spend",
      category: PRIVATE,
      amount: 10,
      note: null,
      createdAt: "2026-11-29T00:00:00Z",
      updatedAt: "2026-11-29T00:00:00Z",
    }],
    autosaveDelayMs: 10000,
    createAdjustment: () => assert.fail("unexpected create"),
    patchAdjustment: () => assert.fail("unexpected patch"),
    deleteAdjustment,
    fetchRange: () => assert.fail("unexpected range fetch"),
    generateAdjustmentId: () => assert.fail("unexpected adjustment ID generation"),
    schedule: setTimeout,
    cancelScheduled: clearTimeout,
    invalidateYears: () => {},
  });
  const controller = createController(async () => { throw browserError(CHUNK); });
  t.after(() => controller.dispose());
  await assert.rejects(controller.commands.requestDelete("absent"), (error) => {
    logBudgetTableError({ operation: "delete-adjustment", error });
    return /Cannot delete missing budget adjustment/u.test(error.message);
  });
  assert.equal(await controller.commands.requestDelete(adjustmentId), "error");
  assert.equal(controller.getSnapshot().errorByAdjustmentId.get(adjustmentId).operation, "delete");
  controller.dispose();
  await assert.rejects(controller.commands.flushRow(adjustmentId), (error) => {
    logBudgetTableError({ operation: "flush-adjustment", error });
    return /controller is disposed/u.test(error.message);
  });

  globalThis.document.cookie = "demo=true";
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
  t.after(() => {
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else Reflect.deleteProperty(globalThis, "navigator");
  });
  const demoController = createController(deleteBudgetAdjustment);
  t.after(() => demoController.dispose());
  const requestsBeforeDemoDelete = fetch.mock.callCount();
  assert.equal(await demoController.commands.requestDelete(adjustmentId), "error");
  assert.match(demoController.getSnapshot().errorByAdjustmentId.get(adjustmentId).message, /Web Locks API/u);
  assert.equal(fetch.mock.callCount(), requestsBeforeDemoDelete);

  const saveError = browserError(CHUNK);
  logBudgetTableError({ operation: "save-base", error: saveError, detail: PRIVATE });
  const recoveryError = Object.assign(browserError(CHUNK), { code: "ETIMEDOUT" });
  logBudgetTableWarning({ operation: "recover-adjustment", error: recoveryError, detail: PRIVATE });
  logBudgetTableError({ operation: "flush-adjustment", error: saveError });

  // Let the deferred capture import settle before flushing the initialized SDK.
  await import("../src/lib/sentryBrowser.ts");
  await setImmediate();
  assert.equal(await Sentry.flush(1000), true);

  const events = sent.map((envelope) => envelope[1][0][1]);
  assert.deepEqual(events.map(({ level, tags, fingerprint }) => ({ level, tags, fingerprint })), [
    {
      level: "error",
      tags: { service: "web", app_issue: "web.budget.adjustment_delete_failed" },
      fingerprint: ["{{ default }}", "web.budget.adjustment_delete_failed"],
    },
    {
      level: "error",
      tags: { service: "web", app_issue: "web.budget.base_save_failed" },
      fingerprint: ["{{ default }}", "web.budget.base_save_failed"],
    },
    {
      level: "warning",
      tags: { service: "web", app_issue: "web.budget.recovery_degraded" },
      fingerprint: ["web.budget.recovery_degraded"],
    },
  ]);
  for (const event of events) {
    assert.deepEqual(event.user, { id: USER_ID });
    assert.equal(event.transaction, "/budget");
    assert.equal(event.debug_meta.images[0].code_file, CANONICAL_CHUNK);
  }
  const warning = events.find((event) => event.level === "warning");
  assert.equal(warning.message, "web.budget.recovery_degraded");
  const warningException = warning.exception.values[0];
  assert.deepEqual(warningException.mechanism.data, { code: "ETIMEDOUT" });
  assert.equal(warningException.value, "A network operation timed out.");
  assert.equal(warningException.stacktrace.frames.at(-1).filename, CANONICAL_CHUNK);
  assert.ok(!JSON.stringify(sent).includes(PRIVATE));
});

test("a terminal data request keeps source frames and status while expected responses stay local", async (t) => {
  const sent = [];
  const client = startBrowserSentry(sent, browserAt(`/balances?account=${PRIVATE}`, USER_ID));
  t.after(async () => {
    await client.close(1000);
    delete globalThis._debugIds;
  });
  registerChunk(CHUNK, ENTRY_ID, 0);

  const cause = Object.assign(browserError(CHUNK), { code: "ECONNRESET" });
  const readError = Object.assign(browserError(CHUNK, 2), { cause });
  const brokenBody = new ReadableStream({ start: (controller) => controller.error(readError) });
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(brokenBody, { status: 200 }));
  const reportFailure = (error) => reportBrowserDataRequestError("web.balances.refresh_failed", error);
  const refresh = () => fetchBalancesSummary(PRIVATE).catch((error) => {
    reportFailure(error);
    throw error;
  });

  fetch.mock.mockImplementationOnce(async () => new Response("CSRF validation failed", { status: 403 }));
  await assert.rejects(refresh, /Balances summary refresh failed: 403/u);
  assert.equal(await Sentry.flush(1000), true);
  assert.equal(sent.length, 0);

  await assert.rejects(refresh, { message: PRIVATE });
  fetch.mock.mockImplementationOnce(async () => new Response(PRIVATE, { status: 403 }));
  await assert.rejects(refresh, /Balances summary refresh failed: 403/u);
  fetch.mock.mockImplementationOnce(async () => new Response(PRIVATE, { status: 502 }));
  await assert.rejects(refresh, /Balances summary refresh failed: 502/u);
  fetch.mock.mockImplementationOnce(async () => new Response(PRIVATE, { status: 500 }));
  await assert.rejects(refresh, /Balances summary refresh failed: 500/u);
  fetch.mock.mockImplementationOnce(async () => new Response(PRIVATE, { status: 409 }));
  await assert.rejects(refresh, /Balances summary refresh failed: 409/u);
  fetch.mock.mockImplementationOnce(async () => new Response("Database query failed", { status: 500 }));
  await assert.rejects(refresh, /Balances summary refresh failed: 500/u);
  fetch.mock.mockImplementationOnce(async () => { throw new DOMException(PRIVATE, "AbortError"); });
  await assert.rejects(refresh, { name: "AbortError" });
  assert.equal(await Sentry.flush(1000), true);

  assert.equal(sent.length, 4);
  const events = sent.map((envelope) => envelope[1][0][1]);
  const issue = "web.balances.refresh_failed";
  const readFailure = events.find((event) => event.tags.http_status === 200);
  assert.deepEqual(readFailure.tags, { service: "web", app_issue: issue, http_status: 200 });
  for (const status of [403, 500, 502]) {
    const httpFailure = events.find((event) => event.tags.http_status === status);
    assert.deepEqual(httpFailure.tags, { service: "web", app_issue: issue, http_status: status });
  }
  assert.deepEqual(readFailure.fingerprint, ["{{ default }}", issue]);
  assert.equal(readFailure.transaction, "/balances");
  assert.deepEqual(readFailure.exception.values[0].mechanism.data, { code: "ECONNRESET" });
  assert.equal(readFailure.exception.values.at(-1).stacktrace.frames.at(-1).filename, CANONICAL_CHUNK);
  assert.ok(!JSON.stringify(sent).includes(PRIVATE));
});

test("account settings saves accept successful writes with unreadable bodies", async (t) => {
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { cookie: "__Host-csrf=synthetic" },
  });
  t.after(() => {
    if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument);
    else delete globalThis.document;
  });

  const responses = [];
  t.mock.method(globalThis, "fetch", async () => {
    const body = new ReadableStream({
      start: (controller) => controller.error(new TypeError("Connection closed after response headers")),
    });
    const response = new Response(body, { status: 200 });
    responses.push(response);
    return response;
  });
  await saveAccountMetadata("synthetic-account", "high", "personal");
  await saveAccountGroup("synthetic-account", "investment");
  assert.deepEqual(responses.map((response) => response.bodyUsed), [false, false]);
});

test("each visible chat failure produces a sanitized event with stable grouping", async (t) => {
  const sent = [];
  const client = startBrowserSentry(sent, browserAt(`/chat?conversation=${PRIVATE}`, USER_ID));
  t.after(() => client.close(1000));

  const error = browserError(`https://example.invalid/${PRIVATE}`);
  const cause = new TypeError(PRIVATE, { cause: error });
  Object.defineProperty(cause, "stack", { get: () => assert.fail("read the private chat stack") });
  const unrelatedError = () => Object.assign(new TypeError(PRIVATE), { stack: `TypeError: ${PRIVATE}\n    at test (${CHUNK}:5:8)` });
  const requestId = "c0ffeedd-abcd-4123-8abc-0123456789ab";
  Sentry.withScope((scope) => {
    scope.setTag("account", PRIVATE);
    scope.setExtra("body", PRIVATE);
    captureNextBrowserError(unrelatedError());
    reportChatRequestFailure({ cause, operation: "history", stage: "bootstrap", kind: "http", status: 503, requestId });
    reportChatRequestFailure({ cause, operation: "history", stage: "retry", kind: "http", status: 502 });
    captureNextBrowserError(unrelatedError());
    reportChatRequestFailure({
      cause: Object.assign(new Error(PRIVATE), { name: PRIVATE }),
      operation: "history", stage: "poll", kind: "network", status: 0, requestId: `https://example.invalid/${PRIVATE}`,
    });
  });
  assert.equal(await Sentry.flush(1000), true);

  const [unrelated, first, second, network] = sent.map((envelope) => envelope[1][0][1]);
  assert.equal(sent.length, 4);
  assert.deepEqual(unrelated.tags, { service: "web" });
  assert.deepEqual(first.tags, {
    service: "web", app_issue: "web.chat.request_failed", chat_operation: "history",
    chat_stage: "bootstrap", chat_kind: "http", http_status: 503,
  });
  assert.deepEqual(second.tags, { ...first.tags, chat_stage: "retry", http_status: 502 });
  assert.deepEqual(first.extra, { request_id: requestId });
  assert.equal(second.extra, undefined);
  assert.equal(network.extra, undefined);
  assert.equal(network.tags.http_status, undefined);
  assert.deepEqual(first.fingerprint, ["web.chat.request_failed", "history", "http"]);
  assert.deepEqual(second.fingerprint, first.fingerprint);
  assert.deepEqual(network.fingerprint, ["web.chat.request_failed", "history", "network"]);
  assert.notEqual(first.event_id, second.event_id);
  assert.deepEqual(first.user, { id: USER_ID });
  assert.equal(first.transaction, "/chat");
  assert.equal(first.release, "synthetic-build");
  assert.deepEqual(first.exception.values, [{
    type: "TypeError", value: "Chat request failed.", mechanism: { type: "generic", handled: true },
  }]);
  assert.equal(network.exception.values[0].type, "Error");
  assert.ok(!JSON.stringify(sent).includes(PRIVATE));
});

test("Chromium revalidates the IndexedDB queue and drops events rejected by Sentry", {
  skip: process.env.SENTRY_BROWSER_CHROMIUM !== "1",
  timeout: 30_000,
}, async (t) => {
  const { chromium, expect } = await import("@playwright/test");
  const { build } = createRequire(import.meta.resolve("tsx"))("esbuild");
  const origin = "https://127.0.0.1:37284";
  const dsn = "https://00000000000000000000000000000000@127.0.0.1:37284/1";
  const requestId = "c0ffeedd-abcd-4123-8abc-0123456789ab";
  const queuedId = "a".repeat(32);
  const rejectedId = "b".repeat(32);
  const nextId = "c".repeat(32);
  const throttledId = "e".repeat(32);
  const tags = {
    service: "web", app_issue: "web.chat.request_failed", chat_operation: "history",
    chat_stage: "bootstrap", chat_kind: "http", http_status: 503,
  };
  const currentMetadata = { environment: "production", release: "0123456789abcdef0123456789abcdef01234567" };
  const oldMetadata = { ...currentMetadata, release: "a".repeat(40) };
  const envelope = (id, metadata) => [
    { event_id: id, sent_at: "2026-01-01T00:00:00.000Z", dsn: PRIVATE },
    { type: "event", filename: PRIVATE },
    {
      ...metadata, event_id: id, level: "error", tags: { ...tags, workspace: PRIVATE },
      extra: { request_id: requestId, response: PRIVATE },
      request: { url: `${origin}/chat?${PRIVATE}`, data: PRIVATE, headers: { authorization: PRIVATE } },
      exception: { values: [{ type: "TypeError", value: PRIVATE }] },
    },
  ].map((line) => JSON.stringify(line)).join("\n");

  const bundle = await build({
    stdin: {
      contents: `
        import "./sentryBrowserInstrumentation";
        import { captureNextBrowserError, reportChatRequestFailure } from "./sentryBrowser";
        window.sentryFixture = { captureNextBrowserError, reportChatRequestFailure };
      `,
      resolveDir: fileURLToPath(new URL("../src/lib", import.meta.url)),
    },
    bundle: true,
    platform: "browser",
    write: false,
    define: {
      "process.env": "{}",
      "process.env.NEXT_RUNTIME": "undefined",
      "process.env.NODE_ENV": JSON.stringify("production"),
      "process.env.NEXT_PUBLIC_SENTRY_DSN": JSON.stringify(dsn),
      "process.env.SENTRY_BUILD_ENVIRONMENT": JSON.stringify(currentMetadata.environment),
      "process.env.SENTRY_BUILD_RELEASE": JSON.stringify(currentMetadata.release),
    },
  });

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const attempts = [];
  let offline = false;
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    assert.equal(url.origin, origin);
    if (url.pathname === "/chat") return route.fulfill({ contentType: "text/html", body: "<!doctype html>" });
    assert.equal(url.pathname, "/api/1/envelope/");
    const body = route.request().postData();
    const [header, item, event] = body.split("\n").map((line) => JSON.parse(line));
    attempts.push({ header, item, event, body });
    if (offline) return route.abort("internetdisconnected");
    if (event.event_id === rejectedId) return route.fulfill({ status: 400 });
    if (event.event_id === throttledId) return route.fulfill({ status: 429, headers: { "X-Sentry-Rate-Limits": "10:error:key" } });
    if (!event.tags.app_issue) return route.fulfill({ status: 503 });
    if (event.event_id === queuedId) {
      return route.fulfill({ status: 503, headers: { "Retry-After": "30", "X-Sentry-Rate-Limits": "60:transaction:key" } });
    }
    return route.fulfill({ status: 200 });
  });

  await page.clock.install({ time: new Date("2026-12-01T00:00:00Z") });
  await page.clock.pauseAt(new Date("2026-12-01T00:00:01Z"));
  await page.goto(`${origin}/chat?query=${PRIVATE}`);
  await page.evaluate(async (rows) => {
    const database = await new Promise((resolve, reject) => {
      const open = indexedDB.open("nentaf-sentry-chat-requests");
      open.onupgradeneeded = () => open.result.createObjectStore("queue");
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const run = (mode, action) => new Promise((resolve, reject) => {
      const transaction = database.transaction("queue", mode);
      const result = action(transaction.objectStore("queue"));
      transaction.oncomplete = () => resolve(result?.result);
      transaction.onabort = () => reject(transaction.error);
    });
    await run("readwrite", (store) => rows.forEach((value, index) => store.add(value, index + 1)));
    window.readSentryQueue = () => run("readonly", (store) => store.getAll());
  }, [
    "{malformed envelope",
    envelope("d".repeat(32), { ...oldMetadata, environment: PRIVATE }),
    envelope(queuedId, oldMetadata), envelope(rejectedId, oldMetadata),
    envelope(throttledId, oldMetadata), envelope(nextId, { ...oldMetadata, release: `${PRIVATE}@example.invalid` }),
  ]);
  const readQueue = () => page.evaluate(() => window.readSentryQueue());
  const ids = () => attempts.map(({ event }) => event.event_id);
  const expectAttempts = (count) => expect.poll(() => attempts.length).toBe(count);
  const advanceToNextAttempt = (count, tickMs) => expect.poll(async () => {
    if (attempts.length < count) await page.clock.runFor(tickMs);
    return attempts.length;
  }, { intervals: [20, 50, 100] }).toBe(count);

  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.clock.runFor(5000);
  await expectAttempts(1);
  assert.deepEqual(ids(), [queuedId]);
  assert.deepEqual(attempts[0].header, { event_id: queuedId, sent_at: "2026-12-01T00:00:06.000Z" });
  assert.deepEqual(attempts[0].item, { type: "event" });
  assert.deepEqual(attempts[0].event.tags, tags);
  assert.deepEqual(attempts[0].event.extra, { request_id: requestId });
  assert.equal(attempts[0].event.release, undefined);
  assert.equal(attempts[0].event.environment, oldMetadata.environment);
  assert.equal(attempts[0].event.exception.values[0].value, "Chat request failed.");
  await expect.poll(() => readQueue()).toHaveLength(3);
  assert.ok((await readQueue()).every((row) => JSON.parse(row.split("\n")[0]).event_id !== queuedId));

  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.clock.runFor(100);
  await expect.poll(() => readQueue()).toHaveLength(3);
  assert.deepEqual(ids(), [queuedId]);
  await advanceToNextAttempt(2, 5000);
  assert.deepEqual(ids(), [queuedId, rejectedId]);
  const retryDelay = Date.parse(attempts[1].header.sent_at) - Date.parse(attempts[0].header.sent_at);
  assert.ok(retryDelay >= 30_000);
  assert.ok(retryDelay < 60_000, "The transaction limit must not delay chat errors.");

  await advanceToNextAttempt(3, 100);
  await expect.poll(() => readQueue()).toHaveLength(1);
  await page.clock.runFor(1000);
  assert.deepEqual(ids(), [queuedId, rejectedId, throttledId]);
  await advanceToNextAttempt(4, 1000);
  assert.equal(attempts[3].event.event_id, nextId);
  assert.ok(Date.parse(attempts[3].header.sent_at) - Date.parse(attempts[2].header.sent_at) >= 10_000);
  assert.equal(attempts[3].event.release, undefined);
  await expect.poll(() => readQueue()).toEqual([]);

  offline = true;
  await page.evaluate(({ marker, requestId }) => {
    window.sentryFixture.reportChatRequestFailure({
      cause: new TypeError(marker), operation: "send", stage: "request", kind: "network", requestId,
    });
  }, { marker: PRIVATE, requestId });
  await expectAttempts(5);
  await expect.poll(() => readQueue()).toEqual([attempts[4].body]);
  offline = false;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await advanceToNextAttempt(6, 100);
  assert.equal(attempts[5].event.event_id, attempts[4].event.event_id);
  assert.equal(attempts[5].event.release, currentMetadata.release);
  assert.equal(attempts[5].event.environment, currentMetadata.environment);
  assert.equal(attempts[5].event.transaction, "/chat");
  assert.deepEqual(attempts[5].event.fingerprint, ["web.chat.request_failed", "send", "network"]);
  await expect.poll(() => readQueue()).toEqual([]);

  await page.evaluate((marker) => window.sentryFixture.captureNextBrowserError(new Error(marker)), PRIVATE);
  await expectAttempts(7);
  assert.deepEqual(attempts[6].event.tags, { service: "web" });
  await page.clock.runFor(60_000);
  assert.equal(attempts.length, 7);
  assert.deepEqual(await readQueue(), []);
  assert.ok(attempts.every(({ body }) => !body.includes(PRIVATE)));
});
