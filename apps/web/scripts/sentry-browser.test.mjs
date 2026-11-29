import assert from "node:assert/strict";
import test from "node:test";
import { runInThisContext } from "node:vm";
import { setImmediate } from "node:timers/promises";
import * as Sentry from "@sentry/nextjs";

import { captureNextBrowserError, initNextBrowserSentry } from "../src/lib/sentryBrowser.ts";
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
const PRIVATE = "synthetic-private-value";

function registerChunk(filename, id, lineOffset) {
  runInThisContext(
    `(globalThis._debugIds ??= {})[new Error().stack] = "${id}"\n//# sourceURL=${filename}`,
    { lineOffset },
  );
}

function browserError(filename) {
  return runInThisContext(`new TypeError("${PRIVATE}")\n//# sourceURL=${filename}`);
}

const DSN = "https://00000000000000000000000000000000@127.0.0.1:1/1";

function startBrowserSentry(sent) {
  assert.match(import.meta.resolve("@sentry/nextjs"), /index\.client\.js$/u);
  initNextBrowserSentry({
    dsn: DSN,
    environment: "local",
    release: "synthetic-build",
  }, ORIGIN, () => ({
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
  const client = startBrowserSentry(sent);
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

test("budget reporting captures handled browser failures and keeps routine diagnostics local", async (t) => {
  const sent = [];
  const client = startBrowserSentry(sent);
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
  assert.ok(events.every((event) => event.debug_meta.images[0].code_file === CANONICAL_CHUNK));
  const warning = events.find((event) => event.level === "warning");
  assert.equal(warning.message, "web.budget.recovery_degraded");
  const warningException = warning.exception.values[0];
  assert.deepEqual(warningException.mechanism.data, { code: "ETIMEDOUT" });
  assert.equal(warningException.value, "A network operation timed out.");
  assert.equal(warningException.stacktrace.frames.at(-1).filename, CANONICAL_CHUNK);
  assert.ok(!JSON.stringify(sent).includes(PRIVATE));
});
