import { strict as assert } from "node:assert";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { ATTR_GEN_AI_OPERATION_NAME, ATTR_USER_ID } from "@opentelemetry/semantic-conventions/incubating";
import type { Envelope, Event } from "@sentry/core";
import * as Sentry from "@sentry/nextjs";
import OpenAI from "openai";
import pg from "pg";

import { ApiRouteError } from "@/server/api/errors";
import { handleRoute } from "@/server/api/handleRoute";
import { t as translate } from "@/i18n/serverT";
import { logHandledChatFailure } from "@/server/chat/logging";
import { selectChatModelRouting } from "@/server/chat/modelRouting";
import { ChatModelResponseFailedError } from "@/server/chat/openai/responses/modelCall";
import {
  CHAT_DRAFT_WRITE_INTERVAL_MS,
  reserveChatRunStart,
  startPersistedChatRunWithDeps,
  stopActiveChatRun,
  type ChatRuntimeDependencies,
  type StartPersistedChatRunParams,
} from "@/server/chat/runtime/runtime";
import { createTaskProtectionControllerWithDeps } from "@/server/chat/runtime/taskProtection";
import { ChatSandboxFunctionError } from "@/server/chat/sandbox/errors";
import { invokeSandboxFunction, invokeSandboxWithRetries } from "@/server/chat/sandbox/invoke";
import { ChatSessionRunTransitionError } from "@/server/chat/store/shared";
import type { ChatStreamEvent } from "@/server/chat/types";
import { log, logChatAttachmentWarning, logChatToolFailure } from "@/server/logger";
import { initNextServerSentry } from "@/server/sentry";
import { PostgresSpanExporter } from "@/server/telemetry/postgresSpanExporter";
import { ATTR_APP_WORKSPACE_ID, TELEMETRY_TRACER_NAME } from "@/server/telemetry/tracer";
import { WorkspaceAccessError } from "@/server/workspaceErrors";

function initOfflineSentry(t: TestContext) {
  const stdout: string[] = [];
  const sent: Envelope[] = [];
  t.mock.method(console, "log", (line: string): void => {
    stdout.push(line);
  });
  for (const [name, value] of Object.entries({
    SENTRY_DSN: "https://00000000000000000000000000000000@127.0.0.1:1/1",
    SENTRY_ENVIRONMENT: "local",
    SENTRY_BUILD_RELEASE: "synthetic-build",
  })) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }

  initNextServerSentry("web", () => ({
    send: async (envelope) => {
      sent.push(envelope);
      return { statusCode: 200 };
    },
    flush: async () => true,
  }));
  const client = Sentry.getClient();
  assert.ok(client);
  return { client, sent, stdout };
}

test("handled API and task protection failures send only filtered Sentry issues", async (t): Promise<void> => {
  const privateValue = "fixture-private-data";
  const { client, sent, stdout } = initOfflineSentry(t);
  try {
    const route = { route: `/api/${privateValue}`, method: "POST", internalErrorMessage: "Request failed" };
    const unexpectedError = new TypeError(privateValue, { cause: new RangeError(privateValue) });
    const failure = await handleRoute(route, async () => { throw unexpectedError; });
    assert.equal(failure.status, 500);
    assert.equal(await failure.text(), "Request failed");

    const invalid = await handleRoute(route, async () => { throw new ApiRouteError(400, "Invalid request"); });
    assert.equal(invalid.status, 400);
    assert.equal(await invalid.text(), "Invalid request");
    const workspace = await handleRoute(route, async () => { throw new WorkspaceAccessError(privateValue, privateValue); });
    assert.equal(workspace.status, 409);
    const overload = await handleRoute(route, async () => { throw new ApiRouteError(503, "Try again"); });
    assert.equal(overload.status, 503);
    assert.equal(await overload.text(), "Try again");

    const protectionError = new SyntaxError(privateValue);
    let attempts = 0;
    const createProtection = (fetchFn: typeof fetch) => createTaskProtectionControllerWithDeps({
      fetchFn,
      getAgentUri: () => "http://127.0.0.1:1",
      log,
      now: () => 0,
      startRenewalTimer: () => () => undefined,
    });
    const recoveredProtection = createProtection(async () => {
      attempts += 1;
      if (attempts === 1) throw protectionError;
      return Response.json({});
    });
    await recoveredProtection.beginProtectedRun();
    assert.equal(attempts, 2);
    assert.equal(await client.flush(1000), true);
    assert.equal(sent.length, 1);

    const failedProtection = createProtection(async () => { throw protectionError; });
    await failedProtection.beginProtectedRun();
    assert.equal(await client.flush(1000), true);

    assert.deepEqual(stdout.map((line) => JSON.parse(line)), [
      { domain: "api", action: "error", route: route.route, method: route.method, error: privateValue },
      { domain: "chat", action: "task_protection_enabled", activeProtectedRunCount: 1, expiresInMinutes: 30 },
      { domain: "chat", action: "task_protection_enable_failed", activeProtectedRunCount: 1, expiresInMinutes: 30, error: privateValue },
    ]);

    assert.equal(sent.length, 2);
    assert.equal(JSON.stringify(sent).includes(privateValue), false);
    const [errorEvent, warningEvent] = sent.map(readEvent);
    assert.deepEqual(errorEvent?.tags, { service: "web", app_issue: "web.api.unexpected" });
    assert.equal(errorEvent?.level, "error");
    assert.deepEqual(errorEvent?.exception?.values?.map((error) => error.type), ["RangeError", "TypeError"]);
    assert.deepEqual(warningEvent?.tags, { service: "web", app_issue: "web.chat.task_protection_failed" });
    assert.equal(warningEvent?.level, "warning");
    assert.deepEqual(warningEvent?.fingerprint, ["web.chat.task_protection_failed"]);
    assert.equal(warningEvent?.exception?.values?.[0]?.type, "SyntaxError");
  } finally {
    await client.close(1000);
  }
});

function readEvent(envelope: Envelope): Event {
  const item = envelope[1][0];
  assert.ok(item);
  assert.equal(item[0].type, "event");
  return item[1] as Event;
}

test("sandbox handler failures and stale chat transitions stay in the local log", async (t): Promise<void> => {
  const { client, sent, stdout } = initOfflineSentry(t);
  const context = { requestId: "request", userId: "user", workspaceId: "workspace", sessionId: "session" };
  try {
    const invoke = (response: { FunctionError?: string; StatusCode: number }): Promise<string> =>
      invokeSandboxWithRetries("sandbox", "{}", context, {
        invokeSandbox: (name, payload) => invokeSandboxFunction(name, payload, async () => response),
        log,
      });
    await assert.rejects(invoke({ FunctionError: "Unhandled", StatusCode: 200 }), (error: Error) => {
      assert.ok(error instanceof ChatSandboxFunctionError);
      assert.equal(error.name, "ChatSandboxResponseError");
      logChatToolFailure({ context, message: error.message, error, writeLog: log });
      for (const issue of ["web.chat.attachment_conversion_failed", "web.chat.attachment_replay_failed"] as const) {
        logChatAttachmentWarning({ context, message: error.message, issue, error, writeLog: log });
      }
      return true;
    });
    const transition = new ChatSessionRunTransitionError({
      sessionId: context.sessionId,
      activeRunId: "previous-run",
      operation: "persist assistant terminal error",
    });
    logHandledChatFailure({ diagnostics: context, stage: "agent", logError: transition, error: transition, writeLog: log });
    assert.equal(await client.flush(1000), true);
    assert.equal(sent.length, 0);
    assert.equal(stdout.length, 4);

    await assert.rejects(invoke({ StatusCode: 202 }), (error: Error) => {
      assert.equal(error.name, "ChatSandboxResponseError");
      logChatToolFailure({ context, message: error.message, error, writeLog: log });
      return true;
    });
    assert.equal(await client.flush(1000), true);
    assert.deepEqual(sent.map((envelope) => readEvent(envelope).tags?.app_issue), ["web.chat.tool_failed"]);
  } finally {
    await client.close(1000);
  }
});

test("terminal persistence reports its own failure without hiding the chat failure", async (t): Promise<void> => {
  const { client, sent, stdout } = initOfflineSentry(t);
  try {
    const modelRouting = selectChatModelRouting(1, []);
    const run = (sessionId: string, overrides: Partial<ChatRuntimeDependencies>): AsyncGenerator<ChatStreamEvent> => {
      const context = { requestId: "request", userId: "user", workspaceId: "workspace", sessionId };
      const params: StartPersistedChatRunParams = {
        ...context,
        activeRunId: "run",
        locale: "en",
        timezone: "UTC",
        isDemoMode: false,
        assistantItemId: "assistant",
        localMessages: [],
        turnInput: [],
        modelRouting,
        diagnostics: { ...context, model: modelRouting.effectiveModel, messageCount: 1, hasAttachments: false, attachmentFileNames: [] },
      };
      const unexpected = async (): Promise<never> => { throw new Error("Unexpected runtime call"); };
      const start = reserveChatRunStart(sessionId, params.activeRunId);
      assert.equal(start.kind, "reserved");
      return startPersistedChatRunWithDeps(params, start.reservation, {
        runOpenAILoop: unexpected,
        runInChatTurnSpan: async (_params, fn) => { await fn(); },
        completeChatRun: unexpected,
        persistAssistantCancelled: unexpected,
        persistAssistantTerminalError: unexpected,
        touchChatSessionHeartbeat: async () => true,
        updateAssistantMessageItem: unexpected,
        updateAssistantMessageItemAndInvalidateMainContent: unexpected,
        beginTaskProtection: async () => undefined,
        endTaskProtection: async () => undefined,
        ...overrides,
      });
    };
    const persistenceFailure = new RangeError("terminal write failed");
    const persistAssistantTerminalError = async (): Promise<never> => {
      throw persistenceFailure;
    };
    const exceptionTypes = (): (string | undefined)[] =>
      sent.map((envelope) => readEvent(envelope).exception?.values?.at(-1)?.type);

    const loop = run("failure-in-loop", {
      runOpenAILoop: async () => { throw new SyntaxError("model failed"); },
      persistAssistantTerminalError,
    });
    assert.equal((await loop.next()).done, true);
    await setImmediate();
    assert.equal(await client.flush(1000), true);
    assert.deepEqual(exceptionTypes(), ["SyntaxError", "RangeError"]);

    const outsideLoop = run("failure-before-loop", {
      beginTaskProtection: async () => { throw new URIError("run startup failed"); },
      persistAssistantTerminalError,
    });
    assert.equal((await outsideLoop.next()).done, true);
    await setImmediate();
    assert.equal(await client.flush(1000), true);
    assert.deepEqual(exceptionTypes(), ["SyntaxError", "RangeError", "URIError", "RangeError"]);

    const stopped = run("stop-racing-model-failure", {
      runOpenAILoop: async () => {
        assert.equal(stopActiveChatRun("stop-racing-model-failure", "run").stopped, true);
        throw new TypeError("model failed during stop");
      },
      persistAssistantCancelled: async () => { throw new EvalError("cancellation write failed"); },
    });
    assert.equal((await stopped.next()).done, true);
    await setImmediate();
    assert.equal(await client.flush(1000), true);
    assert.deepEqual(exceptionTypes(), ["SyntaxError", "RangeError", "URIError", "RangeError", "TypeError", "EvalError"]);

    const refusal = run("content-policy-refusal", {
      runOpenAILoop: async () => {
        throw new OpenAI.BadRequestError(400, { code: "content_policy_violation" }, "blocked", new Headers());
      },
      persistAssistantTerminalError: async (_userId, _workspaceId, { errorMessage }) => {
        assert.equal(errorMessage, translate("en", "chat.contentPolicyBlocked"));
      },
    });
    assert.deepEqual(await refusal.next(), {
      done: false,
      value: { type: "error", message: translate("en", "chat.contentPolicyBlocked") },
    });
    assert.equal((await refusal.next()).done, true);
    assert.equal(await client.flush(1000), true);
    assert.equal(sent.length, 6);
    assert.ok(stdout.some((line) => line.includes('"openaiErrorCode":"content_policy_violation"')));

    const streamedRefusal = new ChatModelResponseFailedError({
      id: "streamed-policy-refusal",
      status: "failed",
      error: { code: "image_content_policy_violation", message: "blocked" },
    } as OpenAI.Responses.Response);
    logHandledChatFailure({
      diagnostics: { requestId: "request" },
      stage: "agent",
      logError: streamedRefusal,
      error: streamedRefusal,
      writeLog: log,
    });
    assert.equal(await client.flush(1000), true);
    assert.equal(sent.length, 6);
    assert.ok(stdout.some((line) => line.includes('"openaiErrorCode":"image_content_policy_violation"')));

    const draftWriteStarted = Promise.withResolvers<void>();
    const releaseDraftWrite = Promise.withResolvers<void>();
    const cancellationWritten = Promise.withResolvers<void>();
    const delta: ChatStreamEvent = {
      type: "delta",
      text: "partial",
      itemId: "assistant",
      responseIndex: 0,
      outputIndex: 0,
      contentIndex: 0,
      sequenceNumber: 0,
    };
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const withDraft = run("stop-with-pending-draft", {
        runOpenAILoop: async (_params, onEvent) => {
          await onEvent(delta);
          t.mock.timers.tick(CHAT_DRAFT_WRITE_INTERVAL_MS);
          throw new SyntaxError("provider failed while draft was pending");
        },
        updateAssistantMessageItem: async () => {
          draftWriteStarted.resolve();
          await releaseDraftWrite.promise;
          throw new ReferenceError("draft failed during stop");
        },
        persistAssistantCancelled: async () => { cancellationWritten.resolve(); },
      });
      assert.deepEqual(await withDraft.next(), { done: false, value: delta });
      await draftWriteStarted.promise;
      await setImmediate();
      assert.equal(stopActiveChatRun("stop-with-pending-draft", "run").stopped, true);
      releaseDraftWrite.resolve();
      await cancellationWritten.promise;
      assert.equal((await withDraft.next()).done, true);
      await setImmediate();
    } finally {
      releaseDraftWrite.resolve();
      t.mock.timers.reset();
    }
    assert.equal(await client.flush(1000), true);
    assert.equal(sent.length, 8);
    assert.deepEqual(exceptionTypes().slice(-2), ["SyntaxError", "ReferenceError"]);
    assert.ok(stdout.some((line) => line.includes('"error":"draft failed during stop"')));
    assert.ok(!stdout.some((line) => line.includes("provider failed while draft was pending")));
  } finally {
    await client.close(1000);
  }
});

test("stale span references do not mask exporter failures and successful inserts reset suppression", async (t): Promise<void> => {
  const { client, sent, stdout } = initOfflineSentry(t);
  const denied = Object.assign(new pg.DatabaseError("insert denied", 0, "error"), { code: "42501" });
  const offline = Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
  const foreignKeyError = (constraint: string): pg.DatabaseError =>
    Object.assign(new pg.DatabaseError("foreign key rejected", 0, "error"), { code: "23503", constraint });
  const workspaceGone = foreignKeyError("llm_telemetry_spans_workspace_id_fkey");
  const sessionGone = foreignKeyError("llm_telemetry_spans_session_id_fkey");
  const unexpectedForeignKey = foreignKeyError("another_table_id_fkey");
  const poolWait = new Error("timeout exceeded when trying to connect");
  const connectionLost = new Error("Connection terminated unexpectedly");
  const failures = [
    workspaceGone, sessionGone, denied, denied, offline, offline, unexpectedForeignKey,
    poolWait, poolWait, connectionLost, connectionLost, null, denied,
  ];
  t.mock.method(pg.Pool.prototype, "query", async () => {
    const failure = failures.shift();
    assert.notEqual(failure, undefined);
    if (failure !== null) throw failure;
    return { rows: [] };
  });
  const exporter = new PostgresSpanExporter({ connectionString: "postgres://127.0.0.1:1/test", ssl: false });
  const memory = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: memory })] });
  provider.getTracer(TELEMETRY_TRACER_NAME).startSpan("chat", {
    attributes: {
      [ATTR_USER_ID]: "user",
      [ATTR_APP_WORKSPACE_ID]: "workspace",
      [ATTR_GEN_AI_OPERATION_NAME]: "chat",
    },
  }).end();
  const spans = memory.getFinishedSpans();
  const exportBatch = () => new Promise<ExportResult>((resolve) => exporter.export(spans, resolve));
  try {
    const expectedFailures = failures.filter((failure) => failure !== null);
    for (const failure of expectedFailures.slice(0, -1)) {
      assert.deepEqual(await exportBatch(), { code: ExportResultCode.FAILED, error: failure });
    }
    assert.equal(await client.flush(1000), true);
    assert.deepEqual(sent.map((envelope) => readEvent(envelope).tags?.app_issue), [
      "web.telemetry.export_failed",
      "web.telemetry.export_failed",
      "web.telemetry.export_failed",
      "web.telemetry.export_failed",
      "web.telemetry.export_failed",
    ]);
    assert.deepEqual(await exportBatch(), { code: ExportResultCode.SUCCESS });
    assert.deepEqual(await exportBatch(), { code: ExportResultCode.FAILED, error: denied });
    assert.equal(await client.flush(1000), true);
    assert.equal(sent.length, 6);
    assert.deepEqual(stdout.map((line) => JSON.parse(line)), expectedFailures.map((failure) => ({
      domain: "telemetry",
      action: "span_export_failed",
      rowCount: 1,
      error: failure.message,
    })));
  } finally {
    await Promise.all([client.close(1000), exporter.shutdown(), provider.shutdown()]);
  }
});
