import assert from "node:assert/strict";
import test from "node:test";
import { runInThisContext } from "node:vm";
import { setImmediate } from "node:timers/promises";
import * as Sentry from "@sentry/nextjs";

import { captureNextBrowserError, initNextBrowserSentry } from "../src/lib/sentryBrowser.ts";
import { SENTRY_SESSION_PATH, SENTRY_SESSION_USER_ID_HEADER } from "../src/lib/sentrySession.ts";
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

function browserAt(path, userId, fetch) {
  return {
    document: { documentElement: { dataset: { sentryUserId: userId }, inert: false } },
    location: new URL(path, ORIGIN),
    fetch,
  };
}

function verifiedSession(userId) {
  return new Response(null, { status: 204, headers: { [SENTRY_SESSION_USER_ID_HEADER]: userId } });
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
  const client = startBrowserSentry(sent, browserAt("/", undefined, undefined));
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

test("browser envelopes match the verified session and use allowlisted pathnames", async (t) => {
  const sent = [];
  let authenticatedUserId = SWITCHED_USER_ID;
  const verify = t.mock.fn(async () => verifiedSession(authenticatedUserId));
  const browser = browserAt(`/budget?filter=${PRIVATE}#${PRIVATE}`, SWITCHED_USER_ID, verify);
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
  let lineOffset = 0;
  const distinctError = () => browserError(CHUNK, lineOffset++);
  const capture = async (callback) => {
    const previousCount = sent.length;
    callback(distinctError());
    assert.equal(await Sentry.flush(1000), true);
    assert.equal(sent.length, previousCount + 1);
    return sent.at(-1)[1][0][1];
  };

  const globalError = await capture((error) => {
    Object.assign(error, { code: "ETIMEDOUT" });
    globalThis.onerror(error.message, CHUNK, 1, 1, error);
  });
  assert.deepEqual(globalError.user, { id: SWITCHED_USER_ID });
  assert.equal(globalError.transaction, "/budget");
  assert.equal(globalError.exception.values[0].mechanism.type, "auto.browser.global_handlers.onerror");
  assert.deepEqual(globalError.exception.values[0].mechanism.data, { code: "ETIMEDOUT" });

  browser.location = new URL(`/chat?conversation=${PRIVATE}`, ORIGIN);
  const rejection = await capture((error) => globalThis.onunhandledrejection({ reason: error }));
  assert.deepEqual(rejection.user, { id: SWITCHED_USER_ID });
  assert.equal(rejection.transaction, "/chat");
  assert.equal(rejection.exception.values[0].mechanism.type, "auto.browser.global_handlers.onunhandledrejection");

  // A late refresh for the old account changes the credential behind the HEAD request.
  authenticatedUserId = USER_ID;
  browser.location = new URL("/settings", ORIGIN);
  const mismatched = await capture(captureNextBrowserError);
  assert.equal(mismatched.user, undefined);
  assert.equal(mismatched.transaction, "/settings");
  assert.equal(browser.document.documentElement.dataset.sentryUserId, SWITCHED_USER_ID);
  assert.equal(marker.dataset.signInMarker, SIGN_IN_MARKER);
  assert.equal(browser.document.documentElement.inert, false);
  assert.equal(readMarker.mock.callCount(), 0);
  assert.equal(readCookies.mock.callCount(), 0);

  Object.assign(browser, browserAt("/transactions", USER_ID, verify));
  const reloaded = await capture(captureNextBrowserError);
  assert.deepEqual(reloaded.user, { id: USER_ID });
  assert.equal(reloaded.transaction, "/transactions");

  browser.location = new URL(`/settings/${PRIVATE}`, ORIGIN);
  const unknownPage = await capture(captureNextBrowserError);
  assert.deepEqual(unknownPage.user, { id: USER_ID });
  assert.equal(unknownPage.transaction, undefined);

  Object.assign(browser, browserAt("/account-deleted", undefined, verify));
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

  Object.assign(browser, browserAt("/budget", "local", verify));
  const localPage = await capture(captureNextBrowserError);
  assert.equal(localPage.user, undefined);
  assert.equal(localPage.transaction, "/budget");

  browser.document.documentElement.dataset.sentryUserId = USER_ID;
  browser.document.documentElement.inert = true;
  const inertPage = await capture(captureNextBrowserError);
  assert.equal(inertPage.user, undefined);
  assert.equal(inertPage.transaction, undefined);

  assert.equal(verify.mock.callCount(), 5);
  for (const { arguments: [url, { signal, ...options }] } of verify.mock.calls) {
    assert.equal(url.href, ORIGIN + SENTRY_SESSION_PATH);
    assert.ok(signal instanceof AbortSignal);
    assert.deepEqual(options, {
      method: "HEAD",
      mode: "same-origin",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
  }
  assert.ok(sent.every((envelope) => envelope[1][0][1].debug_meta.images[0].debug_id === ENTRY_ID));
  const serializedEnvelopes = JSON.stringify(sent);
  for (const value of [PRIVATE, SIGN_IN_MARKER, "logged_in", SENTRY_SESSION_PATH]) {
    assert.ok(!serializedEnvelopes.includes(value));
  }
});

test("browser sends anonymous envelopes when session confirmation fails or the document becomes stale", async (t) => {
  const sent = [];
  const verify = t.mock.fn();
  const browser = browserAt("/budget", USER_ID, verify);
  const client = startBrowserSentry(sent, browser);
  t.after(async () => {
    await client.close(1000);
    delete globalThis._debugIds;
  });
  registerChunk(CHUNK, ENTRY_ID, 0);
  let lineOffset = 0;
  const capture = async (respond) => {
    const previousCount = sent.length;
    verify.mock.mockImplementationOnce(respond);
    const error = browserError(CHUNK, lineOffset++);
    error.message = `${PRIVATE}-${lineOffset}`;
    captureNextBrowserError(error);
    assert.equal(await Sentry.flush(1000), true);
    assert.equal(sent.length, previousCount + 1);
    return sent.at(-1)[1][0][1];
  };

  const redirected = Object.defineProperty(verifiedSession(USER_ID), "redirected", { value: true });
  let requestExpired = false;
  for (const respond of [
    async () => new Response(null, { status: 401, headers: { [SENTRY_SESSION_USER_ID_HEADER]: USER_ID } }),
    async () => new Response(null, { status: 204 }),
    async () => redirected,
    async () => { throw new TypeError(PRIVATE); },
    async (_input, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        requestExpired = true;
        reject(signal.reason);
      }, { once: true });
    }),
  ]) {
    const event = await capture(respond);
    assert.equal(event.user, undefined);
    assert.equal(event.transaction, "/budget");
  }
  assert.equal(requestExpired, true);

  const stale = await capture(async () => {
    browser.document.documentElement.inert = true;
    return verifiedSession(USER_ID);
  });
  assert.equal(stale.user, undefined);
  assert.equal(stale.transaction, undefined);
  assert.equal(verify.mock.callCount(), 6);
  assert.ok(!JSON.stringify(sent).includes(PRIVATE));
});

test("budget reporting captures handled browser failures and keeps routine diagnostics local", async (t) => {
  const sent = [];
  const browser = browserAt(`/budget?filter=${PRIVATE}`, USER_ID, async () => verifiedSession(USER_ID));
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
