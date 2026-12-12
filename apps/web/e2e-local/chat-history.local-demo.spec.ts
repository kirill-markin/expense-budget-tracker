import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
  type Route,
} from "@playwright/test";

import type { StoredMessage } from "../src/lib/chatHistory";
import { CHAT_TEST_SENTRY_DSN } from "./fixtures/chatFailureSentry";
import { readWorkspaceSettingsFixture } from "./fixtures/workspaceSettings";

type CatalogStatus = "idle" | "running" | "interrupted";

type CatalogSession = Readonly<{
  sessionId: string;
  title: string;
  lastMessageAt: string;
  status: CatalogStatus;
  mainContentInvalidationVersion: number;
}>;

type InvalidationMessage = Readonly<{
  type: "main_content_invalidation";
  workspaceId: string;
  version: number;
  sourceId: string;
  emittedAt: number;
}>;

type InvalidationTestWindow = Window & {
  __chatHistoryInvalidations?: Array<InvalidationMessage>;
};

type VisibilityTestWindow = Window & {
  __setChatHistoryVisibility?: (visibility: DocumentVisibilityState) => void;
};

type Deferred = Readonly<{
  promise: Promise<void>;
  resolve: () => void;
}>;

type ElementBounds = Readonly<{
  x: number;
  y: number;
  width: number;
  height: number;
}>;

const RUNNING_TURN_ID = "00000000-0000-4000-8000-000000000001";
const PREVIOUS_MESSAGE_ID = "00000000-0000-4000-8000-000000000002";
const REPLY_MESSAGE_ID = "00000000-0000-4000-8000-000000000003";
const INVALIDATION_STORAGE_KEY =
  "expense-tracker-main-content-invalidation";
const CHAT_TEST_SENTRY_ORIGIN = new URL(CHAT_TEST_SENTRY_DSN).origin;

type ChatFailureEnvelope = Readonly<{
  body: string;
  delivered: boolean;
  event: Readonly<{
    event_id: string;
    level: string;
    tags: Readonly<Record<string, string | number>>;
    extra?: Readonly<{ request_id?: string }>;
  }>;
}>;

const interceptChatFailureEnvelopes = async (
  page: Page,
  isOffline: () => boolean,
): Promise<ChatFailureEnvelope[]> => {
  const envelopes: ChatFailureEnvelope[] = [];
  await page.route(`${CHAT_TEST_SENTRY_ORIGIN}/api/1/envelope/**`, async (route) => {
    const body = route.request().postData();
    if (body === null) throw new Error("Sentry test envelope has no body");
    const event = JSON.parse(body.split("\n")[2]) as ChatFailureEnvelope["event"];
    const delivered = !isOffline();
    if (event.tags?.app_issue === "web.chat.request_failed") {
      envelopes.push({ body, delivered, event });
    }
    if (delivered) {
      await route.fulfill({ status: 200 });
    } else {
      await route.abort("internetdisconnected");
    }
  });
  return envelopes;
};

const countQueuedChatFailures = (page: Page): Promise<number> =>
  page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("nentaf-sentry-chat-requests");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise<number>((resolve, reject) => {
        const request = database.transaction("queue").objectStore("queue").count();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    } finally {
      database.close();
    }
  });

const createDeferred = (): Deferred => {
  let resolvePromise: (() => void) | null = null;
  const promise = new Promise<void>((resolve): void => {
    resolvePromise = resolve;
  });
  if (resolvePromise === null) {
    throw new Error("Failed to create deferred browser-test operation");
  }

  return {
    promise,
    resolve: resolvePromise,
  };
};

const getElementBounds = async (locator: Locator): Promise<ElementBounds> => {
  const bounds = await locator.boundingBox();
  if (bounds === null) {
    throw new Error("Cannot inspect chat history geometry: element is not visible");
  }
  return bounds;
};

const setWorkspaceCookies = async (
  context: BrowserContext,
  baseURL: string,
  locale: string,
): Promise<void> => {
  const origin = new URL(baseURL);
  await context.addCookies([
    {
      name: "locale",
      value: locale,
      domain: origin.hostname,
      path: "/",
      sameSite: "Lax",
    },
  ]);
};

const mockWorkspaceDependencies = async (page: Page): Promise<void> => {
  await page.route("**/api/categories", async (route): Promise<void> => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ categories: [] }),
    });
  });
  await page.route(
    "**/api/workspace-settings",
    async (route): Promise<void> => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ filteredCategories: null }),
      });
    },
  );
};

const installVisibilityControl = async (
  page: Page,
  initialVisibility: DocumentVisibilityState,
): Promise<void> => {
  await page.addInitScript((visibilityAtStartup: DocumentVisibilityState): void => {
    let visibility = visibilityAtStartup;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: (): DocumentVisibilityState => visibility,
    });
    (window as VisibilityTestWindow).__setChatHistoryVisibility = (
      nextVisibility: DocumentVisibilityState,
    ): void => {
      visibility = nextVisibility;
      document.dispatchEvent(new Event("visibilitychange"));
    };
  }, initialVisibility);
};

const setTestVisibility = async (
  page: Page,
  visibility: DocumentVisibilityState,
): Promise<void> => {
  await page.evaluate((nextVisibility: DocumentVisibilityState): void => {
    const setVisibility =
      (window as VisibilityTestWindow).__setChatHistoryVisibility;
    if (setVisibility === undefined) {
      throw new Error("Chat history visibility test control is unavailable");
    }
    setVisibility(nextVisibility);
  }, visibility);
};

const fulfillCatalogPage = async (
  route: Route,
  sessions: ReadonlyArray<CatalogSession>,
  nextCursor: string | null,
): Promise<void> => {
  await route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      sessions,
      nextCursor,
    }),
  });
};

const fulfillCatalog = async (
  route: Route,
  sessions: ReadonlyArray<CatalogSession>,
): Promise<void> => {
  await fulfillCatalogPage(route, sessions, null);
};

const fulfillSnapshot = async (
  route: Route,
  sessionId: string,
  runState: CatalogStatus,
): Promise<void> => {
  await route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      sessionId,
      runState,
      activeTurnId: runState === "running" ? RUNNING_TURN_ID : null,
      updatedAt: Date.now(),
      mainContentInvalidationVersion: 0,
      messages: [],
    }),
  });
};

for (const scenario of [
  { recovery: "automatic", viewport: { width: 1280, height: 800 } },
  { recovery: "Retry", viewport: { width: 390, height: 720 } },
] as const) {
  test(`recovers saved chat history with ${scenario.recovery} after an interrupted poll`, async ({
    page,
    context,
    baseURL,
  }) => {
    if (baseURL === undefined) {
      throw new Error("Local Demo Playwright baseURL is required");
    }

    const sessionId = "session-snapshot-recovery";
    const startedAt = Date.parse("2026-01-15T10:00:00Z");
    const earlierReply = "Last month, groceries totalled 180 EUR.";
    const prompt = "How much did I spend on groceries this month?";
    const partialReply = "This month, groceries totalled 214 EUR.";
    const finalReply = `${partialReply} That is 34 EUR more than last month.`;
    const requestId = "c0ffeedd-abcd-4123-8abc-0123456789ab";
    const gatewayBody = "Synthetic gateway response body";
    let ingestOffline = scenario.recovery === "Retry";
    const envelopes = await interceptChatFailureEnvelopes(page, () => ingestOffline);
    const message = (messageId: string, role: "user" | "assistant", text: string) => ({
      messageId,
      role,
      content: [{ type: "text", text }],
      timestamp: startedAt,
      isError: false,
      isStopped: false,
    });
    const existingMessage = message(
      "00000000-0000-4000-8000-000000000002",
      "assistant",
      earlierReply,
    );
    let turnId: string | null = null;
    let posts = 0;
    let reads = 0;
    const readsBeforeFinalReply = scenario.recovery === "Retry" ? 6 : 5;

    await page.setViewportSize(scenario.viewport);
    await page.emulateMedia({ colorScheme: "light" });
    await page.clock.install();
    await mockWorkspaceDependencies(page);
    await page.route((url) => url.pathname === "/api/chat", async (route): Promise<void> => {
      if (route.request().method() === "POST") {
        posts += 1;
        const request = route.request().postDataJSON() as { sessionId: string; turnId: string };
        expect(request.sessionId).toBe(sessionId);
        turnId = request.turnId;
        await route.fulfill({
          headers: {
            "Content-Type": "text/event-stream",
            "X-Chat-Session-Id": sessionId,
          },
          body: `data: ${JSON.stringify({
            type: "delta",
            text: partialReply,
            itemId: "assistant-output",
            responseIndex: 0,
            outputIndex: 0,
            contentIndex: 0,
            sequenceNumber: 1,
          })}\n\n`,
        });
        return;
      }

      expect(new URL(route.request().url()).searchParams.get("sessionId")).toBe(sessionId);
      reads += 1;
      if (reads === 4) {
        await route.abort("connectionreset");
        return;
      }
      if (reads === 5 && scenario.recovery === "Retry") {
        await route.fulfill({
          status: 503,
          headers: { "X-Request-Id": requestId },
          body: gatewayBody,
        });
        return;
      }

      const persistedTurnId = scenario.recovery === "automatic" && reads === 2
        ? null
        : turnId;
      const isRunning = persistedTurnId !== null && reads <= readsBeforeFinalReply;
      await route.fulfill({
        json: {
          sessionId,
          runState: isRunning ? "running" : "idle",
          activeTurnId: isRunning ? persistedTurnId : null,
          updatedAt: startedAt + reads,
          mainContentInvalidationVersion: 0,
          messages: persistedTurnId === null
            ? [existingMessage]
            : [
              existingMessage,
              message(persistedTurnId, "user", prompt),
              message(
                "00000000-0000-4000-8000-000000000003",
                "assistant",
                isRunning ? partialReply : finalReply,
              ),
            ],
        },
      });
    });

    await setWorkspaceCookies(context, baseURL, "en");
    await context.addCookies([{
      name: "demo",
      value: "true",
      url: baseURL,
    }]);
    await page.goto(`/chat?session=${sessionId}`, { waitUntil: "domcontentloaded" });
    const panel = page.getByTestId("chat-panel");
    const composer = page.getByTestId("chat-composer-input");
    const submit = page.getByTestId("chat-submit");
    const notice = page.getByTestId("chat-snapshot-notice");
    await expect(panel).toContainText(earlierReply);
    await composer.fill(prompt);
    await submit.click();
    await expect.poll(() => reads).toBe(2);
    await expect(panel.getByText(partialReply, { exact: true })).toBeVisible();
    await page.clock.fastForward(10_000);
    await expect.poll(() => reads).toBe(3);
    await page.clock.fastForward(10_000);
    await expect.poll(() => reads).toBe(5);

    await expect(panel).toContainText(earlierReply);
    await expect(panel).toContainText(prompt);
    await expect(panel.getByText(partialReply, { exact: true })).toBeVisible();
    if (scenario.recovery === "Retry") {
      await expect(notice).toHaveCount(1);
      await expect(notice).toBeVisible();
      await expect(panel).not.toContainText(gatewayBody);
      await expect.poll(() => envelopes.length).toBe(1);
      await expect.poll(() => countQueuedChatFailures(page)).toBe(1);
      const { body, event } = envelopes[0];
      expect(event.level).toBe("error");
      expect(event.tags).toEqual({
        service: "web",
        app_issue: "web.chat.request_failed",
        chat_operation: "history",
        chat_stage: "poll",
        chat_kind: "http",
        http_status: 503,
      });
      expect(event.extra).toEqual({ request_id: requestId });
      expect(turnId).not.toBeNull();
      for (const privateValue of [sessionId, earlierReply, prompt, partialReply, gatewayBody, String(turnId)]) {
        expect(body).not.toContain(privateValue);
      }
      await page.clock.fastForward(10_000);
      expect(reads).toBe(5);
      await page.getByTestId("chat-snapshot-retry").click();
      await expect.poll(() => reads).toBe(6);
      await expect(notice).toHaveCount(0);
      ingestOffline = false;
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await page.clock.runFor(250);
      await expect.poll(() => envelopes.filter(({ delivered }) => delivered).map(({ event }) => event.event_id))
        .toEqual([envelopes[0].event.event_id]);
      await expect.poll(() => countQueuedChatFailures(page)).toBe(0);
    } else {
      await expect(notice).toHaveCount(0);
    }
    await expect(submit).toHaveAccessibleName("Stop");

    await page.clock.fastForward(10_000);
    await expect(panel.getByText(finalReply, { exact: true })).toBeVisible();
    await expect(composer).toBeEditable();
    await expect(notice).toHaveCount(0);
    expect(posts).toBe(1);
    expect(reads).toBe(readsBeforeFinalReply + 1);
    const eventIds = new Set(envelopes.map(({ event }) => event.event_id));
    expect(eventIds.size).toBe(scenario.recovery === "Retry" ? 1 : 0);
    if (scenario.recovery === "Retry") expect(envelopes.length).toBeGreaterThan(1);
  });
}

for (const target of ["an existing chat", "a newly adopted chat"] as const) {
  test(`reports a server stream error once when ${target} history returns the same failed reply`, async ({
    page, context, baseURL,
  }) => {
    if (baseURL === undefined) throw new Error("Local Demo Playwright baseURL is required");

    const fresh = target === "a newly adopted chat";
    const sessionId = "session-sse-visible-error";
    const errorMessage = "Synthetic private provider failure";
    const prompt = "Synthetic private prompt";
    const requestId = "c0ffeedd-abcd-4123-8abc-0123456789ab";
    const envelopes = await interceptChatFailureEnvelopes(page, () => false);
    let turnId: string | null = null;
    let reads = 0;
    const startedAt = Date.parse("2026-01-15T10:00:00Z");
    await mockWorkspaceDependencies(page);
    await setWorkspaceCookies(context, baseURL, "en");
    await context.addCookies([{ name: "demo", value: "true", url: baseURL }]);
    await page.route((url) => url.pathname === "/api/chat" || (fresh && url.pathname === "/api/chat/new"), async (route) => {
      if (route.request().method() === "POST") {
        const request = route.request().postDataJSON() as { turnId: string };
        turnId = fresh ? RUNNING_TURN_ID : request.turnId;
        await route.fulfill({
          headers: {
            "Content-Type": "text/event-stream",
            "X-Chat-Session-Id": sessionId,
            "X-Request-Id": requestId,
          },
          body: `data: ${JSON.stringify({ type: "error", message: errorMessage })}\n\ndata: null\n\n`,
        });
        return;
      }

      reads += 1;
      const settledTurnId = turnId;
      await route.fulfill({
        json: {
          sessionId,
          runState: "idle",
          activeTurnId: null,
          updatedAt: startedAt + reads,
          mainContentInvalidationVersion: 0,
          messages: settledTurnId === null ? [] : [
            { messageId: settledTurnId, role: "user", content: [{ type: "text", text: prompt }], timestamp: startedAt, isError: false, isStopped: false },
            { messageId: REPLY_MESSAGE_ID, role: "assistant", content: [{ type: "text", text: errorMessage }], timestamp: startedAt, isError: true, isStopped: false },
          ],
        },
      });
    });

    await page.goto(fresh ? "/chat" : `/chat?session=${sessionId}`);
    const composer = page.getByTestId("chat-composer-input");
    await composer.fill(prompt);
    await page.getByTestId("chat-submit").click();
    await expect.poll(() => reads).toBe(fresh ? 1 : 2);
    await expect(composer).toBeEditable();
    await expect(page.getByTestId("chat-panel").getByText(errorMessage, { exact: true })).toHaveCount(1);
    await expect.poll(() => envelopes.map(({ event }) => event.tags)).toEqual([{
      service: "web",
      app_issue: "web.chat.request_failed",
      chat_operation: "stream",
      chat_stage: "response",
      chat_kind: "remote-error",
      http_status: 200,
    }]);
    expect(envelopes[0].event.extra).toEqual({ request_id: requestId });
    expect(envelopes[0].body).not.toContain(errorMessage);
    expect(envelopes[0].body).not.toContain(prompt);
    expect(envelopes[0].body).not.toContain(sessionId);
  });
}

const signalDemoSessionChange = async (page: Page, sessionId: string): Promise<void> => {
  await page.evaluate((id): void => {
    const channel = new BroadcastChannel("expense-tracker-chat-session-sync");
    channel.postMessage({
      type: "chat_session_changed",
      scope: { mode: "demo", workspaceId: "" },
      sessionId: id,
      sourceId: "chat-snapshot-test",
      emittedAt: Date.now(),
    });
    channel.close();
  }, sessionId);
};

const snapshotMessage = (
  messageId: string,
  role: "user" | "assistant",
  text: string,
  timestamp: number,
  isError: boolean,
): StoredMessage => ({
  messageId,
  role,
  content: [{ type: "text", text }],
  timestamp,
  isError,
  isStopped: false,
});

for (const target of ["existing chat", "adopted chat", "adopted chat before its first history read"] as const) {
  test(`deduplicates a visible failure after leaving and returning to the same ${target}`, async ({
    page, context, baseURL,
  }) => {
    if (baseURL === undefined) throw new Error("Local Demo Playwright baseURL is required");

    const adopted = target !== "existing chat";
    const leaveBeforeFirstSnapshot = target === "adopted chat before its first history read";
    const sessionId = "session-late-visible-error";
    const savedError = "Late persisted failure";
    const streamError = "The live reply failed before history was read";
    const localError = leaveBeforeFirstSnapshot ? streamError
      : adopted ? "No response stream available" : "Failed to fetch";
    const prompt = "Send this once";
    const envelopes = await interceptChatFailureEnvelopes(page, () => false);
    const allowFirstSnapshot = createDeferred();
    let persistedTurnId: string | null = null;
    let phase: "initial" | "running" | "failed" = "initial";
    let reads = 0;
    let posts = 0;

    await page.clock.install();
    await mockWorkspaceDependencies(page);
    await setWorkspaceCookies(context, baseURL, "en");
    await context.addCookies([{ name: "demo", value: "true", url: baseURL }]);
    await page.route((url) => url.pathname === "/api/chat" || (adopted && url.pathname === "/api/chat/new"), async (route) => {
      if (route.request().method() === "POST") {
        posts += 1;
        persistedTurnId = adopted
          ? RUNNING_TURN_ID
          : (route.request().postDataJSON() as { turnId: string }).turnId;
        if (adopted) {
          await route.fulfill({
            headers: { "Content-Type": "text/event-stream", "X-Chat-Session-Id": sessionId },
            body: leaveBeforeFirstSnapshot
              ? `data: ${JSON.stringify({ type: "error", message: streamError })}\n\n`
              : "data: null\n\n",
          });
        } else {
          await route.abort("connectionreset");
        }
        return;
      }

      reads += 1;
      if (leaveBeforeFirstSnapshot && reads === 1) {
        await allowFirstSnapshot.promise;
        await route.abort();
        return;
      }
      const updatedAt = Date.parse("2026-01-15T10:00:00Z") + reads;
      const messages: StoredMessage[] = [];
      if ((adopted || phase !== "initial") && persistedTurnId !== null) {
        messages.push(snapshotMessage(persistedTurnId, "user", prompt, updatedAt, false));
      }
      if (phase === "failed") {
        messages.push(snapshotMessage(REPLY_MESSAGE_ID, "assistant", savedError, updatedAt, true));
      }
      await route.fulfill({ json: {
        sessionId,
        runState: phase === "running" ? "running" : adopted || phase === "failed" ? "interrupted" : "idle",
        activeTurnId: phase === "running" ? persistedTurnId : null,
        updatedAt,
        mainContentInvalidationVersion: 0,
        messages,
      } });
    });

    await page.goto(adopted ? "/chat" : `/chat?session=${sessionId}`);
    const panel = page.getByTestId("chat-panel");
    const composer = page.getByTestId("chat-composer-input");
    const submit = page.getByTestId("chat-submit");
    await composer.fill(prompt);
    await submit.click();
    await expect(panel).toContainText(localError);
    await expect.poll(() => envelopes.map(({ event }) => event.tags)).toEqual([
      expect.objectContaining(leaveBeforeFirstSnapshot
        ? { chat_operation: "stream", chat_stage: "response", chat_kind: "remote-error" }
        : adopted
        ? { chat_operation: "stream", chat_stage: "decode", chat_kind: "invalid-response" }
        : { chat_operation: "send", chat_stage: "request", chat_kind: "network" }),
    ]);
    await expect(page).toHaveURL((url) => url.searchParams.get("session") === sessionId);
    await expect.poll(() => reads).toBe(adopted ? 1 : 2);
    expect(persistedTurnId).not.toBeNull();
    expect(envelopes[0].body).not.toContain(String(persistedTurnId));

    await page.getByTestId("chat-new").click();
    await expect(page).toHaveURL((url) => !url.searchParams.has("session"));
    await expect(panel).not.toContainText(localError);
    allowFirstSnapshot.resolve();

    phase = "running";
    await page.goBack();
    await expect(page).toHaveURL((url) => url.searchParams.get("session") === sessionId);
    await expect(panel).toContainText(prompt);
    await expect(submit).toHaveAccessibleName("Stop");

    phase = "failed";
    await signalDemoSessionChange(page, sessionId);
    await expect(panel).toContainText(savedError);
    await expect(submit).toHaveAccessibleName("Send");
    await page.clock.runFor(250);
    expect(reads).toBe(adopted ? 3 : 4);
    expect(posts).toBe(1);
    expect(envelopes).toHaveLength(1);
  });
}

for (const newerTurn of ["running", "interrupted", "stopped"] as const) {
  test(`reports the previously followed failure when a newer chat turn is ${newerTurn}`, async ({
    page, context, baseURL,
  }) => {
    if (baseURL === undefined) throw new Error("Local Demo Playwright baseURL is required");

    const sessionId = "session-followed-turn-failures";
    const partialReply = "The previously followed reply was partially saved";
    const previousFailure = "The previously followed reply failed";
    const nextFailure = "The next reply failed independently";
    const nextTurnId = "00000000-0000-4000-8000-000000000004";
    const nextReplyId = "00000000-0000-4000-8000-000000000005";
    const envelopes = await interceptChatFailureEnvelopes(page, () => false);
    const allowNewerRunningSnapshot = createDeferred();
    let reads = 0;
    let stops = 0;

    await page.clock.install();
    await mockWorkspaceDependencies(page);
    await setWorkspaceCookies(context, baseURL, "en");
    await context.addCookies([{ name: "demo", value: "true", url: baseURL }]);
    await page.route((url) => url.pathname === "/api/chat/stop", async (route) => {
      expect(newerTurn).toBe("stopped");
      expect(route.request().postDataJSON()).toEqual({ sessionId, turnId: nextTurnId });
      stops += 1;
      await route.fulfill({ json: {
        ok: true, sessionId, turnId: nextTurnId, cancellationConfirmed: true, stopped: true, stillRunning: false,
      } });
    });
    await page.route((url) => url.pathname === "/api/chat", async (route) => {
      reads += 1;
      const read = reads;
      if (read === 2) await allowNewerRunningSnapshot.promise;
      // Both runs can start in the same millisecond. Ownership advances before history is replaced.
      const updatedAt = Date.parse("2026-01-15T10:00:00Z")
        + (read === 2 && newerTurn !== "running" ? 1 : read);
      const messages = [snapshotMessage(RUNNING_TURN_ID, "user", "Previous prompt", updatedAt, false)];
      if (read > 1) {
        messages.push(
          snapshotMessage(PREVIOUS_MESSAGE_ID, "assistant", partialReply, updatedAt, false),
          snapshotMessage(REPLY_MESSAGE_ID, "assistant", previousFailure, updatedAt, true),
          snapshotMessage(nextTurnId, "user", "Next prompt", updatedAt, false),
        );
      }
      if (read > 2) {
        messages.push(newerTurn === "stopped"
          ? { ...snapshotMessage(nextReplyId, "assistant", "", updatedAt, false), content: [], isStopped: true }
          : snapshotMessage(nextReplyId, "assistant", nextFailure, updatedAt, true));
      }
      await route.fulfill({ json: {
        sessionId,
        runState: read <= 2 ? "running" : newerTurn === "stopped" ? "idle" : "interrupted",
        activeTurnId: read === 1 ? RUNNING_TURN_ID : read === 2 ? nextTurnId : null,
        updatedAt,
        mainContentInvalidationVersion: 0,
        messages,
      } });
    });

    await page.goto(`/chat?session=${sessionId}`);
    const panel = page.getByTestId("chat-panel");
    const composer = page.getByTestId("chat-composer-input");
    const submit = page.getByTestId("chat-submit");
    await expect(submit).toHaveAccessibleName("Stop");
    await signalDemoSessionChange(page, sessionId);
    await expect(composer).toBeDisabled();
    allowNewerRunningSnapshot.resolve();
    await expect(composer).toBeEditable();

    const tags = () => envelopes.map(({ event }) => event.tags);
    const olderReport = expect.objectContaining({
      chat_operation: "stream", chat_stage: "reconcile", chat_kind: "remote-error",
    });
    if (newerTurn === "running") {
      await expect(panel).toContainText(previousFailure);
      await expect.poll(tags).toEqual([olderReport]);
    } else {
      await expect(panel).not.toContainText(previousFailure);
      expect(envelopes).toHaveLength(0);
    }
    await expect(submit).toHaveAccessibleName("Stop");

    if (newerTurn === "stopped") {
      await submit.click();
      await expect(panel).toContainText("Stopped");
      expect(stops).toBe(1);
    } else {
      await page.clock.fastForward(10_000);
      await expect(panel).toContainText(nextFailure);
    }
    await expect(panel).toContainText(partialReply);
    await expect(panel).toContainText(previousFailure);
    await expect(submit).toHaveAccessibleName("Send");
    await expect.poll(tags).toEqual(newerTurn === "stopped" ? [olderReport] : [
      newerTurn === "running" ? olderReport : expect.objectContaining({
        chat_operation: "stream", chat_stage: "poll", chat_kind: "remote-error",
      }),
      expect.objectContaining({ chat_operation: "stream", chat_stage: "poll", chat_kind: "interrupted" }),
    ]);
    if (newerTurn !== "stopped") {
      expect(envelopes[0].event.event_id).not.toBe(envelopes[1].event.event_id);
    }
    for (const { body } of envelopes) {
      for (const privateValue of [sessionId, RUNNING_TURN_ID, nextTurnId, previousFailure, nextFailure]) {
        expect(body).not.toContain(privateValue);
      }
    }
  });
}

for (const outcome of ["server failure", "user cancellation"] as const) {
  test(`reconciles an exact Stop racing a ${outcome}`, async ({ page, context, baseURL }) => {
    if (baseURL === undefined) throw new Error("Local Demo Playwright baseURL is required");

    const sessionId = "session-stop-settlement";
    const savedError = "This exact reply failed before Stop reached the server";
    const cancelled = outcome === "user cancellation";
    const envelopes = await interceptChatFailureEnvelopes(page, () => false);
    let persistedOutcome: "running" | "failed" | "cancelled" = "running";
    let stops = 0;
    let reads = 0;

    await page.clock.install();
    await mockWorkspaceDependencies(page);
    await setWorkspaceCookies(context, baseURL, "en");
    await context.addCookies([{ name: "demo", value: "true", url: baseURL }]);
    await page.route((url) => url.pathname === "/api/chat/stop", async (route) => {
      expect(route.request().postDataJSON()).toEqual({ sessionId, turnId: RUNNING_TURN_ID });
      stops += 1;
      const stopped = persistedOutcome === "running";
      if (stopped) persistedOutcome = "cancelled";
      expect(stopped).toBe(cancelled);
      await route.fulfill({ json: {
        ok: true, sessionId, turnId: RUNNING_TURN_ID, cancellationConfirmed: true,
        stopped, stillRunning: false,
      } });
    });
    await page.route((url) => url.pathname === "/api/chat", async (route) => {
      reads += 1;
      const updatedAt = Date.parse("2026-01-15T10:00:00Z") + reads;
      const messages = [snapshotMessage(RUNNING_TURN_ID, "user", "The exact Stop prompt", updatedAt, false)];
      const settled = persistedOutcome !== "running";
      if (settled) {
        messages.push(persistedOutcome === "cancelled"
          ? { ...snapshotMessage(REPLY_MESSAGE_ID, "assistant", "", updatedAt, false), content: [], isStopped: true }
          : snapshotMessage(REPLY_MESSAGE_ID, "assistant", savedError, updatedAt, true));
      }
      await route.fulfill({ json: {
        sessionId, runState: settled ? "idle" : "running", activeTurnId: settled ? null : RUNNING_TURN_ID,
        updatedAt, mainContentInvalidationVersion: 0, messages,
      } });
    });

    await page.goto(`/chat?session=${sessionId}`);
    const panel = page.getByTestId("chat-panel");
    const submit = page.getByTestId("chat-submit");
    await expect(submit).toHaveAccessibleName("Stop");
    if (!cancelled) persistedOutcome = "failed";
    await submit.click();
    await expect(panel).toContainText(cancelled ? "Stopped" : savedError);
    await expect(submit).toHaveAccessibleName("Send");
    if (!cancelled) {
      await expect.poll(() => envelopes.map(({ event }) => event.tags)).toEqual([{
        service: "web",
        app_issue: "web.chat.request_failed",
        chat_operation: "stream",
        chat_stage: "reconcile",
        chat_kind: "remote-error",
      }]);
    }
    await signalDemoSessionChange(page, sessionId);
    await expect.poll(() => reads).toBe(3);
    await expect(page.getByTestId("chat-composer-input")).toBeEditable();
    await page.clock.runFor(250);
    expect(envelopes).toHaveLength(cancelled ? 0 : 1);
    expect(stops).toBe(1);
  });
}

for (const stopNewerTurn of [false, true]) {
  test(`keeps watching a submitted turn after an older history applies on return${stopNewerTurn ? " and a newer turn is stopped before admission" : ""}`, async ({
    page, context, baseURL,
  }) => {
    if (baseURL === undefined) throw new Error("Local Demo Playwright baseURL is required");

    const sessionId = "session-late-admission-after-return";
    const prompt = "Submit before leaving the conversation";
    const newerPrompt = "Stop this turn before admission";
    const oldReply = "The old saved answer";
    const savedError = "The late accepted reply failed";
    const envelopes = await interceptChatFailureEnvelopes(page, () => false);
    const admitPost = createDeferred();
    const finishNewerPost = createDeferred();
    let turnId: string | null = null;
    let newerTurnId: string | null = null;
    let admitted = false;
    let reads = 0;

    await page.clock.install();
    await mockWorkspaceDependencies(page);
    await setWorkspaceCookies(context, baseURL, "en");
    await context.addCookies([{ name: "demo", value: "true", url: baseURL }]);
    await page.route((url) => url.pathname === "/api/chat/stop", async (route) => {
      expect(stopNewerTurn).toBe(true);
      expect(route.request().postDataJSON()).toEqual({ sessionId, turnId: newerTurnId });
      admitPost.resolve();
      await expect.poll(() => admitted).toBe(true);
      await route.fulfill({ json: {
        ok: true, sessionId, turnId: newerTurnId, cancellationConfirmed: true, stopped: false, stillRunning: false,
      } });
    });
    await page.route((url) => url.pathname === "/api/chat", async (route) => {
      if (route.request().method() === "POST") {
        const { turnId: submittedTurnId } = route.request().postDataJSON() as { turnId: string };
        if (turnId !== null) {
          expect(stopNewerTurn).toBe(true);
          newerTurnId = submittedTurnId;
          await finishNewerPost.promise;
          await route.abort();
          return;
        }
        turnId = submittedTurnId;
        await admitPost.promise;
        admitted = true;
        await route.fulfill({ status: 202, headers: { "X-Chat-Request-Acceptance": "accepted" } });
        return;
      }

      reads += 1;
      const updatedAt = Date.parse("2026-01-15T10:00:00Z") + reads;
      const messages = [
        snapshotMessage(RUNNING_TURN_ID, "user", "Earlier prompt", updatedAt, false),
        snapshotMessage(PREVIOUS_MESSAGE_ID, "assistant", oldReply, updatedAt, false),
      ];
      if (admitted && turnId !== null) {
        messages.push(
          snapshotMessage(turnId, "user", prompt, updatedAt, false),
          snapshotMessage(REPLY_MESSAGE_ID, "assistant", savedError, updatedAt, true),
        );
      }
      await route.fulfill({ json: {
        sessionId, runState: stopNewerTurn && admitted ? "interrupted" : "idle", activeTurnId: null, updatedAt,
        mainContentInvalidationVersion: 0, messages,
      } });
    });

    await page.goto(`/chat?session=${sessionId}`);
    const panel = page.getByTestId("chat-panel");
    const composer = page.getByTestId("chat-composer-input");
    await expect(panel).toContainText(oldReply);
    await composer.fill(prompt);
    await page.getByTestId("chat-submit").click();
    await expect.poll(() => turnId).not.toBeNull();

    await page.getByTestId("chat-new").click();
    await expect(page).toHaveURL((url) => !url.searchParams.has("session"));
    await expect(panel).not.toContainText(oldReply);
    await page.goBack();
    await expect(page).toHaveURL((url) => url.searchParams.get("session") === sessionId);
    await expect(panel).toContainText(oldReply);
    await expect(panel).not.toContainText(prompt);
    expect(reads).toBe(2);
    expect(admitted).toBe(false);
    expect(envelopes).toHaveLength(0);

    if (stopNewerTurn) {
      await composer.fill(newerPrompt);
      const submit = page.getByTestId("chat-submit");
      await submit.click();
      await expect.poll(() => newerTurnId).not.toBeNull();
      await expect(submit).toHaveAccessibleName("Stop");
      await submit.click();
      await expect(panel).toContainText("Stopped");
      await expect(panel).toContainText(newerPrompt);
      finishNewerPost.resolve();
    } else {
      admitPost.resolve();
      await expect.poll(() => admitted).toBe(true);
      await signalDemoSessionChange(page, sessionId);
    }
    await expect(panel).toContainText(prompt);
    await expect(panel).toContainText(savedError);
    const reportTags = () => envelopes.map(({ event }) => event.tags);
    await expect.poll(reportTags).toEqual([{
      service: "web",
      app_issue: "web.chat.request_failed",
      chat_operation: "stream",
      chat_stage: "reconcile",
      chat_kind: stopNewerTurn ? "interrupted" : "remote-error",
    }]);
    await signalDemoSessionChange(page, sessionId);
    await expect.poll(() => reads).toBe(4);
    await expect(composer).toBeEditable();
    await page.clock.runFor(250);
    expect(envelopes).toHaveLength(1);
  });
}

test("reports a followed failure only when history becomes visible after a pending send", async ({
  page, context, baseURL,
}) => {
  if (baseURL === undefined) throw new Error("Local Demo Playwright baseURL is required");

  const sessionId = "session-pending-send-visible-error";
  const priorFailure = "An unrelated historical reply failed";
  const followedFailure = "A followed reply failed while the local send was pending";
  const prompt = "Local prompt awaiting admission";
  const nextTurnId = "00000000-0000-4000-8000-000000000004";
  const priorTurnId = "00000000-0000-4000-8000-000000000005";
  const envelopes = await interceptChatFailureEnvelopes(page, () => false);
  const allowPostResponse = createDeferred();
  const allowFirstRemoteSnapshot = createDeferred();
  const allowSecondRemoteSnapshot = createDeferred();
  let submittedTurnId: string | null = null;
  let reads = 0;

  await page.clock.install();
  await mockWorkspaceDependencies(page);
  await setWorkspaceCookies(context, baseURL, "en");
  await context.addCookies([{ name: "demo", value: "true", url: baseURL }]);
  await page.route((url) => url.pathname === "/api/chat", async (route) => {
    if (route.request().method() === "POST") {
      const request = route.request().postDataJSON() as { turnId: string };
      submittedTurnId = request.turnId;
      await allowPostResponse.promise;
      await route.fulfill({
        status: 202,
        headers: { "X-Chat-Request-Acceptance": "accepted", "X-Chat-Session-Id": sessionId },
      });
      return;
    }

    reads += 1;
    const read = reads;
    if (read === 2) await allowFirstRemoteSnapshot.promise;
    if (read === 3) await allowSecondRemoteSnapshot.promise;
    const updatedAt = Date.parse("2026-01-15T10:00:00Z") + read;
    const messages = [
      snapshotMessage(priorTurnId, "user", "Earlier prompt", updatedAt, false),
      snapshotMessage(PREVIOUS_MESSAGE_ID, "assistant", priorFailure, updatedAt, true),
    ];
    if (read >= 2) {
      messages.push(snapshotMessage(RUNNING_TURN_ID, "user", "Followed prompt", updatedAt, false));
    }
    if (read >= 3) {
      messages.push(
        snapshotMessage(REPLY_MESSAGE_ID, "assistant", followedFailure, updatedAt, true),
        snapshotMessage(nextTurnId, "user", "Newer remote prompt", updatedAt, false),
      );
    }
    if (read >= 4 && submittedTurnId !== null) {
      messages.push(snapshotMessage(submittedTurnId, "user", prompt, updatedAt, false));
    }
    await route.fulfill({ json: {
      sessionId,
      runState: read === 1 ? "idle" : "running",
      activeTurnId: read === 1 ? null : read === 2 ? RUNNING_TURN_ID : read === 3 ? nextTurnId : submittedTurnId,
      updatedAt,
      mainContentInvalidationVersion: 0,
      messages,
    } });
  });

  await page.goto(`/chat?session=${sessionId}`);
  const panel = page.getByTestId("chat-panel");
  const composer = page.getByTestId("chat-composer-input");
  await expect(panel).toContainText(priorFailure);
  await composer.fill(prompt);
  await page.getByTestId("chat-submit").click();
  await expect.poll(() => submittedTurnId).not.toBeNull();

  for (const allowSnapshot of [allowFirstRemoteSnapshot, allowSecondRemoteSnapshot]) {
    await signalDemoSessionChange(page, sessionId);
    await expect(composer).toBeDisabled();
    allowSnapshot.resolve();
    await expect(composer).toBeEditable();
    await page.clock.runFor(250);
    await expect(panel).not.toContainText(followedFailure);
    expect(envelopes).toHaveLength(0);
  }
  expect(reads).toBe(3);

  allowPostResponse.resolve();
  await expect(panel).toContainText(followedFailure);
  await expect.poll(() => envelopes.map(({ event }) => event.tags)).toEqual([
    expect.objectContaining({ chat_operation: "stream", chat_stage: "reconcile", chat_kind: "remote-error" }),
  ]);
  await signalDemoSessionChange(page, sessionId);
  await expect.poll(() => reads).toBe(5);
  await expect(composer).toBeEditable();
  await page.clock.runFor(250);
  expect(envelopes).toHaveLength(1);
});

test("reports a malformed SSE payload shown in a new draft with safe response metadata", async ({
  page, context, baseURL,
}) => {
  if (baseURL === undefined) throw new Error("Local Demo Playwright baseURL is required");

  const privatePrompt = "Private malformed-stream prompt";
  const requestId = "c0ffeedd-abcd-4123-8abc-0123456789ab";
  const envelopes = await interceptChatFailureEnvelopes(page, () => false);
  await mockWorkspaceDependencies(page);
  await setWorkspaceCookies(context, baseURL, "en");
  await context.addCookies([{ name: "demo", value: "true", url: baseURL }]);
  await page.route("**/api/chat/new", (route) => route.fulfill({
    headers: { "Content-Type": "text/event-stream", "X-Request-Id": requestId },
    body: "data: null\n\n",
  }));

  await page.goto("/chat");
  await page.getByTestId("chat-composer-input").fill(privatePrompt);
  await page.getByTestId("chat-submit").click();
  await expect(page.getByTestId("chat-panel")).toContainText("No response stream available");
  await expect.poll(() => envelopes.map(({ event }) => event.tags)).toEqual([{
    service: "web",
    app_issue: "web.chat.request_failed",
    chat_operation: "stream",
    chat_stage: "decode",
    chat_kind: "invalid-response",
    http_status: 200,
  }]);
  expect(envelopes[0].event.extra).toEqual({ request_id: requestId });
  expect(envelopes[0].body).not.toContain(privatePrompt);
});

for (const laterTurn of ["absent", "interrupted"] as const) {
  test(`keeps a malformed adopted stream quiet when history restores the reply and a later turn is ${laterTurn}`, async ({
    page, context, baseURL,
  }) => {
    if (baseURL === undefined) throw new Error("Local Demo Playwright baseURL is required");

    const sessionId = "session-adopted-malformed-stream";
    const prompt = "Prompt for the adopted session";
    const savedReply = "The adopted session recovered its saved answer";
    const laterError = "Only the later turn was interrupted";
    const envelopes = await interceptChatFailureEnvelopes(page, () => false);
    let snapshotReads = 0;

    await page.clock.install();
    await mockWorkspaceDependencies(page);
    await setWorkspaceCookies(context, baseURL, "en");
    await context.addCookies([{ name: "demo", value: "true", url: baseURL }]);
    await page.route("**/api/chat/new", (route) => route.fulfill({
      headers: { "Content-Type": "text/event-stream", "X-Chat-Session-Id": sessionId },
      body: "data: null\n\n",
    }));
    await page.route((url) => url.pathname === "/api/chat", async (route) => {
      snapshotReads += 1;
      const updatedAt = Date.parse("2026-01-15T10:00:00Z") + snapshotReads;
      const messages = [
        snapshotMessage(RUNNING_TURN_ID, "user", prompt, updatedAt, false),
        snapshotMessage(REPLY_MESSAGE_ID, "assistant", savedReply, updatedAt, false),
      ];
      if (laterTurn === "interrupted") {
        messages.push(
          snapshotMessage("00000000-0000-4000-8000-000000000004", "user", "A later prompt", updatedAt, false),
          snapshotMessage("00000000-0000-4000-8000-000000000005", "assistant", laterError, updatedAt, true),
        );
      }
      await route.fulfill({ json: {
        sessionId,
        runState: laterTurn === "interrupted" ? "interrupted" : "idle",
        activeTurnId: null,
        updatedAt,
        mainContentInvalidationVersion: 0,
        messages,
      } });
    });

    await page.goto("/chat");
    await page.getByTestId("chat-composer-input").fill(prompt);
    await page.getByTestId("chat-submit").click();
    await expect(page).toHaveURL((url) => url.searchParams.get("session") === sessionId);
    const panel = page.getByTestId("chat-panel");
    await expect(panel).toContainText(savedReply);
    if (laterTurn === "interrupted") {
      await expect(panel).toContainText(laterError);
    }
    await expect(panel).not.toContainText("No response stream available");
    await expect(page.getByTestId("chat-submit")).toHaveAccessibleName("Send");
    await page.clock.runFor(250);
    expect(snapshotReads).toBe(1);
    expect(envelopes).toHaveLength(0);
  });
}

for (const delivery of ["never persists", "is accepted late"] as const) {
  test(`recovers history while the submitted turn ${delivery}`, async ({ page, context, baseURL }) => {
    if (baseURL === undefined) {
      throw new Error("Local Demo Playwright baseURL is required");
    }
    const sessionId = "session-snapshot-ambiguous";
    const prompt = "Keep this exact prompt.";
    const earlierReply = "Previously saved answer.";
    const finalReply = "This reply arrived late.";
    const lateAcceptance = delivery === "is accepted late";
    const submitted = createDeferred();
    const releasePost = createDeferred();
    const startedAt = Date.parse("2026-01-15T10:00:00Z");
    const savedMessage = (messageId: string, role: "user" | "assistant", text: string) => ({
      messageId,
      role,
      content: [{ type: "text", text }],
      timestamp: startedAt,
      isError: false,
      isStopped: false,
    });
    let turnId: string | null = null;
    let reads = 0;
    let posts = 0;
    let stops = 0;

    await page.clock.install();
    await mockWorkspaceDependencies(page);
    await page.route((url) => url.pathname === "/api/chat/stop", async (route): Promise<void> => {
      expect(route.request().method()).toBe("POST");
      expect(route.request().postDataJSON()).toEqual({ sessionId, turnId });
      stops += 1;
      await route.fulfill({
        json: { ok: true, sessionId, turnId, cancellationConfirmed: true, stopped: false, stillRunning: false },
      });
    });
    await page.route((url) => url.pathname === "/api/chat", async (route): Promise<void> => {
      if (route.request().method() === "POST") {
        posts += 1;
        const request = route.request().postDataJSON() as { sessionId: string; turnId: string };
        expect(request.sessionId).toBe(sessionId);
        turnId = request.turnId;
        submitted.resolve();
        if (lateAcceptance) {
          await releasePost.promise;
        }
        await route.abort("connectionreset");
        return;
      }

      expect(new URL(route.request().url()).searchParams.get("sessionId")).toBe(sessionId);
      reads += 1;
      if (reads === 2 || reads === 3 || (!lateAcceptance && (reads === 6 || reads === 7))) {
        await route.fulfill({ status: 503, body: "Synthetic history failure" });
        return;
      }

      const messages = [savedMessage(PREVIOUS_MESSAGE_ID, "assistant", earlierReply)];
      const acceptedTurnId = lateAcceptance && reads >= 5 ? turnId : null;
      if (acceptedTurnId !== null) {
        messages.push(
          savedMessage(acceptedTurnId, "user", prompt),
          savedMessage(REPLY_MESSAGE_ID, "assistant", finalReply),
        );
      }
      await route.fulfill({
        json: {
          sessionId,
          runState: "idle",
          activeTurnId: null,
          updatedAt: acceptedTurnId === null ? startedAt : startedAt + 1,
          mainContentInvalidationVersion: 0,
          messages,
        },
      });
    });

    await setWorkspaceCookies(context, baseURL, "en");
    await context.addCookies([{ name: "demo", value: "true", url: baseURL }]);
    await page.goto(`/chat?session=${sessionId}`, { waitUntil: "domcontentloaded" });
    const panel = page.getByTestId("chat-panel");
    const composer = page.getByTestId("chat-composer-input");
    const submit = page.getByTestId("chat-submit");
    const notice = page.getByTestId("chat-snapshot-notice");
    const retry = page.getByTestId("chat-snapshot-retry");
    await expect(panel).toContainText(earlierReply);
    await composer.fill(prompt);
    await submit.click();
    await submitted.promise;
    if (lateAcceptance) {
      await signalDemoSessionChange(page, sessionId);
    }
    await expect(notice).toBeVisible();
    expect(reads).toBe(3);
    await expect(submit).toHaveAccessibleName("Stop");
    await expect(submit).toBeEnabled();
    await expect(composer).toBeDisabled();

    if (lateAcceptance) {
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
    } else {
      await panel.getByRole("button", { name: "Copy chat", exact: true }).click();
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain(prompt);
      await retry.click();
    }
    await expect(notice).toHaveCount(0);
    expect(reads).toBe(4);
    await expect(panel).toContainText(earlierReply);
    await expect(panel).toContainText(prompt);
    await expect(submit).toHaveAccessibleName("Stop");
    await expect(submit).toBeEnabled();
    expect(posts).toBe(1);

    if (lateAcceptance) {
      await page.clock.fastForward(10_000);
      await expect(panel).toContainText(finalReply);
      const postFinished = page.waitForEvent("requestfailed", {
        predicate: (request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/chat",
      });
      releasePost.resolve();
      await postFinished;
      expect(stops).toBe(0);
      expect(reads).toBe(5);
    } else {
      await page.clock.fastForward(10_000);
      await expect.poll(() => reads).toBe(5);
      await expect(submit).toHaveAccessibleName("Stop");
      expect(posts).toBe(1);

      await submit.click();
      await expect(notice).toBeVisible();
      expect(stops).toBe(1);
      expect(reads).toBe(7);
      await expect(panel).toContainText(prompt);
      await retry.click();
      await expect(panel).toContainText("Stopped");
      expect(reads).toBe(8);
    }

    await expect(notice).toHaveCount(0);
    await expect(composer).toBeEditable();
    await expect(submit).toHaveAccessibleName("Send");
    await expect(panel.getByText(prompt, { exact: true })).toHaveCount(1);
    expect(posts).toBe(1);
  });
}

type SnapshotStreamTestWindow = Window & {
  __finishSnapshotTestStream?: () => void;
};

test("stops another tab's exact turn immediately after a late POST rejection", async ({ page, context, baseURL }) => {
  if (baseURL === undefined) {
    throw new Error("Local Demo Playwright baseURL is required");
  }
  const sessionId = "session-snapshot-conflict";
  const otherReply = "This answer was saved by the other tab.";
  const submitted = createDeferred();
  const releasePost = createDeferred();
  const releaseOtherRunSnapshot = createDeferred();
  let reads = 0;
  let posts = 0;
  let stops = 0;

  await page.clock.install();
  await mockWorkspaceDependencies(page);
  await page.route((url) => url.pathname === "/api/chat/stop", async (route): Promise<void> => {
    expect(route.request().postDataJSON()).toEqual({ sessionId, turnId: RUNNING_TURN_ID });
    expect(reads).toBe(2);
    stops += 1;
    await route.fulfill({ json: {
      ok: true, sessionId, turnId: RUNNING_TURN_ID, cancellationConfirmed: true, stopped: true, stillRunning: false,
    } });
  });
  await page.route((url) => url.pathname === "/api/chat", async (route): Promise<void> => {
    if (route.request().method() === "POST") {
      posts += 1;
      expect(route.request().postDataJSON()).toMatchObject({
        sessionId,
        turnId: expect.not.stringMatching(RUNNING_TURN_ID),
      });
      submitted.resolve();
      await releasePost.promise;
      await route.fulfill({ status: 409, body: "Chat session already has an active response" });
      return;
    }
    expect(new URL(route.request().url()).searchParams.get("sessionId")).toBe(sessionId);
    reads += 1;
    if (reads === 2) {
      await releaseOtherRunSnapshot.promise;
    }
    const isRunning = reads > 1 && stops === 0;
    const updatedAt = Date.parse("2026-01-15T10:00:00Z") + reads;
    await route.fulfill({ json: {
      sessionId,
      runState: isRunning ? "running" : "idle",
      activeTurnId: isRunning ? RUNNING_TURN_ID : null,
      updatedAt,
      mainContentInvalidationVersion: 0,
      messages: reads < 3 ? [] : [{
        messageId: REPLY_MESSAGE_ID,
        role: "assistant",
        content: [{ type: "text", text: otherReply }],
        timestamp: updatedAt,
        isError: false,
        isStopped: stops > 0,
      }],
    } });
  });

  await setWorkspaceCookies(context, baseURL, "en");
  await context.addCookies([{ name: "demo", value: "true", url: baseURL }]);
  await page.goto(`/chat?session=${sessionId}`, { waitUntil: "domcontentloaded" });
  const composer = page.getByTestId("chat-composer-input");
  const submit = page.getByTestId("chat-submit");
  const panel = page.getByTestId("chat-panel");
  await composer.fill("This local submission is rejected.");
  await submit.click();
  await submitted.promise;
  await signalDemoSessionChange(page, sessionId);
  await expect(composer).toBeDisabled();
  releaseOtherRunSnapshot.resolve();
  await expect(composer).toBeEditable();
  expect(reads).toBe(2);

  releasePost.resolve();
  await expect(panel).toContainText("Error 409");
  await expect(submit).toHaveAccessibleName("Stop");
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(submit).toHaveAccessibleName("Send");
  await expect(panel).toContainText(otherReply);
  expect(reads).toBe(3);
  expect(stops).toBe(1);
  expect(posts).toBe(1);
});

for (const delivery of ["original SSE", "history polling"] as const) {
  test(`recovers through ${delivery} after a matching running snapshot arrives before the POST headers`, async ({ page, context, baseURL }) => {
    if (baseURL === undefined) {
      throw new Error("Local Demo Playwright baseURL is required");
    }
    const sessionId = "session-snapshot-before-stream";
    const prompt = "Start streaming after the history refresh.";
    const streamedReply = "The original stream delivered this answer.";
    const savedReply = "History delivered the saved answer while the POST was still pending.";
    const submitted = createDeferred();
    const releasePost = createDeferred();
    const releaseMatchingSnapshot = createDeferred();
    const releaseReconciliation = createDeferred();
    let turnId: string | null = null;
    let reads = 0;
    let posts = 0;

    await page.clock.install();
    await mockWorkspaceDependencies(page);
    await page.route((url) => url.pathname === "/api/chat", async (route): Promise<void> => {
      if (route.request().method() === "POST") {
        posts += 1;
        const request = route.request().postDataJSON() as { sessionId: string; turnId: string };
        expect(request.sessionId).toBe(sessionId);
        turnId = request.turnId;
        submitted.resolve();
        await releasePost.promise;
        await route.fulfill({
          headers: { "Content-Type": "text/event-stream", "X-Chat-Session-Id": sessionId },
          body: `data: ${JSON.stringify({
            type: "delta", text: streamedReply, itemId: "assistant-output",
            responseIndex: 0, outputIndex: 0, contentIndex: 0, sequenceNumber: 1,
          })}\n\n`,
        });
        return;
      }
      expect(new URL(route.request().url()).searchParams.get("sessionId")).toBe(sessionId);
      reads += 1;
      if (reads === 2) {
        await releaseMatchingSnapshot.promise;
      } else if (reads === 3 && delivery === "original SSE") {
        await releaseReconciliation.promise;
      }
      const updatedAt = Date.parse("2026-01-15T10:00:00Z") + reads;
      await route.fulfill({ json: {
        sessionId,
        runState: reads === 2 ? "running" : "idle",
        activeTurnId: reads === 2 ? turnId : null,
        updatedAt,
        mainContentInvalidationVersion: 0,
        messages: turnId === null ? [] : [{
          messageId: turnId,
          role: "user",
          content: [{ type: "text", text: prompt }],
          timestamp: updatedAt,
          isError: false,
          isStopped: false,
        }, ...(reads === 3 && delivery === "history polling" ? [{
          messageId: REPLY_MESSAGE_ID,
          role: "assistant",
          content: [{ type: "text", text: savedReply }],
          timestamp: updatedAt,
          isError: false,
          isStopped: false,
        }] : [])],
      } });
    });

    await setWorkspaceCookies(context, baseURL, "en");
    await context.addCookies([{ name: "demo", value: "true", url: baseURL }]);
    await page.goto(`/chat?session=${sessionId}`, { waitUntil: "domcontentloaded" });
    const composer = page.getByTestId("chat-composer-input");
    const submit = page.getByTestId("chat-submit");
    await composer.fill(prompt);
    await submit.click();
    await submitted.promise;
    if (delivery === "history polling") {
      await page.clock.fastForward(10_000);
      expect(reads).toBe(1);
    }
    await signalDemoSessionChange(page, sessionId);
    await expect(composer).toBeDisabled();
    releaseMatchingSnapshot.resolve();
    await expect(composer).toBeEditable();
    expect(reads).toBe(2);

    const panel = page.getByTestId("chat-panel");
    try {
      if (delivery === "original SSE") {
        releasePost.resolve();
        await expect(panel).toContainText(streamedReply);
        releaseReconciliation.resolve();
      } else {
        await page.clock.fastForward(10_000);
        await expect(panel).toContainText(savedReply);
      }
      await expect(submit).toHaveAccessibleName("Send");
      expect(reads).toBe(3);
      expect(posts).toBe(1);
    } finally {
      releasePost.resolve();
      releaseReconciliation.resolve();
    }
  });
}

test("keeps the live stream owned after a matching history Retry and resumes polling on disconnect", async ({
  page,
  context,
  baseURL,
}) => {
  if (baseURL === undefined) {
    throw new Error("Local Demo Playwright baseURL is required");
  }
  const sessionId = "session-snapshot-live";
  const prompt = "Keep streaming this answer.";
  const firstChunk = "The live answer";
  const secondChunk = " kept streaming.";
  const caughtUpReply = `${firstChunk}${secondChunk} This is saved progress.`;
  const savedReply = "The answer saved after polling.";
  const releaseCaughtUpSnapshot = createDeferred();
  let reads = 0;
  let posts = 0;
  let turnId: string | null = null;

  await page.clock.install();
  await mockWorkspaceDependencies(page);
  await page.addInitScript(({ first, second }): void => {
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input, init): Promise<Response> => {
      const response = await originalFetch(input, init);
      if (input !== "/api/chat" || init?.method !== "POST") {
        return response;
      }
      const encoder = new TextEncoder();
      const chunk = (text: string, sequenceNumber: number): Uint8Array =>
        encoder.encode(`data: ${JSON.stringify({
          type: "delta",
          text,
          itemId: "assistant-output",
          responseIndex: 0,
          outputIndex: 0,
          contentIndex: 0,
          sequenceNumber,
        })}\n\n`);
      const body = new ReadableStream<Uint8Array>({
        start(controller): void {
          controller.enqueue(chunk(first, 1));
          (window as SnapshotStreamTestWindow).__finishSnapshotTestStream = (): void => {
            controller.enqueue(chunk(second, 2));
            controller.close();
          };
        },
      });
      return new Response(body, { status: response.status, headers: response.headers });
    };
  }, { first: firstChunk, second: secondChunk });
  await page.route((url) => url.pathname === "/api/chat", async (route): Promise<void> => {
    if (route.request().method() === "POST") {
      posts += 1;
      const request = route.request().postDataJSON() as { sessionId: string; turnId: string };
      expect(request.sessionId).toBe(sessionId);
      turnId = request.turnId;
      await route.fulfill({
        headers: { "Content-Type": "text/event-stream", "X-Chat-Session-Id": sessionId },
        body: "",
      });
      return;
    }
    expect(new URL(route.request().url()).searchParams.get("sessionId")).toBe(sessionId);
    reads += 1;
    if (reads === 2 || reads === 3) {
      await route.fulfill({ status: 503, body: "Synthetic cross-tab refresh failure" });
      return;
    }

    if (reads === 6) {
      await releaseCaughtUpSnapshot.promise;
    }
    const isRunning = turnId !== null && reads < 7;
    const reply = reads < 6 ? firstChunk : isRunning ? caughtUpReply : savedReply;
    const updatedAt = Date.parse("2026-01-15T10:00:00Z") + reads;
    await route.fulfill({
      json: {
        sessionId,
        runState: isRunning ? "running" : "idle",
        activeTurnId: isRunning ? turnId : null,
        updatedAt,
        mainContentInvalidationVersion: 0,
        messages: turnId === null ? [] : [
          {
            messageId: turnId,
            role: "user",
            content: [{ type: "text", text: prompt }],
            timestamp: updatedAt,
            isError: false,
            isStopped: false,
          },
          {
            messageId: REPLY_MESSAGE_ID,
            role: "assistant",
            content: [{ type: "text", text: reply }],
            timestamp: updatedAt,
            isError: false,
            isStopped: false,
          },
        ],
      },
    });
  });

  await setWorkspaceCookies(context, baseURL, "en");
  await context.addCookies([{ name: "demo", value: "true", url: baseURL }]);
  await page.goto(`/chat?session=${sessionId}`, { waitUntil: "domcontentloaded" });
  const panel = page.getByTestId("chat-panel");
  const composer = page.getByTestId("chat-composer-input");
  const notice = page.getByTestId("chat-snapshot-notice");
  await composer.fill(prompt);
  await page.getByTestId("chat-submit").click();
  await expect(panel).toContainText(firstChunk);
  await signalDemoSessionChange(page, sessionId);
  await expect(notice).toBeVisible();
  expect(reads).toBe(3);

  await page.getByTestId("chat-snapshot-retry").click();
  await expect(notice).toHaveCount(0);
  await expect(panel).toContainText(firstChunk);
  expect(reads).toBe(4);

  const reconciliationRead = page.waitForEvent("request", {
    predicate: (request) => request.method() === "GET" && new URL(request.url()).pathname === "/api/chat",
  });
  const releaseSnapshot = createDeferred();
  await page.route((url) => url.pathname === "/api/chat" && url.searchParams.has("sessionId"),
    async (route): Promise<void> => {
      await releaseSnapshot.promise;
      await route.fallback();
    });
  await page.evaluate((): void => {
    const finish = (window as SnapshotStreamTestWindow).__finishSnapshotTestStream;
    if (finish === undefined) {
      throw new Error("The live chat stream was not initialized");
    }
    finish();
  });
  await expect(panel).toContainText(firstChunk + secondChunk);
  await reconciliationRead;
  const shorterSnapshot = page.waitForResponse((response) =>
    response.request().method() === "GET" && new URL(response.url()).pathname === "/api/chat");
  releaseSnapshot.resolve();
  await (await shorterSnapshot).finished();
  await page.clock.fastForward(10_000);
  await expect.poll(() => reads).toBe(6);
  await expect(panel).toContainText(firstChunk + secondChunk);
  await expect(page.getByTestId("chat-submit")).toHaveAccessibleName("Stop");
  releaseCaughtUpSnapshot.resolve();
  await expect(panel).toContainText(caughtUpReply);

  await page.clock.fastForward(10_000);
  await expect(panel).toContainText(savedReply);
  expect(reads).toBe(7);
  expect(posts).toBe(1);
});

test("preserves the adopted draft reply until the saved first answer arrives", async ({ page, context, baseURL }) => {
  if (baseURL === undefined) {
    throw new Error("Local Demo Playwright baseURL is required");
  }
  const sessionId = "session-snapshot-adopted-draft";
  const prompt = "Start a new chat.";
  const shorterReply = "The first answer";
  const streamedReply = `${shorterReply} has more visible text.`;
  const finalReply = "The saved final reply supersedes the streamed draft.";
  const newerTurnError = "A later turn was independently interrupted.";
  const releaseRunningSnapshot = createDeferred();
  const releaseFinalSnapshot = createDeferred();
  let reads = 0;
  let posts = 0;

  await page.clock.install();
  await mockWorkspaceDependencies(page);
  await page.route((url) => url.pathname === "/api/chat/new", async (route): Promise<void> => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toMatchObject({
      content: [{ type: "text", text: prompt }],
    });
    posts += 1;
    await route.fulfill({
      headers: { "Content-Type": "text/event-stream", "X-Chat-Session-Id": sessionId },
      body: `data: ${JSON.stringify({
        type: "delta", text: streamedReply, itemId: "assistant-output",
        responseIndex: 0, outputIndex: 0, contentIndex: 0, sequenceNumber: 1,
      })}\n\n`,
    });
  });
  await page.route((url) => url.pathname === "/api/chat", async (route): Promise<void> => {
    expect(route.request().method()).toBe("GET");
    expect(new URL(route.request().url()).searchParams.get("sessionId")).toBe(sessionId);
    reads += 1;
    const isRunning = reads === 1;
    await (isRunning ? releaseRunningSnapshot : releaseFinalSnapshot).promise;
    const updatedAt = Date.parse("2026-01-15T10:00:00Z") + reads;
    await route.fulfill({ json: {
      sessionId,
      runState: isRunning ? "running" : "interrupted",
      activeTurnId: isRunning ? RUNNING_TURN_ID : null,
      updatedAt,
      mainContentInvalidationVersion: 0,
      messages: [
        {
          messageId: RUNNING_TURN_ID,
          role: "user",
          content: [{ type: "text", text: prompt }],
          timestamp: updatedAt,
          isError: false,
          isStopped: false,
        },
        {
          messageId: REPLY_MESSAGE_ID,
          role: "assistant",
          content: [{ type: "text", text: isRunning ? shorterReply : finalReply }],
          timestamp: updatedAt,
          isError: false,
          isStopped: false,
        },
        ...(isRunning ? [] : [
          snapshotMessage(PREVIOUS_MESSAGE_ID, "user", "A later prompt", updatedAt, false),
          snapshotMessage("00000000-0000-4000-8000-000000000004", "assistant", newerTurnError, updatedAt, true),
        ]),
      ],
    } });
  });

  await setWorkspaceCookies(context, baseURL, "en");
  await context.addCookies([{ name: "demo", value: "true", url: baseURL }]);
  await page.goto("/chat", { waitUntil: "domcontentloaded" });
  const panel = page.getByTestId("chat-panel");
  const submit = page.getByTestId("chat-submit");
  await page.getByTestId("chat-composer-input").fill(prompt);
  await submit.click();

  try {
    await expect(panel.getByText(streamedReply, { exact: true })).toBeVisible();
    await expect.poll(() => reads).toBe(1);
    const runningSnapshot = page.waitForResponse((response) =>
      response.request().method() === "GET" && new URL(response.url()).pathname === "/api/chat");
    releaseRunningSnapshot.resolve();
    await (await runningSnapshot).finished();

    await page.clock.fastForward(10_000);
    await expect.poll(() => reads).toBe(2);
    await expect(panel.getByText(streamedReply, { exact: true })).toBeVisible();
    await expect(submit).toHaveAccessibleName("Stop");

    releaseFinalSnapshot.resolve();
    await expect(panel.getByText(finalReply, { exact: true })).toBeVisible();
    await expect(panel).toContainText(newerTurnError);
    await expect(panel).not.toContainText(streamedReply);
    await expect(submit).toHaveAccessibleName("Send");
    expect(posts).toBe(1);
  } finally {
    releaseRunningSnapshot.resolve();
    releaseFinalSnapshot.resolve();
  }
});

for (const hasNewerTurn of [false, true]) {
  const scenario = hasNewerTurn ? "with a newer running turn" : "with no newer turn";
  test(`keeps the live text and saved error for the exact interrupted reply ${scenario}`, async ({
    page, context, baseURL,
  }) => {
    if (baseURL === undefined) throw new Error("Local Demo Playwright baseURL is required");

    const sessionId = "session-snapshot-interrupted-reply";
    const shorterReply = "The streamed answer";
    const streamedReply = `${shorterReply} extended past the saved draft.`;
    const savedError = "The server restarted before the answer finished.";
    const errorWithoutDraft = "The server restarted before writing a draft.";
    const newerTurnId = "00000000-0000-4000-8000-000000000004";
    const newerReplyId = "00000000-0000-4000-8000-000000000005";
    const newerPrompt = "Write a follow-up";
    const newerReply = "This is the saved follow-up.";
    const streamPosition = {
      itemId: "assistant-output",
      responseIndex: 0,
      outputIndex: 0,
      contentIndex: 0,
      sequenceNumber: 1,
    };
    const envelopes = await interceptChatFailureEnvelopes(page, () => false);
    let includeDraft = true;
    let reads = 0;

    await mockWorkspaceDependencies(page);
    await setWorkspaceCookies(context, baseURL, "en");
    await context.addCookies([{ name: "demo", value: "true", url: baseURL }]);
    await page.route((url) => url.pathname === "/api/chat", async (route) => {
      expect(route.request().method()).toBe("GET");
      expect(new URL(route.request().url()).searchParams.get("sessionId")).toBe(sessionId);
      reads += 1;
      const updatedAt = Date.parse("2026-01-15T10:00:00Z") + reads;
      const messages = [snapshotMessage(RUNNING_TURN_ID, "user", "Write an answer", updatedAt, false)];
      if (includeDraft) {
        messages.push({
          ...snapshotMessage(REPLY_MESSAGE_ID, "assistant", shorterReply, updatedAt, false),
          content: [{ type: "text", text: shorterReply, streamPosition }],
        });
      }
      messages.push(snapshotMessage(
        PREVIOUS_MESSAGE_ID, "assistant", includeDraft ? savedError : errorWithoutDraft, updatedAt, true,
      ));
      if (hasNewerTurn) {
        messages.push(snapshotMessage(newerTurnId, "user", newerPrompt, updatedAt, false));
        if (!includeDraft) {
          messages.push(snapshotMessage(newerReplyId, "assistant", newerReply, updatedAt, false));
        }
      }
      const newerTurnIsRunning = hasNewerTurn && includeDraft;
      await route.fulfill({ json: {
        sessionId,
        runState: newerTurnIsRunning ? "running" : hasNewerTurn ? "idle" : "interrupted",
        activeTurnId: newerTurnIsRunning ? newerTurnId : null,
        updatedAt,
        mainContentInvalidationVersion: 0,
        messages,
      } });
    });

    await page.goto("/chat");
    const panel = page.getByTestId("chat-panel");
    const submit = page.getByTestId("chat-submit");
    const composer = page.getByTestId("chat-composer-input");
    await expect(composer).toBeEditable();
    await page.evaluate(({ sessionId, streamedReply, streamPosition }): void => {
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (input, init): Promise<Response> => {
        if (input !== "/api/chat/new" || init?.method !== "POST") {
          return originalFetch(input, init);
        }
        const body = new ReadableStream<Uint8Array>({
          start(controller): void {
            const frame = JSON.stringify({ type: "delta", text: streamedReply, ...streamPosition });
            controller.enqueue(new TextEncoder().encode(`data: ${frame}\n\n`));
            init.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
          },
        });
        return new Response(body, {
          headers: { "Content-Type": "text/event-stream", "X-Chat-Session-Id": sessionId },
        });
      };
    }, { sessionId, streamedReply, streamPosition });
    await composer.fill("Write an answer");
    await submit.click();
    await expect(panel).toContainText(streamedReply);
    await expect(submit).toHaveAccessibleName("Stop");
    expect(reads).toBe(0);
    expect(envelopes).toHaveLength(0);

    await signalDemoSessionChange(page, sessionId);
    await expect(panel.getByText(savedError, { exact: true })).toBeVisible();
    await expect(panel.getByText(streamedReply, { exact: true })).toBeVisible();
    await expect(submit).toHaveAccessibleName(hasNewerTurn ? "Stop" : "Send");
    const replyTags = {
      chat_operation: "stream",
      chat_stage: "reconcile",
      chat_kind: hasNewerTurn ? "remote-error" : "interrupted",
    };
    await expect.poll(() => envelopes.map(({ event }) => event.tags)).toEqual([
      expect.objectContaining(replyTags),
    ]);
    for (const privateValue of [sessionId, RUNNING_TURN_ID, streamedReply, savedError]) {
      expect(envelopes[0].body).not.toContain(privateValue);
    }

    includeDraft = false;
    await signalDemoSessionChange(page, sessionId);
    await expect(panel).toContainText(errorWithoutDraft);
    await expect(panel.getByText(streamedReply, { exact: true })).toBeVisible();
    if (hasNewerTurn) {
      await expect(panel).toContainText(newerPrompt);
      await expect(panel).toContainText(newerReply);
    }
    await expect(submit).toHaveAccessibleName("Send");
    expect(envelopes).toHaveLength(1);
  });
}

test("reports the exact followed reply only when the workspace sidebar reopens", { tag: "@workspace" }, async ({
  page, context, baseURL,
}) => {
  if (baseURL === undefined) throw new Error("Local Demo Playwright baseURL is required");

  const sessionId = "session-sidebar-followed-turn";
  const prompt = "Follow my sidebar reply";
  const partialReply = "The sidebar reply is running.";
  const savedError = "The followed sidebar reply was interrupted.";
  const historicalError = "An unfollowed historical reply failed.";
  const historicalTurnId = "00000000-0000-4000-8000-000000000004";
  const historicalReplyId = "00000000-0000-4000-8000-000000000005";
  const releaseReopenedSnapshot = createDeferred();
  const envelopes = await interceptChatFailureEnvelopes(page, () => false);
  let running = true;
  let reads = 0;

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.clock.install();
  await mockWorkspaceDependencies(page);
  await page.addInitScript((invalidationChannel): void => {
    const post = BroadcastChannel.prototype.postMessage;
    BroadcastChannel.prototype.postMessage = function (message: InvalidationMessage): void {
      if (this.name === invalidationChannel && message.version === 1) {
        // Queue a discrete close in the same task as the snapshot update.
        document.querySelector<HTMLButtonElement>('[data-testid="chat-sidebar-close"]')?.click();
      }
      post.call(this, message);
    };
  }, INVALIDATION_STORAGE_KEY);
  await setWorkspaceCookies(context, baseURL, "en");
  await context.addCookies([{ name: "chat-open", value: "true", url: baseURL }]);
  await page.route(/\/api\/chat\/sessions\?/u, async (route) => {
    await fulfillCatalog(route, [{
      sessionId,
      title: prompt,
      lastMessageAt: new Date().toISOString(),
      status: running ? "running" : "interrupted",
      mainContentInvalidationVersion: 0,
    }]);
  });
  await page.route((url) => url.pathname === "/api/chat", async (route) => {
    expect(route.request().method()).toBe("GET");
    expect(new URL(route.request().url()).searchParams.get("sessionId")).toBe(sessionId);
    reads += 1;
    if (reads > 2) {
      await releaseReopenedSnapshot.promise;
    }
    const updatedAt = Date.parse("2026-01-15T10:00:00Z") + reads;
    const messages = [
      snapshotMessage(historicalTurnId, "user", "Historical prompt", updatedAt, false),
      snapshotMessage(historicalReplyId, "assistant", historicalError, updatedAt, true),
      snapshotMessage(RUNNING_TURN_ID, "user", prompt, updatedAt, false),
      snapshotMessage(REPLY_MESSAGE_ID, "assistant", running ? partialReply : savedError, updatedAt, !running),
    ];
    await route.fulfill({ json: {
      sessionId,
      runState: running ? "running" : "interrupted",
      activeTurnId: running ? RUNNING_TURN_ID : null,
      updatedAt,
      mainContentInvalidationVersion: running ? 0 : 1,
      messages,
    } });
  });

  await page.goto("/");
  const panel = page.getByTestId("chat-panel");
  const close = page.getByTestId("chat-sidebar-close");
  const open = page.getByTestId("chat-sidebar-open");
  await expect(panel).toContainText(partialReply);
  await expect(panel).toContainText(historicalError);
  expect(reads).toBe(1);

  try {
    running = false;
    await page.clock.fastForward(10_000);
    await expect(panel).toHaveCount(0);
    await page.clock.runFor(250);
    expect(reads).toBe(2);
    expect(envelopes).toHaveLength(0);

    await open.click();
    await expect.poll(() => reads).toBeGreaterThan(2);
    await expect(panel).not.toContainText(savedError);
    expect(envelopes).toHaveLength(0);

    releaseReopenedSnapshot.resolve();
    await expect(panel).toContainText(savedError);
    await expect(panel).toContainText(historicalError);
    await expect.poll(() => envelopes.map(({ event }) => event.tags)).toEqual([
      expect.objectContaining({ chat_operation: "stream", chat_stage: "bootstrap", chat_kind: "interrupted" }),
    ]);

    await close.click();
    await expect(panel).toHaveCount(0);
    await open.click();
    await expect(panel).toContainText(savedError);
    await page.clock.runFor(250);
    expect(envelopes).toHaveLength(1);
    for (const privateValue of [sessionId, RUNNING_TURN_ID, historicalTurnId, partialReply, savedError, historicalError]) {
      expect(envelopes[0].body).not.toContain(privateValue);
    }
  } finally {
    releaseReopenedSnapshot.resolve();
  }
});

test("online retries exhausted chat bootstrap and New aborts the retry", async ({
  page,
  context,
  baseURL,
}) => {
  if (baseURL === undefined) {
    throw new Error("Local Demo Playwright baseURL is required");
  }

  const sessionId = "session-disconnected";
  const reconnectedRead = createDeferred();
  const releaseReconnectedRead = createDeferred();
  let firstSessionRequests = 0;
  let posts = 0;
  await mockWorkspaceDependencies(page);
  await page.route((url) => url.pathname === "/api/chat", async (route): Promise<void> => {
    if (route.request().method() === "POST") {
      posts += 1;
      await route.abort();
      return;
    }
    expect(new URL(route.request().url()).searchParams.get("sessionId")).toBe(sessionId);
    firstSessionRequests += 1;
    if (firstSessionRequests === 3) {
      reconnectedRead.resolve();
      await releaseReconnectedRead.promise;
    }
    await route.abort("connectionreset");
  });

  await setWorkspaceCookies(context, baseURL, "en");
  await context.addCookies([{ name: "demo", value: "true", url: baseURL }]);
  await page.goto(`/chat?session=${sessionId}`, { waitUntil: "domcontentloaded" });
  const notice = page.getByTestId("chat-snapshot-notice");
  await expect(notice).toBeVisible();
  expect(firstSessionRequests).toBe(2);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await reconnectedRead.promise;
  await expect(notice).toBeVisible();

  const failedOldRead = page.waitForEvent("requestfailed", {
    predicate: (request) => request.url().includes(`sessionId=${sessionId}`),
  });
  await page.getByTestId("chat-new").click();
  await expect(page).toHaveURL((url) => !url.searchParams.has("session"));
  await expect(page.getByTestId("chat-composer-input")).toBeEditable();
  releaseReconnectedRead.resolve();
  await failedOldRead;
  await expect(notice).toHaveCount(0);
  expect(posts).toBe(0);
  expect(firstSessionRequests).toBe(3);
});

test("activates accessible history, local New, and fullscreen navigation without stopping another run", { tag: "@workspace" }, async ({
  page,
  context,
  baseURL,
}) => {
  if (baseURL === undefined) {
    throw new Error("Local Demo Playwright baseURL is required");
  }

  const runningSessionId = "session-history-running";
  const recentSessionId = "session-history-recent";
  const oldActivity = new Date(
    Date.now() - (8 * 60 * 60 * 1000),
  ).toISOString();
  const sessions: ReadonlyArray<CatalogSession> = [
    {
      sessionId: runningSessionId,
      title: "Running session with a deliberately long one-line title",
      lastMessageAt: oldActivity,
      status: "running",
      mainContentInvalidationVersion: 0,
    },
    {
      sessionId: recentSessionId,
      title: "Recent historical session",
      lastMessageAt: oldActivity,
      status: "idle",
      mainContentInvalidationVersion: 0,
    },
  ];
  let catalogRequestCount = 0;
  let createRequestCount = 0;
  let stopRequestCount = 0;

  await mockWorkspaceDependencies(page);
  page.on("request", (request): void => {
    const requestUrl = new URL(request.url());
    if (request.method() === "POST" && requestUrl.pathname === "/api/chat") {
      createRequestCount += 1;
    }
    if (
      request.method() === "POST"
      && requestUrl.pathname === "/api/chat/stop"
    ) {
      stopRequestCount += 1;
    }
  });
  await page.route(/\/api\/chat\/sessions\?/u, async (route): Promise<void> => {
    catalogRequestCount += 1;
    if (catalogRequestCount === 2) {
      await route.fulfill({
        status: 503,
        contentType: "text/plain",
        body: "Temporary catalog failure",
      });
      return;
    }
    await fulfillCatalog(route, sessions);
  });
  await page.route(
    /\/api\/chat\?sessionId=/u,
    async (route): Promise<void> => {
      const sessionId = new URL(route.request().url()).searchParams.get(
        "sessionId",
      );
      if (sessionId !== runningSessionId && sessionId !== recentSessionId) {
        throw new Error(
          `Unexpected chat history snapshot sessionId: ${String(sessionId)}`,
        );
      }
      await fulfillSnapshot(
        route,
        sessionId,
        sessionId === runningSessionId ? "running" : "idle",
      );
    },
  );

  await setWorkspaceCookies(context, baseURL, "en");
  await page.goto(`/chat?session=${runningSessionId}`, {
    waitUntil: "domcontentloaded",
  });
  await expect(page.getByTestId("chat-composer-input")).toBeEditable();

  const historyButton = page.getByTestId("chat-history-open");
  await expect(historyButton).toHaveAccessibleName(/1 running/u);
  await expect(page.getByTestId("chat-history-running-count")).toHaveText("1");
  await historyButton.click();

  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByTestId("chat-history-error")).toBeVisible();
  await expect(page.getByTestId("chat-history-running")).toBeVisible();
  await expect(page.getByTestId("chat-history-recent")).toBeVisible();
  const runningRow = page.getByTestId(
    `chat-history-session-${runningSessionId}`,
  );
  const recentRow = page.getByTestId(
    `chat-history-session-${recentSessionId}`,
  );
  await expect(runningRow).toHaveAttribute("aria-current", "true");
  await expect(recentRow).toBeVisible();
  expect(await runningRow.evaluate(
    (element): string => getComputedStyle(element).whiteSpace,
  )).toBe("nowrap");

  await recentRow.click();
  await expect(page.getByTestId("chat-history-dialog")).not.toBeVisible();
  await expect(page).toHaveURL(
    (url) => url.pathname === "/chat"
      && url.searchParams.get("session") === recentSessionId,
  );
  expect(stopRequestCount).toBe(0);

  await historyButton.click();
  await page.getByTestId("chat-history-new").click();
  await expect(page).toHaveURL(
    (url) => url.pathname === "/chat"
      && !url.searchParams.has("session"),
  );
  await expect(page.getByTestId("chat-composer-input")).toBeEditable();
  expect(createRequestCount).toBe(0);

  await page.goBack();
  await expect(page).toHaveURL(
    (url) => url.searchParams.get("session") === recentSessionId,
  );
  await page.goBack();
  await expect(page).toHaveURL(
    (url) => url.searchParams.get("session") === runningSessionId,
  );
  await page.goForward();
  await expect(page).toHaveURL(
    (url) => url.searchParams.get("session") === recentSessionId,
  );
  expect(stopRequestCount).toBe(0);
});

test("uses an anchored non-modal desktop popover and a fullscreen mobile surface", async ({
  page,
  context,
  baseURL,
}) => {
  if (baseURL === undefined) {
    throw new Error("Local Demo Playwright baseURL is required");
  }

  await page.setViewportSize({ width: 1280, height: 800 });
  await mockWorkspaceDependencies(page);
  await page.route(/\/api\/chat\/sessions\?/u, async (route): Promise<void> => {
    await fulfillCatalog(route, []);
  });
  const pageErrors: Array<string> = [];
  page.on("pageerror", (error): void => {
    pageErrors.push(error.message);
  });
  await setWorkspaceCookies(context, baseURL, "en");
  const origin = new URL(baseURL);
  await context.addCookies([
    {
      name: "demo",
      value: "true",
      domain: origin.hostname,
      path: "/",
      sameSite: "Lax",
    },
    {
      name: "chat-open",
      value: "true",
      domain: origin.hostname,
      path: "/",
      sameSite: "Lax",
    },
  ]);

  await page.goto("/", { waitUntil: "domcontentloaded" });
  const historyButton = page.getByTestId("chat-history-open");
  const copyButton = page.getByRole("button", { name: "Copy chat" });
  const newButton = page.getByTestId("chat-new");
  const sidebarCloseButton = page.getByTestId("chat-sidebar-close");
  const dialog = page.getByTestId("chat-history-dialog");
  const controlHeights = await Promise.all([
    historyButton,
    copyButton,
    newButton,
    sidebarCloseButton,
  ].map(async (control): Promise<number> =>
    (await getElementBounds(control)).height));
  expect(new Set(controlHeights).size).toBe(1);

  const chatPanel = page.getByTestId("chat-panel");
  const initialPanelBounds = await getElementBounds(chatPanel);
  const resizeHandleX =
    initialPanelBounds.x + initialPanelBounds.width - 2;
  const resizeHandleY = initialPanelBounds.y + (initialPanelBounds.height / 2);
  await page.mouse.move(resizeHandleX, resizeHandleY);
  await page.mouse.down();
  await historyButton.press("Enter");
  await expect(dialog).toBeVisible();
  await page.mouse.move(resizeHandleX + 260, resizeHandleY, { steps: 5 });
  await expect.poll(async (): Promise<number> =>
    (await getElementBounds(chatPanel)).width,
  ).toBeGreaterThan(initialPanelBounds.width + 200);
  await expect.poll(async (): Promise<number> => {
    const buttonBounds = await getElementBounds(historyButton);
    const dialogBounds = await getElementBounds(dialog);
    return Math.abs(
      (dialogBounds.x + dialogBounds.width)
      - (buttonBounds.x + buttonBounds.width),
    );
  }).toBeLessThanOrEqual(1);
  await page.mouse.up();
  await page.getByTestId("chat-history-close").click();

  await page.getByRole("navigation").locator('a[href="/chat"]').click();
  await expect(page).toHaveURL((url) => url.pathname === "/chat");
  await expect(page.getByTestId("chat-composer-input")).toBeEditable();
  await historyButton.click();
  await expect(dialog).toBeVisible();
  await expect(historyButton).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByTestId("chat-history-new")).toBeFocused();

  await page.goBack();
  await expect(page).toHaveURL((url) => url.pathname === "/");
  await expect(dialog).toBeVisible();
  await expect(historyButton).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByTestId("chat-history-new")).toBeFocused();

  await page.goForward();
  await expect(page).toHaveURL((url) => url.pathname === "/chat");
  await expect(dialog).toBeVisible();
  await expect(historyButton).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByTestId("chat-history-new")).toBeFocused();
  expect(pageErrors).toEqual([]);

  const desktopButtonBounds = await getElementBounds(historyButton);
  const desktopDialogBounds = await getElementBounds(dialog);
  expect(desktopDialogBounds.y).toBeCloseTo(
    desktopButtonBounds.y + desktopButtonBounds.height + 6,
    0,
  );
  expect(desktopDialogBounds.x + desktopDialogBounds.width).toBeCloseTo(
    desktopButtonBounds.x + desktopButtonBounds.width,
    0,
  );
  expect(await dialog.evaluate(
    (element): boolean => element.matches(":modal"),
  )).toBe(false);
  expect(await dialog.evaluate(
    (element): string => getComputedStyle(element).backgroundColor,
  )).toBe("rgb(255, 255, 255)");
  expect(await page.locator("[inert]").count()).toBe(0);

  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await expect(historyButton).toBeFocused();
  await historyButton.click();
  await page.getByTestId("chat-history-close").click();
  await expect(dialog).not.toBeVisible();
  await expect(historyButton).toBeFocused();

  const composer = page.getByTestId("chat-composer-input");
  await composer.fill("outside pointer action must still run");
  await historyButton.click();
  await newButton.click();
  await expect(dialog).not.toBeVisible();
  await expect(composer).toHaveValue("");
  await expect(composer).toBeFocused();

  await page.setViewportSize({ width: 500, height: 700 });
  await historyButton.click();
  const clampedDialogBounds = await getElementBounds(dialog);
  expect(clampedDialogBounds.x).toBeGreaterThanOrEqual(8);
  expect(
    clampedDialogBounds.x + clampedDialogBounds.width,
  ).toBeLessThanOrEqual(492);

  await page.setViewportSize({ width: 390, height: 720 });
  await expect.poll(async (): Promise<Readonly<{
    width: number;
    height: number;
  }>> => {
    const bounds = await getElementBounds(dialog);
    return { width: bounds.width, height: bounds.height };
  }).toEqual({ width: 390, height: 720 });
  const mobileDialogBounds = await getElementBounds(dialog);
  expect(mobileDialogBounds.x).toBeCloseTo(0, 0);
  expect(mobileDialogBounds.y).toBeCloseTo(0, 0);
  expect(mobileDialogBounds.width).toBeCloseTo(390, 0);
  expect(mobileDialogBounds.height).toBeCloseTo(720, 0);
  await page.getByTestId("chat-history-close").click();

  await page.setViewportSize({ width: 1280, height: 800 });
  await setWorkspaceCookies(context, baseURL, "ar");
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await historyButton.click();
  const rtlButtonBounds = await getElementBounds(historyButton);
  const rtlDialogBounds = await getElementBounds(dialog);
  expect(rtlDialogBounds.x).toBeCloseTo(rtlButtonBounds.x, 0);
  expect(rtlDialogBounds.x).toBeGreaterThanOrEqual(8);
  expect(rtlDialogBounds.x + rtlDialogBounds.width).toBeLessThanOrEqual(1272);
});

test("keeps intentional outside focus and repairs focus when an owned control is removed", { tag: "@workspace" }, async ({
  page,
  context,
  baseURL,
}) => {
  if (baseURL === undefined) {
    throw new Error("Local Demo Playwright baseURL is required");
  }

  const firstCursor = "focus-page-1";
  const secondCursor = "focus-page-2";
  const firstPageRequestReceived = createDeferred();
  const releaseFirstPage = createDeferred();
  const secondPageRequestReceived = createDeferred();
  const releaseSecondPage = createDeferred();
  const oldActivity = new Date(
    Date.now() - (8 * 60 * 60 * 1000),
  ).toISOString();
  const createSession = (
    sessionId: string,
    title: string,
  ): CatalogSession => ({
    sessionId,
    title,
    lastMessageAt: oldActivity,
    status: "idle",
    mainContentInvalidationVersion: 0,
  });

  await mockWorkspaceDependencies(page);
  await page.route(/\/api\/chat\/sessions\?/u, async (route): Promise<void> => {
    const cursor = new URL(route.request().url()).searchParams.get("cursor");
    if (cursor === null) {
      await fulfillCatalogPage(
        route,
        [createSession("session-focus-page-1", "Focus page one")],
        firstCursor,
      );
      return;
    }
    if (cursor === firstCursor) {
      firstPageRequestReceived.resolve();
      await releaseFirstPage.promise;
      await fulfillCatalogPage(
        route,
        [createSession("session-focus-page-2", "Focus page two")],
        secondCursor,
      );
      return;
    }
    if (cursor === secondCursor) {
      secondPageRequestReceived.resolve();
      await releaseSecondPage.promise;
      await fulfillCatalogPage(
        route,
        [createSession("session-focus-page-3", "Focus page three")],
        null,
      );
      return;
    }
    throw new Error(`Unexpected focus pagination cursor: ${cursor}`);
  });

  await setWorkspaceCookies(context, baseURL, "en");
  await page.goto("/chat", { waitUntil: "domcontentloaded" });
  const composer = page.getByTestId("chat-composer-input");
  await expect(composer).toBeEditable();
  await composer.fill("keep focus outside history");
  await page.getByTestId("chat-history-open").click();

  const dialog = page.getByTestId("chat-history-dialog");
  const loadMore = page.getByTestId("chat-history-load-more");
  await expect(loadMore).toBeVisible();
  await loadMore.click();
  await firstPageRequestReceived.promise;
  await expect(loadMore).toBeFocused();
  await page.keyboard.press("Tab");
  await expect.poll(async (): Promise<boolean> => page.evaluate((): boolean => {
    const historyDialog = document.querySelector(
      '[data-testid="chat-history-dialog"]',
    );
    return historyDialog !== null
      && document.activeElement !== null
      && !historyDialog.contains(document.activeElement);
  })).toBe(true);

  const submitButton = page.getByTestId("chat-submit");
  await submitButton.focus();
  await expect(submitButton).toBeFocused();
  releaseFirstPage.resolve();
  await expect(
    page.getByTestId("chat-history-session-session-focus-page-2"),
  ).toBeVisible();
  await expect(loadMore).toBeVisible();
  await expect(submitButton).toBeFocused();

  await loadMore.click();
  await secondPageRequestReceived.promise;
  await expect(loadMore).toBeFocused();
  releaseSecondPage.resolve();
  await expect(
    page.getByTestId("chat-history-session-session-focus-page-3"),
  ).toBeVisible();
  await expect(loadMore).toHaveCount(0);
  await expect(page.getByTestId("chat-history-new")).toBeFocused();
  await expect(dialog).toBeVisible();
});

test("a successful catalog retry restores an eligible automatic session after bootstrap failure", { tag: "@workspace" }, async ({
  page,
  context,
  baseURL,
}) => {
  if (baseURL === undefined) {
    throw new Error("Local Demo Playwright baseURL is required");
  }

  const recoveredSessionId = "session-catalog-recovered";
  const currentActivity = new Date().toISOString();
  let retryRequested = false;
  let retryCatalogRequests = 0;
  let snapshotRequestCount = 0;
  let createRequestCount = 0;

  await mockWorkspaceDependencies(page);
  page.on("request", (request): void => {
    const requestUrl = new URL(request.url());
    if (request.method() === "POST" && requestUrl.pathname === "/api/chat") {
      createRequestCount += 1;
    }
  });
  await page.route(/\/api\/chat\/sessions\?/u, async (route): Promise<void> => {
    if (!retryRequested) {
      await route.fulfill({
        status: 503,
        contentType: "text/plain",
        body: "Catalog unavailable during bootstrap",
      });
      return;
    }
    retryCatalogRequests += 1;
    await fulfillCatalog(route, [{
      sessionId: recoveredSessionId,
      title: "Recovered session",
      lastMessageAt: currentActivity,
      status: "idle",
      mainContentInvalidationVersion: 0,
    }]);
  });
  await page.route(
    /\/api\/chat\?sessionId=/u,
    async (route): Promise<void> => {
      const sessionId = new URL(route.request().url()).searchParams.get(
        "sessionId",
      );
      if (sessionId !== recoveredSessionId) {
        throw new Error(
          `Unexpected recovered snapshot sessionId: ${String(sessionId)}`,
        );
      }
      snapshotRequestCount += 1;
      await fulfillSnapshot(route, sessionId, "idle");
    },
  );

  await setWorkspaceCookies(context, baseURL, "en");
  await page.goto("/chat", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("chat-composer-input")).toBeEditable();
  await expect(page.getByTestId("chat-history-error")).toContainText(
    "Chat session catalog request failed: status=503",
  );
  expect(retryCatalogRequests).toBe(0);
  expect(snapshotRequestCount).toBe(0);

  retryRequested = true;
  await page.getByTestId("chat-history-open").click();
  await expect.poll(() => retryCatalogRequests).toBe(1);
  await expect.poll((): number => snapshotRequestCount).toBe(1);
  await expect(page.getByTestId("chat-history-error")).toHaveCount(0);
  await expect(page).toHaveURL(
    (url) => url.pathname === "/chat"
      && url.searchParams.get("session") === recoveredSessionId,
  );
  await expect(
    page.getByTestId(`chat-history-session-${recoveredSessionId}`),
  ).toHaveAttribute("aria-current", "true");
  expect(createRequestCount).toBe(0);
  await page.getByTestId("chat-history-close").click();
});

test("an explicit New selection fences an in-flight catalog recovery", { tag: "@workspace" }, async ({
  page,
  context,
  baseURL,
}) => {
  if (baseURL === undefined) {
    throw new Error("Local Demo Playwright baseURL is required");
  }

  const recoveredSessionId = "session-catalog-fenced";
  const recoveryRequestReceived = createDeferred();
  const releaseRecovery = createDeferred();
  let catalogRequestCount = 0;
  let snapshotRequestCount = 0;

  await mockWorkspaceDependencies(page);
  await page.route(/\/api\/chat\/sessions\?/u, async (route): Promise<void> => {
    catalogRequestCount += 1;
    if (catalogRequestCount === 1) {
      await route.fulfill({
        status: 503,
        contentType: "text/plain",
        body: "Catalog unavailable during bootstrap",
      });
      return;
    }
    if (catalogRequestCount === 2) {
      recoveryRequestReceived.resolve();
      await releaseRecovery.promise;
    }
    await fulfillCatalog(route, [{
      sessionId: recoveredSessionId,
      title: "Fenced recovered session",
      lastMessageAt: new Date().toISOString(),
      status: "idle",
      mainContentInvalidationVersion: 0,
    }]);
  });
  await page.route(
    /\/api\/chat\?sessionId=/u,
    async (route): Promise<void> => {
      snapshotRequestCount += 1;
      await fulfillSnapshot(route, recoveredSessionId, "idle");
    },
  );

  await setWorkspaceCookies(context, baseURL, "en");
  await page.goto("/chat", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("chat-composer-input")).toBeEditable();

  await page.getByTestId("chat-history-open").click();
  await recoveryRequestReceived.promise;
  await page.getByTestId("chat-history-new").click();
  await expect(page.getByTestId("chat-history-dialog")).not.toBeVisible();

  releaseRecovery.resolve();
  await expect.poll((): number => catalogRequestCount).toBe(2);
  await page.getByTestId("chat-history-open").click();
  await expect(
    page.getByTestId(`chat-history-session-${recoveredSessionId}`),
  ).toBeVisible();
  await expect(page).toHaveURL(
    (url) => url.pathname === "/chat"
      && url.searchParams.get("session") === null,
  );
  expect(snapshotRequestCount).toBe(0);
  await page.getByTestId("chat-history-close").click();
});

test("polls a closed catalog only while background sessions run and invalidates once per version", { tag: "@workspace" }, async ({
  page,
  context,
  baseURL,
}) => {
  if (baseURL === undefined) {
    throw new Error("Local Demo Playwright baseURL is required");
  }

  const backgroundSessionA = "session-background-a";
  const backgroundSessionC = "session-background-c";
  const selectedSessionB = "session-selected-b";
  const currentActivity = new Date().toISOString();
  let catalogRequestCount = 0;
  const snapshotRequestCounts = new Map<string, number>();

  await page.clock.install({ time: new Date() });
  await installVisibilityControl(page, "hidden");
  await page.addInitScript((storageKey: string): void => {
    const originalSetItem = Storage.prototype.setItem;
    Object.defineProperty(Storage.prototype, "setItem", {
      configurable: true,
      writable: true,
      value: function (
        this: Storage,
        key: string,
        value: string,
      ): void {
        if (this === window.localStorage && key === storageKey) {
          const parsed = JSON.parse(value) as InvalidationMessage;
          const testWindow = window as InvalidationTestWindow;
          const invalidations = testWindow.__chatHistoryInvalidations ?? [];
          invalidations.push(parsed);
          testWindow.__chatHistoryInvalidations = invalidations;
        }
        originalSetItem.call(this, key, value);
      },
    });
  }, INVALIDATION_STORAGE_KEY);
  await mockWorkspaceDependencies(page);
  await page.route(/\/api\/chat\/sessions\?/u, async (route): Promise<void> => {
    catalogRequestCount += 1;
    const terminal = catalogRequestCount >= 3;
    const invalidationVersion = catalogRequestCount >= 2 ? 1 : 0;
    await fulfillCatalog(route, [
      {
        sessionId: backgroundSessionA,
        title: "Background A",
        lastMessageAt: currentActivity,
        status: terminal ? "idle" : "running",
        mainContentInvalidationVersion: invalidationVersion,
      },
      {
        sessionId: backgroundSessionC,
        title: "Background C",
        lastMessageAt: currentActivity,
        status: terminal ? "idle" : "running",
        mainContentInvalidationVersion: 0,
      },
      {
        sessionId: selectedSessionB,
        title: "Selected B",
        lastMessageAt: currentActivity,
        status: "idle",
        mainContentInvalidationVersion: 0,
      },
    ]);
  });
  await page.route(
    /\/api\/chat\?sessionId=/u,
    async (route): Promise<void> => {
      const sessionId = new URL(route.request().url()).searchParams.get(
        "sessionId",
      );
      if (sessionId === null) {
        throw new Error("Chat history snapshot request is missing sessionId");
      }
      snapshotRequestCounts.set(
        sessionId,
        (snapshotRequestCounts.get(sessionId) ?? 0) + 1,
      );
      if (sessionId !== selectedSessionB) {
        throw new Error(
          `Background session unexpectedly received snapshot polling: ${sessionId}`,
        );
      }
      await fulfillSnapshot(route, sessionId, "idle");
    },
  );

  await setWorkspaceCookies(context, baseURL, "en");
  await page.goto(`/chat?session=${selectedSessionB}`, {
    waitUntil: "domcontentloaded",
  });
  await expect(page.getByTestId("chat-composer-input")).toBeEditable();
  await expect(page.getByTestId("chat-history-running-count")).toHaveText("2");
  expect(catalogRequestCount).toBe(1);
  expect(snapshotRequestCounts.get(selectedSessionB)).toBe(1);

  await page.clock.fastForward(30_000);
  expect(catalogRequestCount).toBe(1);

  await setTestVisibility(page, "visible");
  await expect.poll((): number => catalogRequestCount).toBe(2);
  await expect.poll(async (): Promise<ReadonlyArray<number>> =>
    page.evaluate((): ReadonlyArray<number> =>
      ((window as InvalidationTestWindow).__chatHistoryInvalidations ?? [])
        .map((message): number => message.version),
    )).toEqual([1]);

  await page.clock.fastForward(10_000);
  await expect.poll((): number => catalogRequestCount).toBe(3);
  await expect(page.getByTestId("chat-history-running-count")).toHaveCount(0);
  await page.clock.fastForward(30_000);
  expect(catalogRequestCount).toBe(3);
  expect(snapshotRequestCounts.get(selectedSessionB)).toBe(1);
  expect(snapshotRequestCounts.has(backgroundSessionA)).toBe(false);
  expect(snapshotRequestCounts.has(backgroundSessionC)).toBe(false);
  expect(await page.evaluate((): ReadonlyArray<number> =>
    ((window as InvalidationTestWindow).__chatHistoryInvalidations ?? [])
      .map((message): number => message.version),
  )).toEqual([1]);
});

const rtlWorkspaceTest = test.extend<{ rtlWorkspaceLocale: void }>({
  rtlWorkspaceLocale: async ({ request, baseURL }, use): Promise<void> => {
    if (baseURL === undefined) {
      throw new Error("Local Demo Playwright baseURL is required");
    }
    const { initial, save } = await readWorkspaceSettingsFixture(request, baseURL, "/api/user-settings");
    const { locale } = await initial.json() as Readonly<{ locale: string }>;
    await save({ locale: "ar" });
    try {
      await use();
    } finally {
      await save({ locale });
    }
  },
});

rtlWorkspaceTest("visibility return rolls an old automatic idle session to a draft and keeps RTL badge placement", { tag: "@workspace" }, async ({
  page,
  baseURL,
  rtlWorkspaceLocale: _rtlWorkspaceLocale,
}) => {
  if (baseURL === undefined) {
    throw new Error("Local Demo Playwright baseURL is required");
  }

  const sessionId = "session-visibility-policy";
  const oldActivity = new Date(
    Date.now() - (8 * 60 * 60 * 1000),
  ).toISOString();
  let catalogRequestCount = 0;
  let createRequestCount = 0;
  let catalogStatus: CatalogStatus = "running";

  await installVisibilityControl(page, "visible");
  await mockWorkspaceDependencies(page);
  page.on("request", (request): void => {
    const requestUrl = new URL(request.url());
    if (request.method() === "POST" && requestUrl.pathname === "/api/chat") {
      createRequestCount += 1;
    }
  });
  await page.route(/\/api\/chat\/sessions\?/u, async (route): Promise<void> => {
    catalogRequestCount += 1;
    await fulfillCatalog(route, [{
      sessionId,
      title: "Visibility policy",
      lastMessageAt: oldActivity,
      status: catalogStatus,
      mainContentInvalidationVersion: 0,
    }]);
  });
  await page.route(
    /\/api\/chat\?sessionId=/u,
    async (route): Promise<void> => {
      await fulfillSnapshot(route, sessionId, "running");
    },
  );

  await page.goto("/chat", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("chat-composer-input")).toBeEditable();
  await expect(page.getByTestId("chat-history-running-count")).toHaveText("1");
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");

  const badgePlacement = await page.evaluate((): Readonly<{
    buttonCenter: number;
    badgeCenter: number;
  }> => {
    const button = document.querySelector<HTMLElement>(
      '[data-testid="chat-history-open"]',
    );
    const badge = document.querySelector<HTMLElement>(
      '[data-testid="chat-history-running-count"]',
    );
    if (button === null || badge === null) {
      throw new Error("RTL chat history badge is not mounted");
    }
    const buttonBounds = button.getBoundingClientRect();
    const badgeBounds = badge.getBoundingClientRect();
    return {
      buttonCenter: buttonBounds.left + (buttonBounds.width / 2),
      badgeCenter: badgeBounds.left + (badgeBounds.width / 2),
    };
  });
  expect(badgePlacement.badgeCenter).toBeLessThan(
    badgePlacement.buttonCenter,
  );

  const initialCatalogRequestCount = catalogRequestCount;
  catalogStatus = "idle";
  await setTestVisibility(page, "hidden");
  await setTestVisibility(page, "visible");

  await expect.poll((): number => catalogRequestCount).toBe(initialCatalogRequestCount + 1);
  await expect(page).toHaveURL(
    (url) => url.pathname === "/chat"
      && !url.searchParams.has("session"),
  );
  await expect(page.getByTestId("chat-history-running-count")).toHaveCount(0);
  await expect(page.getByTestId("chat-composer-input")).toBeEditable();
  expect(createRequestCount).toBe(0);
});

test("surfaces an unauthorized explicit session and resolves to a safe catalog row", { tag: "@workspace" }, async ({
  page,
  context,
  baseURL,
}) => {
  if (baseURL === undefined) {
    throw new Error("Local Demo Playwright baseURL is required");
  }

  const unavailableSessionId = "session-unauthorized";
  const safeSessionId = "session-safe";
  const currentActivity = new Date().toISOString();
  let unavailableSnapshotRequestCount = 0;
  let safeSnapshotRequestCount = 0;

  await mockWorkspaceDependencies(page);
  await page.route(/\/api\/chat\/sessions\?/u, async (route): Promise<void> => {
    await fulfillCatalog(route, [{
      sessionId: safeSessionId,
      title: "Safe session",
      lastMessageAt: currentActivity,
      status: "idle",
      mainContentInvalidationVersion: 0,
    }]);
  });
  await page.route(
    /\/api\/chat\?sessionId=/u,
    async (route): Promise<void> => {
      const sessionId = new URL(route.request().url()).searchParams.get(
        "sessionId",
      );
      if (sessionId === unavailableSessionId) {
        unavailableSnapshotRequestCount += 1;
        await route.fulfill({
          status: 403,
          contentType: "text/plain",
          body: "Forbidden",
        });
        return;
      }
      if (sessionId !== safeSessionId) {
        throw new Error(
          `Unexpected unauthorized-recovery snapshot sessionId: ${String(sessionId)}`,
        );
      }
      safeSnapshotRequestCount += 1;
      await fulfillSnapshot(route, safeSessionId, "idle");
    },
  );

  await setWorkspaceCookies(context, baseURL, "en");
  await page.goto(`/chat?session=${unavailableSessionId}`, {
    waitUntil: "domcontentloaded",
  });

  await expect.poll((): number => unavailableSnapshotRequestCount).toBe(1);
  await expect.poll((): number => safeSnapshotRequestCount).toBe(1);
  await expect(page).toHaveURL(
    (url) => url.pathname === "/chat"
      && url.searchParams.get("session") === safeSessionId,
  );
  await expect(page.getByTestId("chat-history-dialog")).toBeVisible();
  await expect(page.getByTestId("chat-history-error")).toHaveText(
    "This chat is unavailable. A safe chat was selected.",
  );
  await expect(
    page.getByTestId(`chat-history-session-${safeSessionId}`),
  ).toHaveAttribute("aria-current", "true");

  await page.getByTestId("chat-history-close").click();
  await expect(page.getByTestId("chat-history-dialog")).not.toBeVisible();
  await expect(page.getByTestId("chat-history-error")).toHaveCount(0);
});

test("reports the second unavailable session only after its recovery notice is visible", { tag: "@workspace" }, async ({
  page, context, baseURL,
}) => {
  if (baseURL === undefined) throw new Error("Local Demo Playwright baseURL is required");

  const firstUnavailable = "session-first-unavailable";
  const secondUnavailable = "session-second-unavailable";
  const safeSession = "session-safe-after-recovery";
  const secondRequestId = "c0ffeedd-abcd-4123-8abc-0123456789ab";
  const activity = new Date();
  const catalog: CatalogSession[] = [
    { sessionId: safeSession, title: "Safe chat", status: "idle", lastMessageAt: activity.toISOString(), mainContentInvalidationVersion: 0 },
    { sessionId: secondUnavailable, title: "Second unavailable chat", status: "idle", lastMessageAt: new Date(activity.getTime() - 1_000).toISOString(), mainContentInvalidationVersion: 0 },
  ];
  const envelopes = await interceptChatFailureEnvelopes(page, () => false);
  let recoveryCatalogReads = 0;
  let firstSessionWasUnavailable = false;
  let catalogCanRecover = false;
  let secondSnapshotReads = 0;
  const secondHistoryEvents = () => envelopes.filter(({ event }) => event.extra?.request_id === secondRequestId);

  await installVisibilityControl(page, "visible");
  await mockWorkspaceDependencies(page);
  await setWorkspaceCookies(context, baseURL, "en");
  await page.route(/\/api\/chat\/sessions\?/u, async (route) => {
    if (firstSessionWasUnavailable) {
      recoveryCatalogReads += 1;
      if (!catalogCanRecover) {
        await route.fulfill({ status: 503, body: "Synthetic catalog unavailable" });
        return;
      }
    }
    await fulfillCatalog(route, catalog);
  });
  await page.route(/\/api\/chat\?sessionId=/u, async (route) => {
    const sessionId = new URL(route.request().url()).searchParams.get("sessionId");
    if (sessionId === firstUnavailable) {
      firstSessionWasUnavailable = true;
      await route.fulfill({ status: 403, body: "Forbidden" });
      return;
    }
    if (sessionId === secondUnavailable) {
      secondSnapshotReads += 1;
      await route.fulfill({ status: 403, headers: { "X-Request-Id": secondRequestId }, body: "Forbidden" });
      return;
    }
    expect(sessionId).toBe(safeSession);
    await fulfillSnapshot(route, safeSession, "idle");
  });

  await page.goto(`/chat?session=${firstUnavailable}`);
  const notice = page.getByTestId("chat-history-error");
  await expect(notice).toContainText("Chat session catalog request failed: status=503");
  await expect.poll(() => envelopes.filter(({ event }) => event.tags.chat_operation === "catalog")).toHaveLength(1);
  await page.getByTestId(`chat-history-session-${secondUnavailable}`).click();

  await expect.poll(() => secondSnapshotReads).toBe(1);
  await expect(page.getByTestId(`chat-history-session-${safeSession}`)).toHaveAttribute("aria-current", "true");
  await expect(notice).toContainText("Chat session catalog request failed: status=503");
  expect(recoveryCatalogReads).toBe(1);
  expect(secondHistoryEvents()).toHaveLength(0);

  catalogCanRecover = true;
  await setTestVisibility(page, "hidden");
  await setTestVisibility(page, "visible");
  await expect.poll(() => recoveryCatalogReads).toBe(2);
  await expect(notice).toHaveText("This chat is unavailable. A safe chat was selected.");
  await expect.poll(() => secondHistoryEvents().map(({ event }) => event.tags)).toEqual([
    expect.objectContaining({ chat_operation: "history", chat_stage: "bootstrap", chat_kind: "http", http_status: 403 }),
  ]);
});
