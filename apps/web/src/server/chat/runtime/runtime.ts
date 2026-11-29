import OpenAI from "openai";
import type { SupportedLocale } from "@/lib/locale";
import { t } from "@/i18n/serverT";
import {
  appendAssistantTextContent,
  finalizePendingToolCallContent,
  upsertReasoningSummaryContent,
  upsertToolCallContent,
} from "@/lib/chatHistory";
import type {
  StoredChatMessage,
  StoredOpenAIReplayItem,
} from "@/server/chat/openai/responses/replayItems";
import { UnsupportedStoredChatAttachmentError } from "@/server/chat/openai/responses/input";
import { runOpenAILoop } from "@/server/chat/openai/loop";
import {
  buildUserStoppedAssistantContent,
  ChatSessionRunTransitionError,
  completeChatRun,
  INTERRUPTED_TOOL_CALL_OUTPUT,
  persistAssistantCancelled,
  persistAssistantTerminalError,
  touchChatSessionHeartbeat,
  updateAssistantMessageItem,
  updateAssistantMessageItemAndInvalidateMainContent,
} from "@/server/chat/store";
import { CHAT_RUN_LOOP_STOP_SIGNAL } from "./loopStopSignal";
import {
  beginChatTaskProtection,
  endChatTaskProtection,
} from "./taskProtection";
import {
  createChatErrorLogEvent,
  isOpenAIContentPolicyError,
  isOpenAITransientError,
  logHandledChatFailure,
  reportHandledChatFailure,
} from "@/server/chat/logging";
import type { ChatModelRoutingDecision } from "@/server/chat/modelRouting";
import type {
  ChatStreamEvent,
  ReasoningSummaryContentPart,
  ToolCallContentPart,
  UnconvertedContentPart,
} from "@/server/chat/types";
import { log, type ChatErrorStage } from "@/server/logger";
import { runInChatTurnSpan, type ChatTurnSpanParams } from "@/server/telemetry/chatSpans";
import { WorkspaceAccessError } from "@/server/workspaceErrors";

export const CHAT_DRAFT_WRITE_INTERVAL_MS = 250;
export const CHAT_RUN_HEARTBEAT_INTERVAL_MS = 5_000;
export const CHAT_RUN_STALE_HEARTBEAT_MS = 30_000;
const INCOMPLETE_TOOL_CALL_PROVIDER_STATUS = "incomplete";

type ChatRunDiagnostics = Readonly<{
  requestId: string;
  userId: string;
  workspaceId: string;
  sessionId: string;
  model: string;
  messageCount: number;
  hasAttachments: boolean;
  attachmentFileNames: ReadonlyArray<string>;
}>;

export type ChatTurnOutcome =
  | Readonly<{
    kind: "completed";
    assistantContent: ReadonlyArray<UnconvertedContentPart>;
  }>
  | Readonly<{
    kind: "cancelled";
    assistantContent: ReadonlyArray<UnconvertedContentPart>;
  }>
  | Readonly<{
    kind: "invalidated";
  }>
  | Readonly<{
    kind: "failed";
    assistantContent: ReadonlyArray<UnconvertedContentPart>;
    message: string;
  }>;

type ChatInvalidatedObservationOutcome = Extract<
  ChatTurnOutcome,
  { kind: "invalidated" }
>;

type ChatCancellationObservationOutcome = Extract<
  ChatTurnOutcome,
  { kind: "cancelled" | "invalidated" }
>;

type ChatFailureObservationOutcome = Extract<
  ChatTurnOutcome,
  { kind: "failed" | "invalidated" }
>;

export type StartPersistedChatRunParams = Readonly<{
  requestId: string;
  userId: string;
  workspaceId: string;
  sessionId: string;
  activeRunId: string;
  locale: SupportedLocale;
  timezone: string;
  /**
   * Demo-mode state of the request that started this run, read there and
   * carried here: this run outlives its request, so the request scope the
   * cookie lives in is gone by the time a tool call needs the answer.
   */
  isDemoMode: boolean;
  assistantItemId: string;
  localMessages: ReadonlyArray<StoredChatMessage>;
  turnInput: ReadonlyArray<UnconvertedContentPart>;
  modelRouting: ChatModelRoutingDecision;
  diagnostics: ChatRunDiagnostics;
}>;

type ChatRunSubscriber = Readonly<{
  push: (event: ChatStreamEvent) => void;
  close: () => void;
  createIterator: () => AsyncGenerator<ChatStreamEvent>;
}>;

type ActiveChatRun = {
  activeRunId: string;
  subscribers: Set<ChatRunSubscriber>;
  abortController: AbortController;
  stopRequestedByUser: boolean;
  cancellationState: "active" | "requested" | "persisted";
};

export type StopActiveChatRunResult =
  | Readonly<{ stopped: true; activeRunId: string }>
  | Readonly<{ stopped: false }>;

export type ChatRunStartReservation = Readonly<{
  sessionId: string;
  activeRunId: string;
  reservationId: symbol;
}>;

export type ChatRunStartReservationResult =
  | Readonly<{
    kind: "reserved";
    reservation: ChatRunStartReservation;
  }>
  | Readonly<{ kind: "same_turn_pending" }>
  | Readonly<{ kind: "same_turn_accepted" }>
  | Readonly<{ kind: "conflict" }>;

export type ChatRuntimeDependencies = Readonly<{
  runOpenAILoop: typeof runOpenAILoop;
  runInChatTurnSpan: (
    params: ChatTurnSpanParams,
    fn: () => Promise<ChatTurnOutcome>,
  ) => Promise<void>;
  completeChatRun: typeof completeChatRun;
  persistAssistantCancelled: typeof persistAssistantCancelled;
  persistAssistantTerminalError: typeof persistAssistantTerminalError;
  touchChatSessionHeartbeat: typeof touchChatSessionHeartbeat;
  updateAssistantMessageItem: typeof updateAssistantMessageItem;
  updateAssistantMessageItemAndInvalidateMainContent: typeof updateAssistantMessageItemAndInvalidateMainContent;
  beginTaskProtection: () => Promise<void>;
  endTaskProtection: () => Promise<void>;
}>;

const activeChatRuns = new Map<string, ActiveChatRun>();
const chatRunStartReservations = new Map<
  string,
  Readonly<{
    activeRunId: string;
    reservationId: symbol;
  }>
>();

const DEFAULT_CHAT_RUNTIME_DEPENDENCIES: ChatRuntimeDependencies = {
  runOpenAILoop,
  runInChatTurnSpan,
  completeChatRun,
  persistAssistantCancelled,
  persistAssistantTerminalError,
  touchChatSessionHeartbeat,
  updateAssistantMessageItem,
  updateAssistantMessageItemAndInvalidateMainContent,
  beginTaskProtection: beginChatTaskProtection,
  endTaskProtection: endChatTaskProtection,
};

const isUserAbortError = (error: unknown): boolean =>
  error instanceof OpenAI.APIUserAbortError
  || (error instanceof Error && error.name === "AbortError");

/**
 * Translates an internal chat-run error into a user-facing message.
 *
 * The original error.message goes only to logs (`logChatRunError`); users see
 * a concise i18n-translated explanation that doesn't leak provider request IDs
 * or technical details, and tells them what to do next when work is salvageable.
 */
const buildUserFacingChatErrorMessage = (
  locale: SupportedLocale,
  error: unknown,
): string => {
  if (error instanceof UnsupportedStoredChatAttachmentError) {
    return t(locale, "chat.unsupportedStoredAttachment");
  }
  if (isOpenAITransientError(error)) {
    return t(locale, "chat.openaiTransientError");
  }
  if (isOpenAIContentPolicyError(error)) {
    return t(locale, "chat.contentPolicyBlocked");
  }
  return t(locale, "chat.unexpectedError");
};

// OpenAI can finish generating a function call before the local tool runs.
const normalizeToolCallProgressEvent = (event: ChatStreamEvent): ChatStreamEvent =>
  event.type === "tool_call"
  && event.output === undefined
  && (event.providerStatus ?? event.status) === "completed"
    ? { ...event, status: "started", providerStatus: "in_progress" }
    : event;

/**
 * Converts a streamed tool-call event into the persisted assistant transcript
 * shape stored in Postgres.
 *
 * Session-level invalidation metadata is intentionally excluded here. Live SSE
 * and `/api/chat` snapshot polling share a separate session-scoped
 * `mainContentInvalidationVersion`, which lets both delivery paths trigger the
 * same main-content refresh behavior without storing transient routing hints in
 * the assistant message payload itself.
 */
const createToolCallContentPart = (
  event: Extract<ChatStreamEvent, { type: "tool_call" }>,
): ToolCallContentPart => ({
  type: "tool_call",
  id: event.id,
  name: event.name,
  status: event.status,
  providerStatus: event.providerStatus ?? null,
  input: event.input ?? null,
  output: event.output ?? null,
  streamPosition: {
    itemId: event.itemId,
    responseIndex: event.responseIndex,
    outputIndex: event.outputIndex,
    contentIndex: null,
    sequenceNumber: event.sequenceNumber,
  },
});

const createReasoningSummaryContentPart = (
  event: Extract<ChatStreamEvent, { type: "reasoning_summary" }>,
): ReasoningSummaryContentPart => ({
  type: "reasoning_summary",
  summary: event.summary,
  streamPosition: {
    itemId: event.itemId,
    responseIndex: event.responseIndex,
    outputIndex: event.outputIndex,
    contentIndex: null,
    sequenceNumber: event.sequenceNumber,
  },
});

const isCurrentActiveChatRun = (
  sessionId: string,
  activeRunId: string,
): boolean => {
  const activeRun = activeChatRuns.get(sessionId);
  return activeRun?.cancellationState === "active" && activeRun.activeRunId === activeRunId;
};

const broadcastChatEvent = (
  sessionId: string,
  activeRunId: string,
  event: ChatStreamEvent,
): void => {
  if (!isCurrentActiveChatRun(sessionId, activeRunId)) {
    return;
  }

  const activeRun = activeChatRuns.get(sessionId);
  if (activeRun === undefined) {
    return;
  }
  for (const subscriber of activeRun.subscribers) {
    subscriber.push(event);
  }
};

const closeRunSubscribers = (activeRun: ActiveChatRun): void => {
  for (const subscriber of activeRun.subscribers) {
    subscriber.close();
  }
};

const closeSubscribers = (sessionId: string): void => {
  const activeRun = activeChatRuns.get(sessionId);
  if (activeRun === undefined) {
    return;
  }

  closeRunSubscribers(activeRun);
};

const closeActiveChatRunIfCurrent = (
  sessionId: string,
  activeRunId: string,
): void => {
  const activeRun = activeChatRuns.get(sessionId);
  if (activeRun === undefined || activeRun.activeRunId !== activeRunId) {
    return;
  }

  closeRunSubscribers(activeRun);
  activeChatRuns.delete(sessionId);
};

const getActiveChatRun = (sessionId: string): ActiveChatRun | undefined =>
  activeChatRuns.get(sessionId);

const getCurrentActiveChatRun = (
  sessionId: string,
  activeRunId: string,
): ActiveChatRun | undefined => {
  const activeRun = activeChatRuns.get(sessionId);
  if (activeRun === undefined || activeRun.activeRunId !== activeRunId) {
    return undefined;
  }

  return activeRun;
};

const consumeChatRunStartReservation = (
  reservation: ChatRunStartReservation,
): void => {
  const currentReservation = chatRunStartReservations.get(reservation.sessionId);
  if (
    currentReservation?.reservationId !== reservation.reservationId
    || currentReservation.activeRunId !== reservation.activeRunId
  ) {
    throw new Error(`Chat run start reservation is not active: sessionId=${reservation.sessionId}`);
  }

  chatRunStartReservations.delete(reservation.sessionId);
};

const createChatRunSubscriber = (
  sessionId: string,
): ChatRunSubscriber => {
  const queuedEvents: Array<ChatStreamEvent> = [];
  let isClosed = false;
  let nextEventResolver: ((result: IteratorResult<ChatStreamEvent>) => void) | null = null;
  let subscriber: ChatRunSubscriber | null = null;

  const resolvePending = (result: IteratorResult<ChatStreamEvent>): void => {
    if (nextEventResolver === null) {
      return;
    }

    const resolver = nextEventResolver;
    nextEventResolver = null;
    resolver(result);
  };

  const nextEvent = async (): Promise<IteratorResult<ChatStreamEvent>> => {
    if (queuedEvents.length > 0) {
      const value = queuedEvents.shift();
      if (value === undefined) {
        throw new Error("Chat subscriber queue unexpectedly returned no event");
      }
      return { done: false, value };
    }

    if (isClosed) {
      return { done: true, value: undefined };
    }

    return new Promise<IteratorResult<ChatStreamEvent>>((resolve) => {
      nextEventResolver = resolve;
    });
  };

  const closeSubscriber = (): void => {
    const activeRun = activeChatRuns.get(sessionId);
    if (activeRun !== undefined && subscriber !== null) {
      activeRun.subscribers.delete(subscriber);
    }
    if (subscriber !== null) {
      subscriber.close();
    }
  };

  subscriber = {
    push: (event: ChatStreamEvent): void => {
      if (isClosed) {
        return;
      }

      if (nextEventResolver !== null) {
        resolvePending({ done: false, value: event });
        return;
      }

      queuedEvents.push(event);
    },
    close: (): void => {
      if (isClosed) {
        return;
      }

      isClosed = true;
      resolvePending({ done: true, value: undefined });
    },
    createIterator: (): AsyncGenerator<ChatStreamEvent> => {
      const iterator = (async function* (): AsyncGenerator<ChatStreamEvent> {
        try {
          while (true) {
            const next = await nextEvent();
            if (next.done) {
              return;
            }

            yield next.value;
          }
        } finally {
          closeSubscriber();
        }
      })();

      const returnIterator = iterator.return.bind(iterator);
      iterator.return = async (value): Promise<IteratorResult<ChatStreamEvent>> => {
        closeSubscriber();
        return returnIterator(value);
      };
      return iterator;
    },
  };

  return subscriber;
};

const logChatRunError = ({ diagnostics, stage, error }: Readonly<{
  diagnostics: ChatRunDiagnostics;
  stage: Exclude<ChatErrorStage, "auth">;
  error: unknown;
}>): void => {
  const originalError = error instanceof Error ? error : null;
  logHandledChatFailure({ diagnostics, stage, logError: originalError ?? String(error), error: originalError, writeLog: log });
};

const logRunTransitionSkipped = (
  error: ChatSessionRunTransitionError,
  params: StartPersistedChatRunParams,
): void => {
  log({
    domain: "chat",
    action: "run_transition_skipped",
    requestId: params.requestId,
    sessionId: params.sessionId,
    userId: params.userId,
    workspaceId: params.workspaceId,
    activeRunId: params.activeRunId,
    operation: error.operation,
    ...(error.targetState === undefined ? {} : { targetState: error.targetState }),
    error: error.message,
  });
};

const applyAssistantDelta = (
  content: ReadonlyArray<UnconvertedContentPart>,
  event: Extract<ChatStreamEvent, { type: "delta" }>,
): ReadonlyArray<UnconvertedContentPart> =>
  appendAssistantTextContent(content, {
    text: event.text,
    streamPosition: {
      itemId: event.itemId,
      responseIndex: event.responseIndex,
      outputIndex: event.outputIndex,
      contentIndex: event.contentIndex,
      sequenceNumber: event.sequenceNumber,
    },
  });

const updateAssistantInProgress = async (
  dependencies: ChatRuntimeDependencies,
  userId: string,
  workspaceId: string,
  sessionId: string,
  activeRunId: string,
  assistantItemId: string,
  assistantContent: ReadonlyArray<UnconvertedContentPart>,
): Promise<void> => {
  await dependencies.updateAssistantMessageItem(userId, workspaceId, {
    sessionId,
    activeRunId,
    itemId: assistantItemId,
    content: assistantContent,
    state: "in_progress",
  });
};

/**
 * Persists the current assistant tool-call transcript state and, for completed
 * mutating database tool calls, advances the session-level invalidation
 * version exactly once per tool-call ID.
 *
 * A tool reaching transcript status `completed` is not enough on its own to
 * refresh route-backed content. This helper invalidates only when the event
 * already carries the internal `refreshRoute` marker, which in turn is derived
 * from canonical execution metadata: the tool call succeeded, executed a
 * mutation, and resolved to the session's active workspace.
 *
 * The returned event is the broadcast shape sent to live SSE subscribers. When
 * an invalidation version is attached, the sidebar can refresh immediately from
 * the stream while snapshot polling later observes the same version from the
 * persisted session row and avoids duplicate refreshes.
 */
const persistToolCallProgress = async (
  dependencies: ChatRuntimeDependencies,
  userId: string,
  workspaceId: string,
  sessionId: string,
  activeRunId: string,
  assistantItemId: string,
  assistantContent: ReadonlyArray<UnconvertedContentPart>,
  event: Extract<ChatStreamEvent, { type: "tool_call" }>,
  seenInvalidationVersions: Map<string, number>,
): Promise<Extract<ChatStreamEvent, { type: "tool_call" }>> => {
  if (event.refreshRoute !== true) {
    await updateAssistantInProgress(
      dependencies,
      userId,
      workspaceId,
      sessionId,
      activeRunId,
      assistantItemId,
      assistantContent,
    );
    return event;
  }

  const existingVersion = seenInvalidationVersions.get(event.id);
  if (existingVersion !== undefined) {
    await updateAssistantInProgress(
      dependencies,
      userId,
      workspaceId,
      sessionId,
      activeRunId,
      assistantItemId,
      assistantContent,
    );
    return {
      ...event,
      mainContentInvalidationVersion: existingVersion,
    };
  }

  const mainContentInvalidationVersion = await dependencies.updateAssistantMessageItemAndInvalidateMainContent(
    userId,
    workspaceId,
    {
      itemId: assistantItemId,
      sessionId,
      activeRunId,
      content: assistantContent,
      state: "in_progress",
    },
  );
  seenInvalidationVersions.set(event.id, mainContentInvalidationVersion);
  return {
    ...event,
    mainContentInvalidationVersion,
  };
};

const finalizeAssistantToolCalls = (
  assistantContent: ReadonlyArray<UnconvertedContentPart>,
): ReadonlyArray<UnconvertedContentPart> =>
  finalizePendingToolCallContent(
    assistantContent,
    INCOMPLETE_TOOL_CALL_PROVIDER_STATUS,
    INTERRUPTED_TOOL_CALL_OUTPUT,
  );

/**
 * Runs one persisted chat session against the OpenAI runtime while keeping the
 * local transcript and session-level invalidation state in Postgres.
 *
 * Tool completions can reach the browser through the live stream immediately or
 * through later `/api/chat` polling after reconnect/recovery. The runtime
 * therefore persists main-content invalidation on the session row at tool
 * completion time so both delivery paths observe the same refresh signal.
 */
export const runPersistedChatSessionWithDeps = async (
  params: StartPersistedChatRunParams,
  dependencies: ChatRuntimeDependencies,
): Promise<void> => {
  let assistantContent: ReadonlyArray<UnconvertedContentPart> = [];
  let assistantOpenAIItems: ReadonlyArray<StoredOpenAIReplayItem> | undefined;
  let pendingObservationOutcome: ChatTurnOutcome | null = null;
  let pendingCancellationOutcome: ChatCancellationObservationOutcome | null = null;
  let activeRootPersistenceError: unknown | null = null;
  let activeRootPersistenceFailed = false;
  let cancellationLogged = false;
  let doneEventPending = false;
  let draftWritePending = false;
  let draftWriteTimer: ReturnType<typeof setTimeout> | null = null;
  let draftWriteInFlight: Promise<void> | null = null;
  let draftWriteFailure: Readonly<{ error: unknown }> | null = null;
  const seenInvalidationVersions = new Map<string, number>();
  const getPendingObservationOutcome = (): ChatTurnOutcome | null =>
    pendingObservationOutcome;
  const heartbeatTimer = setInterval(() => {
    void dependencies.touchChatSessionHeartbeat(
      params.userId,
      params.workspaceId,
      params.sessionId,
      params.activeRunId,
    ).catch((error) => {
      // The run's next workspace-scoped write fails the same way and logs it once.
      if (error instanceof WorkspaceAccessError) {
        clearInterval(heartbeatTimer);
        return;
      }
      log(createChatErrorLogEvent(params.diagnostics, "stream", error));
    });
  }, CHAT_RUN_HEARTBEAT_INTERVAL_MS);

  const saveAssistantProgress = (): Promise<void> =>
    updateAssistantInProgress(
      dependencies,
      params.userId,
      params.workspaceId,
      params.sessionId,
      params.activeRunId,
      params.assistantItemId,
      assistantContent,
    );

  const scheduleDraftWrite = (): void => {
    if (
      !draftWritePending
      || draftWriteTimer !== null
      || draftWriteInFlight !== null
      || draftWriteFailure !== null
      || !isCurrentActiveChatRun(params.sessionId, params.activeRunId)
    ) {
      return;
    }

    draftWriteTimer = setTimeout(() => {
      draftWriteTimer = null;
      if (!isCurrentActiveChatRun(params.sessionId, params.activeRunId)) {
        return;
      }

      draftWritePending = false;
      draftWriteInFlight = saveAssistantProgress().catch((error: unknown): void => {
        draftWriteFailure = { error };
        getCurrentActiveChatRun(params.sessionId, params.activeRunId)?.abortController.abort();
      }).finally((): void => {
        draftWriteInFlight = null;
        scheduleDraftWrite();
      });
    }, CHAT_DRAFT_WRITE_INTERVAL_MS);
  };

  // The next checkpoint saves the full transcript, so only the already-started write must finish.
  const discardPendingDraftAndWaitForWrite = async (): Promise<void> => {
    draftWritePending = false;
    if (draftWriteTimer !== null) {
      clearTimeout(draftWriteTimer);
      draftWriteTimer = null;
    }
    await draftWriteInFlight;
  };

  const throwDraftWriteFailure = (): void => {
    if (draftWriteFailure !== null) {
      throw draftWriteFailure.error;
    }
  };

  const classifyPersistenceFailure = (
    error: unknown,
  ): ChatInvalidatedObservationOutcome => {
    if (error instanceof ChatSessionRunTransitionError) {
      logRunTransitionSkipped(error, params);
      return { kind: "invalidated" };
    }

    activeRootPersistenceFailed = true;
    activeRootPersistenceError = error;
    throw error;
  };

  const stopOpenAILoop = (outcome: ChatTurnOutcome): never => {
    pendingObservationOutcome = outcome;
    throw CHAT_RUN_LOOP_STOP_SIGNAL;
  };

  const logUserCancellation = (): void => {
    if (cancellationLogged) {
      return;
    }

    cancellationLogged = true;
    log({
      domain: "chat",
      action: "run_cancelled",
      vendor: "openai",
      requestId: params.requestId,
      sessionId: params.sessionId,
      userId: params.userId,
      workspaceId: params.workspaceId,
    });
  };

  const persistUserCancellationIfNeeded = async (): Promise<
    ChatCancellationObservationOutcome | null
  > => {
    const activeRun = getActiveChatRun(params.sessionId);
    if (
      activeRun === undefined
      || activeRun.activeRunId !== params.activeRunId
      || activeRun.stopRequestedByUser !== true
    ) {
      return null;
    }
    if (pendingCancellationOutcome?.kind === "invalidated") {
      return pendingCancellationOutcome;
    }

    await discardPendingDraftAndWaitForWrite();
    assistantContent = buildUserStoppedAssistantContent(assistantContent);
    if (activeRun.cancellationState === "persisted") {
      logUserCancellation();
      pendingCancellationOutcome = {
        kind: "cancelled",
        assistantContent,
      };
      return pendingCancellationOutcome;
    }

    try {
      await dependencies.persistAssistantCancelled(params.userId, params.workspaceId, {
        sessionId: params.sessionId,
        activeRunId: params.activeRunId,
        assistantItemId: params.assistantItemId,
        assistantContent,
      });
    } catch (error) {
      pendingCancellationOutcome = classifyPersistenceFailure(error);
      return pendingCancellationOutcome;
    }
    activeRun.cancellationState = "persisted";
    logUserCancellation();
    pendingCancellationOutcome = {
      kind: "cancelled",
      assistantContent,
    };
    return pendingCancellationOutcome;
  };

  const stopOpenAILoopIfInterrupted = (
    cancellationOutcome: ChatCancellationObservationOutcome | null,
  ): void => {
    const existingObservationOutcome = getPendingObservationOutcome();
    if (existingObservationOutcome !== null) {
      stopOpenAILoop(existingObservationOutcome);
    }

    if (cancellationOutcome !== null) {
      stopOpenAILoop(cancellationOutcome);
    }

    if (!isCurrentActiveChatRun(params.sessionId, params.activeRunId)) {
      stopOpenAILoop({ kind: "invalidated" });
    }
  };

  const persistTerminalFailure = async (
    errorMessage: string,
  ): Promise<ChatFailureObservationOutcome> => {
    assistantContent = finalizeAssistantToolCalls(assistantContent);
    try {
      await dependencies.persistAssistantTerminalError(params.userId, params.workspaceId, {
        sessionId: params.sessionId,
        activeRunId: params.activeRunId,
        assistantItemId: params.assistantItemId,
        assistantContent,
        ...(assistantOpenAIItems === undefined ? {} : { assistantOpenAIItems }),
        errorMessage,
        sessionState: "idle",
      });
    } catch (error) {
      return classifyPersistenceFailure(error);
    }

    return {
      kind: "failed",
      assistantContent,
      message: errorMessage,
    };
  };

  try {
    await dependencies.beginTaskProtection();
    let heartbeatTouched: boolean;
    try {
      heartbeatTouched = await dependencies.touchChatSessionHeartbeat(
        params.userId,
        params.workspaceId,
        params.sessionId,
        params.activeRunId,
      );
    } catch (error) {
      logChatRunError({ diagnostics: params.diagnostics, stage: "stream", error });
      return;
    }
    if (!heartbeatTouched) {
      throw new ChatSessionRunTransitionError({
        sessionId: params.sessionId,
        activeRunId: params.activeRunId,
        operation: "admit runtime start",
      });
    }

    await dependencies.runInChatTurnSpan(
      {
        requestId: params.requestId,
        userId: params.userId,
        workspaceId: params.workspaceId,
        sessionId: params.sessionId,
        turnId: params.activeRunId,
        assistantItemId: params.assistantItemId,
        model: params.modelRouting.effectiveModel,
        reasoningEffort: params.modelRouting.effectiveReasoningEffort,
        turnIndex: params.diagnostics.messageCount,
      },
      async (): Promise<ChatTurnOutcome> => {
        const prepareProgressCheckpoint = async (): Promise<void> => {
          await discardPendingDraftAndWaitForWrite();
          stopOpenAILoopIfInterrupted(await persistUserCancellationIfNeeded());
        };

        const beforeToolDispatch = async (): Promise<void> => {
          await prepareProgressCheckpoint();
          throwDraftWriteFailure();
          // A Stop on another replica can leave the local abort signal active.
          await saveAssistantProgress().catch((error: unknown): never => {
            if (error instanceof ChatSessionRunTransitionError || error instanceof WorkspaceAccessError) {
              stopOpenAILoop(classifyPersistenceFailure(error));
            }

            draftWriteFailure = { error };
            throw error;
          });
          stopOpenAILoopIfInterrupted(null);
        };

        const handleOpenAILoopEvent = async (loopEvent: ChatStreamEvent): Promise<void> => {
          const event = normalizeToolCallProgressEvent(loopEvent);
          const existingObservationOutcome = getPendingObservationOutcome();
          if (existingObservationOutcome !== null) {
            stopOpenAILoop(existingObservationOutcome);
          }

          const initialCancellationOutcome = await persistUserCancellationIfNeeded();
          stopOpenAILoopIfInterrupted(initialCancellationOutcome);

          const hasLocalToolResult = event.type === "tool_call" && event.output !== undefined;
          if (!hasLocalToolResult) {
            throwDraftWriteFailure();
          }

          if (event.type === "done") {
            doneEventPending = true;
            return;
          }

          if (event.type === "error") {
            await prepareProgressCheckpoint();
            throwDraftWriteFailure();

            const failureOutcome = await persistTerminalFailure(event.message);
            const cancellationOutcome = await persistUserCancellationIfNeeded();
            if (cancellationOutcome !== null) {
              stopOpenAILoop(cancellationOutcome);
            }
            if (
              failureOutcome.kind === "invalidated"
              || !isCurrentActiveChatRun(params.sessionId, params.activeRunId)
            ) {
              stopOpenAILoop(failureOutcome);
            }
            broadcastChatEvent(params.sessionId, params.activeRunId, event);
            stopOpenAILoop(failureOutcome);
          }

          if (event.type === "delta") {
            assistantContent = applyAssistantDelta(assistantContent, event);
          } else if (event.type === "reasoning_summary") {
            assistantContent = upsertReasoningSummaryContent(
              assistantContent,
              createReasoningSummaryContentPart(event),
            );
          } else if (event.type === "tool_call") {
            assistantContent = upsertToolCallContent(assistantContent, createToolCallContentPart(event));
            if (hasLocalToolResult) {
              await prepareProgressCheckpoint();
              const draftError = draftWriteFailure?.error;
              if (draftError instanceof ChatSessionRunTransitionError || draftError instanceof WorkspaceAccessError) {
                throw draftError;
              }

              const eventToBroadcast = await persistToolCallProgress(
                dependencies,
                params.userId,
                params.workspaceId,
                params.sessionId,
                params.activeRunId,
                params.assistantItemId,
                assistantContent,
                event,
                seenInvalidationVersions,
              ).catch((error: unknown): never =>
                stopOpenAILoop(classifyPersistenceFailure(error)),
              );
              const postPersistenceCancellationOutcome = await persistUserCancellationIfNeeded();
              stopOpenAILoopIfInterrupted(postPersistenceCancellationOutcome);
              broadcastChatEvent(params.sessionId, params.activeRunId, eventToBroadcast);
              // A completed action can still be saved before ending the run for a failed draft.
              throwDraftWriteFailure();
              return;
            }
          } else {
            broadcastChatEvent(params.sessionId, params.activeRunId, event);
            return;
          }

          draftWritePending = true;
          scheduleDraftWrite();
          broadcastChatEvent(params.sessionId, params.activeRunId, event);
        };

        let completion: Awaited<ReturnType<ChatRuntimeDependencies["runOpenAILoop"]>>;
        try {
          completion = await dependencies.runOpenAILoop({
            requestId: params.requestId,
            userId: params.userId,
            workspaceId: params.workspaceId,
            sessionId: params.sessionId,
            turnId: params.activeRunId,
            locale: params.locale,
            timezone: params.timezone,
            isDemoMode: params.isDemoMode,
            localMessages: params.localMessages,
            turnInput: params.turnInput,
            model: params.modelRouting.effectiveModel,
            reasoningEffort: params.modelRouting.effectiveReasoningEffort,
            beforeToolDispatch,
            onReplayCheckpoint: (items): void => {
              assistantOpenAIItems = items;
            },
            signal: getCurrentActiveChatRun(params.sessionId, params.activeRunId)?.abortController.signal,
          }, handleOpenAILoopEvent);
          await discardPendingDraftAndWaitForWrite();
          throwDraftWriteFailure();
        } catch (loopError) {
          await discardPendingDraftAndWaitForWrite();
          if (activeRootPersistenceFailed && loopError === activeRootPersistenceError) {
            throw loopError;
          }
          const error = draftWriteFailure === null ? loopError : draftWriteFailure.error;

          const activeRun = getActiveChatRun(params.sessionId);
          const stoppedByUser = activeRun?.activeRunId === params.activeRunId
            && activeRun.stopRequestedByUser === true;

          if (stoppedByUser) {
            if (loopError instanceof Error && loopError !== error) {
              reportHandledChatFailure({ error: loopError });
            }
            const unexpectedFailure = !(error instanceof ChatSessionRunTransitionError)
              && error !== CHAT_RUN_LOOP_STOP_SIGNAL
              && !isUserAbortError(error);
            if (unexpectedFailure) {
              reportHandledChatFailure({ error: error instanceof Error ? error : null });
            }
            const cancellationOutcome = await persistUserCancellationIfNeeded();
            if (error instanceof ChatSessionRunTransitionError) {
              logRunTransitionSkipped(error, params);
            } else if (unexpectedFailure) {
              log(createChatErrorLogEvent(params.diagnostics, "agent", error));
            }
            if (cancellationOutcome === null) {
              return { kind: "invalidated" };
            }
            return cancellationOutcome;
          }

          if (error === CHAT_RUN_LOOP_STOP_SIGNAL) {
            const stoppedObservationOutcome = getPendingObservationOutcome();
            if (stoppedObservationOutcome === null) {
              throw new Error("Chat loop stopped without a pending observation outcome");
            }
            return stoppedObservationOutcome;
          }

          const emittedObservationOutcome = getPendingObservationOutcome();
          if (emittedObservationOutcome !== null) {
            return emittedObservationOutcome;
          }

          if (error instanceof ChatSessionRunTransitionError) {
            logRunTransitionSkipped(error, params);
            return { kind: "invalidated" };
          }

          if (!isCurrentActiveChatRun(params.sessionId, params.activeRunId)) {
            return { kind: "invalidated" };
          }

          if (draftWriteFailure !== null && error instanceof WorkspaceAccessError) {
            classifyPersistenceFailure(error);
          }

          const userFacingMessage = draftWriteFailure === null
            ? buildUserFacingChatErrorMessage(params.locale, error)
            : t(params.locale, "chat.draftSaveError");
          reportHandledChatFailure({ error: error instanceof Error ? error : null });
          const failureOutcome = await persistTerminalFailure(userFacingMessage);
          const cancellationOutcome = await persistUserCancellationIfNeeded();
          if (cancellationOutcome !== null) {
            return cancellationOutcome;
          }
          if (failureOutcome.kind === "invalidated") {
            return failureOutcome;
          }
          broadcastChatEvent(params.sessionId, params.activeRunId, {
            type: "error",
            message: userFacingMessage,
          });
          log(createChatErrorLogEvent(params.diagnostics, "agent", error));
          return failureOutcome;
        }

        const loopObservationOutcome = getPendingObservationOutcome();
        if (loopObservationOutcome?.kind === "invalidated") {
          return loopObservationOutcome;
        }

        const cancellationOutcome = await persistUserCancellationIfNeeded();
        if (cancellationOutcome !== null) {
          return cancellationOutcome;
        }

        const persistedObservationOutcome = getPendingObservationOutcome();
        if (persistedObservationOutcome !== null) {
          return persistedObservationOutcome;
        }

        if (!isCurrentActiveChatRun(params.sessionId, params.activeRunId)) {
          return { kind: "invalidated" };
        }

        assistantOpenAIItems = completion.openaiItems;
        assistantContent = finalizeAssistantToolCalls(assistantContent);
        let completionInvalidationOutcome: ChatInvalidatedObservationOutcome | null = null;
        try {
          await dependencies.completeChatRun(
            params.userId,
            params.workspaceId,
            {
              sessionId: params.sessionId,
              activeRunId: params.activeRunId,
              assistantItemId: params.assistantItemId,
              assistantContent,
              assistantOpenAIItems,
              ...(completion.replayMeasurement === undefined
                ? {}
                : { assistantReplayMeasurement: completion.replayMeasurement }),
            },
          );
        } catch (error) {
          completionInvalidationOutcome = classifyPersistenceFailure(error);
        }
        const postCompletionCancellationOutcome = await persistUserCancellationIfNeeded();
        if (postCompletionCancellationOutcome !== null) {
          return postCompletionCancellationOutcome;
        }
        if (completionInvalidationOutcome !== null) {
          return completionInvalidationOutcome;
        }
        if (doneEventPending) {
          broadcastChatEvent(params.sessionId, params.activeRunId, { type: "done" });
        }
        return {
          kind: "completed",
          assistantContent,
        };
      },
    );
  } catch (error) {
    if (activeRootPersistenceFailed && error === activeRootPersistenceError) {
      throw error;
    }

    const activeRun = getActiveChatRun(params.sessionId);
    const stoppedByUser = activeRun?.activeRunId === params.activeRunId && activeRun.stopRequestedByUser === true;

    if (stoppedByUser && isUserAbortError(error)) {
      await persistUserCancellationIfNeeded();
      return;
    }

    if (error instanceof ChatSessionRunTransitionError) {
      logRunTransitionSkipped(error, params);
      return;
    }

    const userFacingMessage = buildUserFacingChatErrorMessage(params.locale, error);
    reportHandledChatFailure({ error: error instanceof Error ? error : null });
    assistantContent = finalizeAssistantToolCalls(assistantContent);
    try {
      await dependencies.persistAssistantTerminalError(params.userId, params.workspaceId, {
        sessionId: params.sessionId,
        activeRunId: params.activeRunId,
        assistantItemId: params.assistantItemId,
        assistantContent,
        ...(assistantOpenAIItems === undefined ? {} : { assistantOpenAIItems }),
        errorMessage: userFacingMessage,
        sessionState: "idle",
      });
    } catch (persistError) {
      if (persistError instanceof ChatSessionRunTransitionError) {
        logRunTransitionSkipped(persistError, params);
        return;
      }

      throw persistError;
    }
    broadcastChatEvent(params.sessionId, params.activeRunId, { type: "error", message: userFacingMessage });
    log(createChatErrorLogEvent(params.diagnostics, "agent", error));
  } finally {
    clearInterval(heartbeatTimer);
    closeActiveChatRunIfCurrent(params.sessionId, params.activeRunId);
    await dependencies.endTaskProtection();
  }
};

const runPersistedChatSession = async (
  params: StartPersistedChatRunParams,
): Promise<void> =>
  runPersistedChatSessionWithDeps(params, DEFAULT_CHAT_RUNTIME_DEPENDENCIES);

export const hasActiveChatRun = (sessionId: string, activeRunId: string): boolean => {
  return isCurrentActiveChatRun(sessionId, activeRunId);
};

export const hasActiveChatSessionRun = (sessionId: string): boolean =>
  activeChatRuns.get(sessionId)?.cancellationState === "active";

export const reserveChatRunStart = (
  sessionId: string,
  activeRunId: string,
): ChatRunStartReservationResult => {
  const existingReservation = chatRunStartReservations.get(sessionId);
  if (existingReservation !== undefined) {
    return {
      kind: existingReservation.activeRunId === activeRunId
        ? "same_turn_pending"
        : "conflict",
    };
  }

  const existingRun = activeChatRuns.get(sessionId);
  if (existingRun !== undefined) {
    if (existingRun.activeRunId === activeRunId) {
      return { kind: "same_turn_accepted" };
    }
    if (existingRun.cancellationState !== "persisted") {
      return { kind: "conflict" };
    }

    closeRunSubscribers(existingRun);
    activeChatRuns.delete(sessionId);
  }

  const reservationId = Symbol(sessionId);
  const reservation: ChatRunStartReservation = {
    sessionId,
    activeRunId,
    reservationId,
  };
  chatRunStartReservations.set(sessionId, {
    activeRunId,
    reservationId,
  });
  return {
    kind: "reserved",
    reservation,
  };
};

export const releaseChatRunStartReservation = (
  reservation: ChatRunStartReservation,
): void => {
  const currentReservation = chatRunStartReservations.get(reservation.sessionId);
  if (
    currentReservation?.reservationId !== reservation.reservationId
    || currentReservation.activeRunId !== reservation.activeRunId
  ) {
    return;
  }

  chatRunStartReservations.delete(reservation.sessionId);
};

export const startPersistedChatRunWithDeps = (
  params: StartPersistedChatRunParams,
  reservation: ChatRunStartReservation,
  dependencies: ChatRuntimeDependencies,
): AsyncGenerator<ChatStreamEvent> => {
  if (params.activeRunId !== reservation.activeRunId) {
    throw new Error(
      `Chat run start reservation belongs to another run: sessionId=${params.sessionId}, activeRunId=${params.activeRunId}`,
    );
  }
  consumeChatRunStartReservation(reservation);

  const existingRun = activeChatRuns.get(params.sessionId);
  if (existingRun !== undefined) {
    if (existingRun.cancellationState !== "persisted") {
      throw new Error(`Chat session already has an active in-process run: ${params.sessionId}`);
    }

    closeRunSubscribers(existingRun);
    activeChatRuns.delete(params.sessionId);
  }

  const abortController = new AbortController();
  const subscriber = createChatRunSubscriber(params.sessionId);
  activeChatRuns.set(params.sessionId, {
    activeRunId: params.activeRunId,
    subscribers: new Set([subscriber]),
    abortController,
    stopRequestedByUser: false,
    cancellationState: "active",
  });

  void runPersistedChatSessionWithDeps(params, dependencies).catch((error) => {
    logChatRunError({ diagnostics: params.diagnostics, stage: "agent", error });
  });

  return subscriber.createIterator();
};

export const startPersistedChatRun = (
  params: StartPersistedChatRunParams,
  reservation: ChatRunStartReservation,
): AsyncGenerator<ChatStreamEvent> =>
  startPersistedChatRunWithDeps(params, reservation, DEFAULT_CHAT_RUNTIME_DEPENDENCIES);

export const stopActiveChatRun = (
  sessionId: string,
  expectedActiveRunId: string,
): StopActiveChatRunResult => {
  const activeRun = activeChatRuns.get(sessionId);
  if (
    activeRun === undefined
    || activeRun.activeRunId !== expectedActiveRunId
    || activeRun.cancellationState !== "active"
  ) {
    return { stopped: false };
  }

  activeRun.stopRequestedByUser = true;
  activeRun.cancellationState = "requested";
  activeRun.abortController.abort();
  closeSubscribers(sessionId);
  return { stopped: true, activeRunId: activeRun.activeRunId };
};

export const markActiveChatRunCancellationPersisted = (
  sessionId: string,
  activeRunId: string,
): void => {
  const activeRun = activeChatRuns.get(sessionId);
  if (activeRun === undefined || activeRun.activeRunId !== activeRunId) {
    return;
  }

  activeRun.cancellationState = "persisted";
};

export const createActiveChatRunForTests = (
  sessionId: string,
  activeRunId: string,
): void => {
  if (activeChatRuns.has(sessionId)) {
    throw new Error(`Active chat run already exists for tests: ${sessionId}`);
  }

  activeChatRuns.set(sessionId, {
    activeRunId,
    subscribers: new Set(),
    abortController: new AbortController(),
    stopRequestedByUser: false,
    cancellationState: "active",
  });
};

export const clearActiveChatRunForTests = (
  sessionId: string,
): void => {
  activeChatRuns.delete(sessionId);
  chatRunStartReservations.delete(sessionId);
};

export const getActiveChatRunSubscriberCountForTests = (
  sessionId: string,
): number =>
  activeChatRuns.get(sessionId)?.subscribers.size ?? 0;
