import type { SupportedLocale } from "@/lib/locale";
import type {
  ChatHistoryMeasurement,
  StoredChatMessage,
  StoredOpenAIReplayItem,
} from "@/server/chat/openai/responses/replayItems";
import type { ChatModelRoutingDecision } from "@/server/chat/modelRouting";
import type { UnconvertedContentPart } from "@/server/chat/types";

export type ChatSessionRunState = "idle" | "running" | "interrupted";
export type ChatSessionTerminalState = Exclude<ChatSessionRunState, "running">;
export type ChatItemState = "in_progress" | "completed" | "error" | "cancelled";

export const INCOMPLETE_TOOL_CALL_PROVIDER_STATUS = "incomplete";
export const STOPPED_BY_USER_TOOL_OUTPUT = "Stopped by user";
export const INTERRUPTED_TOOL_CALL_OUTPUT = "Interrupted before output was captured.";
export const FAILED_TOOL_CALL_OUTPUT = "Tool failed before returning output.";

export class ChatSessionNotFoundError extends Error {
  public constructor(sessionId: string) {
    super(`Chat session not found: ${sessionId}`);
    this.name = "ChatSessionNotFoundError";
  }
}

export class ChatSessionConflictError extends Error {
  public constructor(sessionId: string) {
    super(`Chat session already has an active run: ${sessionId}`);
    this.name = "ChatSessionConflictError";
  }
}

export class ChatTurnCancelledError extends Error {
  public constructor(sessionId: string, turnId: string) {
    super(`Chat turn was cancelled: sessionId=${sessionId}, turnId=${turnId}`);
    this.name = "ChatTurnCancelledError";
  }
}

export class ChatSessionRunTransitionError extends Error {
  public readonly sessionId: string;
  public readonly activeRunId: string;
  public readonly operation: string;
  public readonly targetState: ChatSessionTerminalState | undefined;

  public constructor(params: Readonly<{
    sessionId: string;
    activeRunId: string;
    operation: string;
    targetState?: ChatSessionTerminalState;
  }>) {
    super([
      `Chat session run transition failed: operation=${params.operation}`,
      `sessionId=${params.sessionId}`,
      `activeRunId=${params.activeRunId}`,
      ...(params.targetState === undefined ? [] : [`targetState=${params.targetState}`]),
    ].join(", "));
    this.name = "ChatSessionRunTransitionError";
    this.sessionId = params.sessionId;
    this.activeRunId = params.activeRunId;
    this.operation = params.operation;
    this.targetState = params.targetState;
  }
}

export type PersistedChatMessageItem = Readonly<{
  itemId: string;
  sessionId: string;
  role: "user" | "assistant";
  content: ReadonlyArray<UnconvertedContentPart>;
  openaiItems?: ReadonlyArray<StoredOpenAIReplayItem>;
  initialLocale?: SupportedLocale;
  replayMeasurement?: ChatHistoryMeasurement;
  state: ChatItemState;
  isError: boolean;
  isStopped: boolean;
  timestamp: number;
  updatedAt: number;
}>;

export type ChatSessionSnapshot = Readonly<{
  sessionId: string;
  runState: ChatSessionRunState;
  updatedAt: number;
  activeRunId: string | null;
  activeRunHeartbeatAt: number | null;
  mainContentInvalidationVersion: number;
  messages: ReadonlyArray<PersistedChatMessageItem>;
}>;

export type PreparedChatRun = Readonly<{
  sessionId: string;
  activeRunId: string;
  assistantItem: PersistedChatMessageItem;
  localMessages: ReadonlyArray<StoredChatMessage>;
  turnInput: ReadonlyArray<UnconvertedContentPart>;
  modelRouting: ChatModelRoutingDecision;
}>;

export type PrepareChatRunResult =
  | Readonly<{
    kind: "started";
    preparedRun: PreparedChatRun;
  }>
  | Readonly<{
    kind: "already_accepted";
    sessionId: string;
  }>;

export type InsertChatItemParams = Readonly<{
  itemId: string | null;
  sessionId: string;
  role: "user" | "assistant";
  state: ChatItemState;
  content: ReadonlyArray<UnconvertedContentPart>;
  initialLocale?: SupportedLocale;
  assistantOpenAIItems?: ReadonlyArray<StoredOpenAIReplayItem>;
}>;

export type UpdateChatMessageItemParams = Readonly<{
  sessionId: string;
  itemId: string;
  content: ReadonlyArray<UnconvertedContentPart>;
  state: ChatItemState;
  assistantOpenAIItems?: ReadonlyArray<StoredOpenAIReplayItem>;
  assistantReplayMeasurement?: ChatHistoryMeasurement;
}>;

export type UpdateChatMessageItemAndInvalidateMainContentParams = Readonly<{
  sessionId: string;
  itemId: string;
  content: ReadonlyArray<UnconvertedContentPart>;
  state: ChatItemState;
  assistantOpenAIItems?: ReadonlyArray<StoredOpenAIReplayItem>;
}>;

export type RunScopedUpdateChatMessageItemParams = UpdateChatMessageItemParams & Readonly<{
  activeRunId: string;
}>;

export type RunScopedUpdateChatMessageItemAndInvalidateMainContentParams = UpdateChatMessageItemAndInvalidateMainContentParams & Readonly<{
  activeRunId: string;
}>;

export type PersistAssistantTerminalErrorParams = Readonly<{
  sessionId: string;
  activeRunId: string;
  assistantItemId: string;
  assistantContent: ReadonlyArray<UnconvertedContentPart>;
  assistantOpenAIItems?: ReadonlyArray<StoredOpenAIReplayItem>;
  errorMessage: string;
  sessionState: ChatSessionTerminalState;
}>;

export type PersistAssistantCancelledParams = Readonly<{
  sessionId: string;
  activeRunId: string;
  assistantItemId: string;
  assistantContent: ReadonlyArray<UnconvertedContentPart>;
  assistantOpenAIItems?: ReadonlyArray<StoredOpenAIReplayItem>;
}>;

export type CompleteChatRunParams = Readonly<{
  sessionId: string;
  activeRunId: string;
  assistantItemId: string;
  assistantContent: ReadonlyArray<UnconvertedContentPart>;
  assistantOpenAIItems?: ReadonlyArray<StoredOpenAIReplayItem>;
  /**
   * Recorded for every run whose stored items are what its last model call
   * sent, which is all of them but the tool-limit fallback: that branch stores a
   * compaction item and one synthetic line in place of an unusable answer, so
   * its measurement would describe a message that no longer exists and the turn
   * is sized by estimate instead.
   */
  assistantReplayMeasurement?: ChatHistoryMeasurement;
}>;

export type UserStoppedChatRunUpdatePlan = Readonly<{
  assistantItem: PersistedChatMessageItem | null;
  assistantContent: ReadonlyArray<UnconvertedContentPart> | null;
  assistantOpenAIItems: ReadonlyArray<StoredOpenAIReplayItem> | null;
  sessionState: ChatSessionTerminalState;
}>;

export type UserCancelChatRunResult =
  | "cancelled"
  | "not_running"
  | "run_changed";

export type UserCancelChatTurnResult =
  | "active_run_cancelled"
  | "cancellation_recorded"
  | "already_cancelled";

export const parseMainContentInvalidationVersion = (
  rawValue: string,
  operation: string,
): number => {
  const parsed = Number(rawValue);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(
      `Chat session ${operation} failed: invalid main_content_invalidation_version=${rawValue}`,
    );
  }

  return parsed;
};
