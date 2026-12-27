import type { SqlPolicyError } from "@expense-budget-tracker/agent-shared/sql-policy";
import { captureLoggedError, captureLoggedWarning, type GenericLoggedIssue, type LoggedIssue } from "@expense-budget-tracker/sentry-policy";
import type { ChatModelRoutingLogEvent } from "@/server/chat/modelRouting";
import type { ChatHistoryBoundary } from "@/server/chat/openai/responses/history";
import type { ModelCallTimeoutLimit } from "@/server/chat/openai/responses/modelCall";
import { ChatSandboxFunctionError } from "@/server/chat/sandbox/errors";

import { WorkspaceAccessError } from "@/server/workspaceErrors";
import type { ChatSandboxCommandDiagnostics } from "../../../sandbox/src/contract";

type ChatVendor = "openai";
type ToolStatus = "started" | "completed" | "error";
export type ChatErrorStage = "config" | "auth" | "stream" | "agent";
type ChatReplayDropReason = "missing_encrypted_content" | "missing_replay_fields";

/**
 * Optional vendor-side error context attached to chat error and retry log
 * events. Populated by extractOpenAIErrorContext from the OpenAI SDK error
 * shape so CloudWatch can filter by status / code / req_… without parsing
 * free-form message text.
 */
type ChatOpenAIErrorContextFields = Readonly<{
  errorClass?: string;
  httpStatus?: number;
  openaiErrorCode?: string;
  openaiErrorType?: string;
  openaiErrorParam?: string;
  openaiRequestId?: string;
  causeCode?: string;
}>;
type ChatModelCallTimeoutFields = Readonly<{
  timeoutLimit?: ModelCallTimeoutLimit;
  timeoutMs?: number;
  msSinceLastStreamEvent?: number;
  streamEventCount?: number;
}>;
type TaskProtectionAction =
  | "task_protection_enabled"
  | "task_protection_enable_failed"
  | "task_protection_renewed"
  | "task_protection_disabled"
  | "task_protection_disable_failed";
type ChatAttemptMetadata = Readonly<{
  attempt?: number;
  maxTurns?: number;
  autoContinuationUsed?: boolean;
  continuationBudgetRemaining?: number;
  maxTurnsHit?: boolean;
}>;

type ChatEvent =
  | ChatModelRoutingLogEvent
  | Readonly<{
    domain: "chat";
    action: "request";
    vendor: ChatVendor;
    model: string;
    requestId: string;
    messageCount: number;
    hasAttachments: boolean;
    attachmentCount?: number;
    attachmentFileNames?: ReadonlyArray<string>;
    attachmentMediaTypes?: ReadonlyArray<string>;
    spreadsheetAttachmentFileNames?: ReadonlyArray<string>;
  } & ChatAttemptMetadata>
  | Readonly<{
    domain: "chat";
    action: "turn_start";
    vendor: ChatVendor;
    requestId: string;
    sessionId: string;
    attempt: number;
    maxTurns: number;
    autoContinuationUsed: boolean;
    continuationBudgetRemaining: number;
  }>
  | Readonly<{
    domain: "chat";
    action: "run_cancel_requested" | "run_cancelled";
    vendor: ChatVendor;
    requestId?: string;
    sessionId: string;
    userId?: string;
    workspaceId?: string;
  }>
  /**
   * One record per executed chat tool call. For a returned failure `errorCode`
   * is the agent error code the model itself received, so CloudWatch counts
   * failures by the same code the MCP surface and the machine API report; a
   * call that threw before producing any model-facing payload is recorded as
   * the synthesized `"internal_error"`. `workspaceId` is the chat session's
   * workspace, so failures group per workspace even when the call produced no
   * workspace of its own.
   */
  | Readonly<{
    domain: "chat";
    action: "tool_call";
    vendor: ChatVendor;
    tool: string;
    status: ToolStatus;
    durationMs: number;
    errorCode: string | null;
    requestId: string;
    userId: string;
    workspaceId: string;
    sessionId: string;
  }>
  | Readonly<{
    domain: "chat";
    action: TaskProtectionAction;
    activeProtectedRunCount: number;
    expiresInMinutes?: number;
    error?: string;
  }>
  | Readonly<{
    domain: "chat";
    action: "task_protection_renewal_ceiling_reached";
    activeProtectedRunCount: number;
    protectionWindowAgeMs: number;
  }>
  | Readonly<{
    domain: "chat";
    action: "response";
    vendor: ChatVendor;
    requestId: string;
    userId: string;
    sessionId: string;
    model: string;
    callIndex: number;
    promptCacheKey: string;
    stopReason: string;
    durationMs: number;
    inputTokens: number;
    cachedTokens: number;
    cachedRatio: number;
    outputTokens: number;
    totalTokens: number;
  }>
  | Readonly<{
    domain: "chat";
    action: "tool_call_limit_reached";
    vendor: ChatVendor;
    requestId: string;
    sessionId: string;
    toolEnabledModelCallLimit: number;
    callIndex: number;
  }>
  | Readonly<{
    domain: "chat";
    action: "turn_time_limit_reached";
    vendor: ChatVendor;
    requestId: string;
    sessionId: string;
    elapsedMs: number;
    callIndex: number;
  }>
  | (Readonly<{
    domain: "chat";
    action: "model_call_retry";
    vendor: ChatVendor;
    requestId: string;
    sessionId: string;
    callIndex: number;
    attempt: number;
    maxAttempts: number;
    reason: string;
    delayMs: number;
    retryAfterMs?: number;
    error: string;
  }> & ChatOpenAIErrorContextFields)
  | Readonly<{
    domain: "chat";
    action: "replay_item_dropped";
    vendor: ChatVendor;
    itemType: "reasoning" | "compaction";
    reason: ChatReplayDropReason;
    count: number;
    /**
     * Joins the drop to the exact model call, and so to the `history_compacted`
     * record it is the negation of, which is keyed by `callIndex` too. Absent
     * for a session-history drop, which is emitted while building the input and
     * holds no request context.
     */
    requestId?: string;
    sessionId?: string;
    callIndex?: number;
  }>
  /**
   * The replayed session history was bounded before the first call of a turn:
   * `compaction` replays from the newest stored compaction item, `window` drops
   * the oldest turns to fit the sent-input budget, `stale_compaction` means the
   * history from that compaction item onward no longer fit, so the item was
   * dropped and the window applied instead.
   *
   * `unboundedSentInputTokens` is what the same turn would have sent replaying
   * the whole stored history, so the two token fields together show how much
   * the bound removed.
   */
  | Readonly<{
    domain: "chat";
    action: "history_bounded";
    vendor: ChatVendor;
    requestId: string;
    sessionId: string;
    boundary: Exclude<ChatHistoryBoundary, "none">;
    droppedMessages: number;
    unboundedSentInputTokens: number;
    sentInputTokens: number;
    budgetTokens: number;
  }>
  /**
   * A model call came back with a compaction item, so every later call of the
   * run and every later turn of the session replays from that item instead of
   * the context it absorbed.
   */
  | Readonly<{
    domain: "chat";
    action: "history_compacted";
    vendor: ChatVendor;
    requestId: string;
    sessionId: string;
    callIndex: number;
    /** One response can carry more than one; the newest one is replayed. */
    compactionItems: number;
    /** Pre-compaction input of this call: what the threshold was measured against. */
    callInputTokens: number;
  }>
  | Readonly<{
    domain: "chat";
    action: "stale_completed_run_recovered";
    sessionId: string;
    userId: string;
    workspaceId: string;
    activeRunId: string;
    lastMessageRole?: "user" | "assistant";
    lastMessageState?: "in_progress" | "completed" | "error" | "cancelled";
  }>
  /**
   * A chat request was refused because its `timezone` field is not a zone the
   * runtime can format dates in. This is invalid client input, not a server
   * failure, so the action is deliberately kept out of the `error` family that
   * the CloudWatch web error alarm pages on; it exists so the rejected value
   * stays searchable in logs.
   */
  | Readonly<{
    domain: "chat";
    action: "timezone_rejected";
    route: string;
    timezone: string;
  }>
  /**
   * A chat turn was refused because the demo/review account behind it reached
   * its rolling-hour turn cap. This is a working throttle, not a server
   * failure, so the action is deliberately kept out of the `error` family that
   * the CloudWatch web error alarm pages on; a throttled bot must not page the
   * on-call. It exists so the refusal stays searchable and countable in logs.
   */
  | Readonly<{
    domain: "chat";
    action: "demo_turn_rate_limited";
    route: string;
    userId: string;
    recentTurnCount: number;
    limit: number;
  }>
  /**
   * A chat attachment upload was minted or confirmed. Both are ordinary
   * working steps, so the action is deliberately kept out of the `error` family
   * that the CloudWatch web error alarm pages on; it exists so upload volume
   * and the gap between minted and confirmed stay countable per session.
   */
  | Readonly<{
    domain: "chat";
    action: "file_upload_minted" | "file_upload_confirmed";
    route: string;
    userId: string;
    workspaceId: string;
    sessionId: string;
    fileId: string;
    mediaType: string;
    sizeBytes: number;
  }>
  /**
   * A chat attachment upload was refused because the session's attachment mount
   * would pass the bytes an upload may take it to. A caller outcome rather than
   * a server failure, so the action is deliberately kept out of the `error`
   * family that the CloudWatch web error alarm pages on; a user who filled a
   * chat must not page the on-call. It exists so a filled session stays
   * searchable, and because `sessionFilesBytes` beside a session's minted and
   * confirmed counts is the only signal that rows minted but never uploaded are
   * what took the space.
   */
  | Readonly<{
    domain: "chat";
    action: "file_upload_session_bytes_refused";
    route: string;
    userId: string;
    workspaceId: string;
    sessionId: string;
    sessionFilesBytes: number;
    sizeBytes: number;
    limit: number;
  }>
  /**
   * One chat session's files were deleted on request: the objects went from the
   * bucket and their chat_files rows with them, while the session keeps its
   * messages. Counted per call, so a deletion that reclaimed nothing is still
   * visible, and kept out of the `error` family the web error alarm pages on.
   *
   * `failed` records a deletion that stopped partway: objectCount still counts
   * the objects that did go whenever the failure carried that count, rowCount
   * is 0 because no completed row deletion was recorded rather than because
   * the rows are known to survive, and the retry is idempotent.
   */
  | Readonly<{
    domain: "chat";
    action: "session_files_deleted";
    outcome: "deleted" | "failed";
    route: string;
    userId: string;
    workspaceId: string;
    sessionId: string;
    objectCount: number;
    rowCount: number;
    error: string | null;
  }>
  | Readonly<{
    domain: "chat";
    action: "run_transition_skipped";
    requestId: string;
    sessionId: string;
    userId: string;
    workspaceId: string;
    activeRunId: string;
    operation: string;
    targetState?: "idle" | "interrupted";
    error: string;
  }>
  | ChatFailureEvent;

type ChatFailureEvent = Readonly<{
  domain: "chat";
  action: "error";
  vendor: ChatVendor;
  stage: ChatErrorStage;
  error: string;
  requestId?: string;
  userId?: string;
  workspaceId?: string;
  sessionId?: string;
  model?: string;
  messageCount?: number;
  hasAttachments?: boolean;
  attachmentFileNames?: ReadonlyArray<string>;
} & ChatAttemptMetadata> & ChatOpenAIErrorContextFields & ChatModelCallTimeoutFields;

/**
 * The workspace of a chat request or run stopped being accessible to the user,
 * for example because it was deleted mid-run. Ordinary API routes answer the
 * same WorkspaceAccessError with a 409, so the action is deliberately kept out
 * of the `error` family that the CloudWatch web error alarm pages on.
 */
export type ChatWorkspaceUnavailableEvent = Readonly<{
  domain: "chat";
  action: "workspace_unavailable";
  vendor: ChatVendor;
  stage: ChatErrorStage;
  error: string;
  requestId?: string;
  userId?: string;
  workspaceId?: string;
  sessionId?: string;
}>;

export type ChatTranscriptionEvent = Readonly<{
  domain: "chat";
  action: "transcription_failed";
  vendor: ChatVendor;
  requestId: string;
  userId: string;
  workspaceId: string;
  source: "web";
  fileName: string;
  fileSize: number;
  fileExtension: string | null;
  mediaType: string;
  upstreamStatus: number | null;
  upstreamMessage: string | null;
  upstreamRequestId: string | null;
  error: string;
}>;

/**
 * Chat file objects reclaimed by this subsystem's own deletes. Not every
 * reclaim is one of these three events: the bucket expires an object 90 days
 * after it was written and logs nothing, and one session's files deleted on
 * request are counted by the `chat` `session_files_deleted` event.
 * `not_configured` records a workspace sweep on a deployment that stores no
 * chat file at all, which a displaced /work object has no counterpart for: its
 * row could not exist without a bucket.
 *
 * `workspace_objects_deleted` sweeps a workspace that went away, and objectCount
 * counts the objects actually deleted, including on the failure the error
 * propagates. `displaced_object_deleted` is the one object a /work save
 * replaced, whose row is already committed away - so a `failed` outcome is the
 * whole record of a leak the save deliberately did not raise on, and the same
 * holds for `unnamed_objects_deleted`.
 *
 * `unnamed_objects_deleted` reclaims keys nothing can name any more: a deleted
 * row's object, or the write slots of a sandbox invocation that no row of this
 * chat names. Its objectCount is the keys handed to the delete and not the
 * objects that existed - which slots were uploaded into is not knowable from
 * the answer, so every slot a request signed and no row took is handed over,
 * which on an ordinary command is most of them holding nothing.
 */
type ChatFilesEvent =
  | Readonly<{
    domain: "chat-files";
    action: "workspace_objects_deleted";
    outcome: "deleted" | "failed" | "not_configured";
    workspaceId: string;
    sessionCount: number;
    objectCount: number;
    error: string | null;
  }>
  | Readonly<{
    domain: "chat-files";
    action: "displaced_object_deleted";
    outcome: "deleted" | "failed";
    userId: string;
    workspaceId: string;
    sessionId: string;
    path: string;
    objectKey: string;
    error: string | null;
  }>
  | Readonly<{
    domain: "chat-files";
    action: "unnamed_objects_deleted";
    outcome: "deleted" | "failed";
    userId: string;
    workspaceId: string;
    sessionId: string;
    objectCount: number;
    error: string | null;
  }>;

/**
 * One `bash` command of the web chat's file sandbox: the metadata of every call
 * and the command the model wrote, which is the only record of what ran.
 *
 * No file content is logged on success. A non-zero exit carries a capped slice
 * of each stream, because a command that failed is the one case where the
 * output is the diagnosis and nothing else in CloudWatch holds it; a command
 * that worked is described by its counts alone.
 *
 * `outcome` separates the three endings that need different reading: the
 * sandbox ran the command, the chat refused to run it at all (demo mode, no
 * function configured, a file set past a bound), or the invocation itself
 * failed. Only the last is a server fault, and it is deliberately not in the
 * `error` action family the CloudWatch web error alarm pages on - the alarm
 * pages on the chat error the tool result also produces.
 */
type ChatSandboxEvent = Readonly<{
  domain: "chat";
  action: "sandbox_command";
  outcome: "completed" | "refused" | "failed";
  requestId: string;
  userId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  toolCallId: string;
  /** Cut to MAX_SANDBOX_COMMAND_LOG_CHARS: the model writes this text. */
  command: string;
  fileCount: number;
  workFileCount: number;
  mountedBytes: number;
  exitCode: number | null;
  durationMs: number;
  diagnostics?: ChatSandboxCommandDiagnostics;
  savedCount: number;
  deletedCount: number;
  noteCount: number;
  /** True when the model-facing output was cut and spilled to a /work file. */
  outputSpilled: boolean;
  /** Present only on a non-zero exit, each cut to MAX_SANDBOX_OUTPUT_LOG_CHARS. */
  stdoutSlice?: string;
  stderrSlice?: string;
  /** The refusal reason, or the invocation failure; null when the command ran. */
  error: string | null;
}>;

/**
 * One SQL call the code of a `bash` command made through the sandbox bridge:
 * the statement and how it ended, never the rows it read or returned.
 *
 * A failed statement is an `outcome` here rather than an `error` action: it is
 * the same ordinary tool failure the chat's own SQL tools answer, and the
 * unexpected failures among them log the chat `error` action beside this one.
 */
type ChatSandboxSqlEvent = Readonly<{
  domain: "chat";
  action: "sandbox_sql";
  kind: "query" | "execute";
  outcome: "succeeded" | "failed";
  /** The agent error code the code received; null on success. */
  errorCode: string | null;
  /** Cut to MAX_SANDBOX_SQL_LOG_CHARS; `sqlChars` counts the whole statement. */
  sql: string;
  sqlChars: number;
  durationMs: number;
  requestId: string;
  userId: string;
  workspaceId: string;
  sessionId: string;
  activeRunId: string;
}>;

/**
 * One derivative pass of a chat turn: how many uploads were waiting for a
 * conversion, what the pass did about them, and why it stopped.
 *
 * Deliberately not in the `error` action family the CloudWatch web error alarm
 * pages on. Every ending it records is a state of the session's files that the
 * next turn can still improve on - a permanent verdict included - while the
 * endings that are a fault of this deployment log the chat `error` action
 * beside this one and page on their own.
 *
 * `preparedCount`, `failedCount`, `unavailableCount` and `deferredCount`
 * partition `pendingCount`, so a session losing ground is visible as a sum.
 * `unavailableCount` is the one with no verdict behind it: a source counted
 * there is attempted again on the next turn, and nothing bounds how many turns
 * that repeats for, so a rising count over one session is an outage this layer
 * cannot stop paying for.
 *
 * `filesBytes` is what /files holds once the pass is done, which is the number
 * the aggregate ceiling is measured against, so a session approaching it is
 * visible before its commands start being refused.
 */
type ChatFileDerivativesEvent = Readonly<{
  domain: "chat";
  action: "file_derivatives";
  requestId: string;
  userId: string;
  workspaceId: string;
  sessionId: string;
  pendingCount: number;
  preparedCount: number;
  derivedCount: number;
  failedCount: number;
  unavailableCount: number;
  deferredCount: number;
  filesBytes: number;
  stopReason: "unrecordable" | "source_gone" | "aborted" | null;
}>;

/**
 * What one turn's prompt carried about this session's files: the listing, the
 * `view_file` results its stored history replayed, and the images of its
 * messages.
 *
 * All of them are standing per-turn costs, so this is the record that makes them
 * visible. `manifestChars` is a listing charged against the history budget on
 * every turn of a session that has files, and `expandedCount` is one object read
 * or one sandbox invocation each, paid before the first token of the turn and
 * bounded by CHAT_FILE_VIEW_REPLAYS_PER_TURN. It counts the reads attempted
 * rather than the ones that answered, so a read that failed is in it too.
 * `unavailableCount` is the results this input carries no bytes for - past that
 * bound, or no longer readable - which the model is told about instead, so
 * `viewCallCount` climbing while `expandedCount` sits at the bound is a session
 * the model keeps re-viewing in.
 *
 * `imageCount` is the distinct images of the messages this input may send, and
 * `residentImageCount` the ones it carries the bytes of. The reads attempted for
 * them are at most the smaller of `imageCount` and
 * CHAT_RESIDENT_IMAGES_PER_TURN, so the gap between the two numbers is the
 * images past that bound, the rows past the bytes one image may be shown as -
 * which are answered without a read of their own - and the reads that answered
 * with nothing or with bytes of another format. None of those records a fault,
 * because each is a state of the session's files rather than of this deployment;
 * only a read this deployment could not make does. A turn the user stopped reads
 * no image at all, so there `residentImageCount` is 0 against a non-zero
 * `imageCount` with nothing recorded beside it.
 */
type ChatFileContextEvent = Readonly<{
  domain: "chat";
  action: "file_context";
  requestId: string;
  userId: string;
  workspaceId: string;
  sessionId: string;
  fileCount: number;
  manifestChars: number;
  viewCallCount: number;
  expandedCount: number;
  unavailableCount: number;
  imageCount: number;
  residentImageCount: number;
  durationMs: number;
}>;

/**
 * What one turn's inline attachments became.
 *
 * `inlineCount` counts every attachment the pass set out to store - the turn's
 * own, plus the attachments of older payloads the session holds no row for and
 * the upload policy accepts - so `inlineCount` minus `storedCount` is the
 * attachments that became no file of the session. The model is told about those
 * in place of themselves rather than shown, bar a browser-preprocessed PDF: its
 * original bytes never reach the server, so it is counted and declined here
 * while the input still shows it, as the page text and page JPEGs the browser
 * sent in its place. `declinedCount` is the files refused for a reason of their
 * own, each of which also records that reason, and the
 * remainder is the attachments no count claims: the ones a `stopReason` left
 * unreached, and the attachment whose own failure is an `unrecordable`.
 * `unrecordable` is a deployment fault, whose own record is in the `error`
 * family beside this one; `aborted` is the user stopping the turn.
 *
 * `durationMs` is paid serially in front of the turn's first token, once per
 * attachment and with nothing capping how many a turn carries, which is why it
 * is recorded at all.
 */
type ChatFileIngestEvent = Readonly<{
  domain: "chat";
  action: "file_ingest";
  requestId: string;
  userId: string;
  workspaceId: string;
  sessionId: string;
  inlineCount: number;
  storedCount: number;
  declinedCount: number;
  /**
   * Inline attachments of the session's stored payloads this run replaced by a
   * reference to the file they are, and the ones left with no file to point at,
   * which read to the model as unavailable instead. Both are counted over every
   * payload on every turn, because the payloads keep their bytes.
   */
  referencedCount: number;
  unreferencedCount: number;
  stopReason: "unrecordable" | "aborted" | null;
  durationMs: number;
}>;

/**
 * One inline attachment stored as no file of the session, and why.
 *
 * Every reason here is a fact about the attachment or about what the session
 * already holds, never a fault of this deployment: a PDF whose original bytes
 * the browser never sent, a media type no stored name accepts, a name that
 * keeps no usable character, a /files the next file would not fit in, or a name
 * whose duplicate suffixes are spent.
 *
 * `mediaType` is the value the turn declared rather than the normalized one,
 * because a refusal of the type is about what arrived. `sizeBytes` is the bytes
 * of the attachment this pass holds, which is 0 for the PDF whose original
 * never arrived.
 */
type ChatFileIngestDeclinedEvent = Readonly<{
  domain: "chat";
  action: "file_ingest_declined";
  requestId: string;
  userId: string;
  workspaceId: string;
  sessionId: string;
  mediaType: string;
  sizeBytes: number;
  reason:
    | "pdf_original_not_sent"
    | "media_type_not_accepted"
    | "unusable_file_name"
    | "session_files_full"
    | "path_duplicates_exhausted";
}>;

/**
 * A sandbox invocation that was retried. Throttling and transport failures are
 * the only retried classes, so this records a capacity or network event rather
 * than a fault of the request, and the call may still have succeeded.
 */
type ChatSandboxRetryEvent = Readonly<{
  domain: "chat";
  action: "sandbox_invoke_retry";
  requestId: string;
  sessionId: string;
  attempt: number;
  attempts: number;
  error: string;
}>;

/**
 * The model writes the command, and nothing bounds its length but the chat's
 * own input budget, so the logged copy is cut to this prefix. The command the
 * sandbox receives is never truncated.
 */
export const MAX_SANDBOX_COMMAND_LOG_CHARS = 2_000;

/**
 * The sandbox's code writes the statement, and the policy caps only the whole
 * script at 100,000 characters, so the logged copy is cut to this prefix.
 */
export const MAX_SANDBOX_SQL_LOG_CHARS = 4_000;

/**
 * Stream slice one failed command may log. Long enough for a traceback or a
 * usage message, short enough that a failing loop cannot fill the log group.
 */
export const MAX_SANDBOX_OUTPUT_LOG_CHARS = 2_000;

type ApiEvent =
  | Readonly<{ domain: "api"; action: "error"; route: string; method: string; error: string }>
  | Readonly<{ domain: "api"; action: "shutdown_draining"; signal: string }>
  | Readonly<{ domain: "api"; action: "shutdown_chat_request_rejected"; route: string; method: string }>;

/**
 * A restricted SQL policy rejection, emitted by the web chat SQL tools when
 * they turn one into a response. It is ordinary client traffic, so it stays
 * out of the `error` action the CloudWatch web error alarm pages on. Only the
 * policy code and the policy reason are logged: no submitted statement text, no
 * parameter values and no result rows.
 * What these messages interpolate is SQL identifiers and bounded counts, and an
 * identifier is quoted verbatim, so the reason is cut to
 * MAX_SQL_POLICY_LOG_MESSAGE_CHARS before it is logged.
 */
type SqlPolicyRejectedEvent = Readonly<{
  domain: "sql-api";
  action: "sql_policy_rejected";
  code: SqlPolicyError["code"];
  message: string;
}>;

/**
 * A policy message can quote an identifier copied verbatim from the submitted
 * statement, and the policy caps only the whole script, so a single rejection
 * could otherwise write a ~100 KB log line. Callers cut the logged reason to
 * this prefix; the message returned to the caller is never truncated.
 */
export const MAX_SQL_POLICY_LOG_MESSAGE_CHARS = 500;

/** The answered error codes logged as a caller-provokable SQL request failure. */
export type SqlRequestFailedCode = "request_deadline_exceeded";

/**
 * A SQL request answered with a failure any caller can provoke, such as either
 * execution deadline. Like a policy rejection it is ordinary client traffic, so
 * the action is deliberately kept out of the `error` family that the CloudWatch
 * web error alarm pages on.
 */
type SqlRequestFailedEvent = Readonly<{
  domain: "sql-api";
  action: "sql_request_failed";
  code: SqlRequestFailedCode;
  message: string;
}>;

type SqlApiEvent =
  | Readonly<{ domain: "sql-api"; action: "query"; durationMs: number; rowCount: number }>
  | Readonly<{ domain: "sql-api"; action: "error"; error: string }>
  | SqlRequestFailedEvent
  | SqlPolicyRejectedEvent;

type AuthEvent =
  | Readonly<{ domain: "auth"; action: "refresh" }>
  | Readonly<{ domain: "auth"; action: "insecure_no_auth"; message: string }>
  | Readonly<{ domain: "auth"; action: "proxy_auth_error"; error: string }>
  | Readonly<{ domain: "auth"; action: "error"; error: string }>;

type AccountDeletionEvent = Readonly<{
  domain: "account-deletion";
  action: "error";
  leaseId: string;
  task: "files" | "identity";
  error: string;
}>;

/**
 * A pooled Postgres connection failed while idle, usually because the server
 * closed it (RDS maintenance, restart, or failover). node-postgres discards the
 * broken client on its own, so the action is deliberately kept out of the
 * `error` family that the CloudWatch web error alarm pages on.
 */
type DbEvent = Readonly<{ domain: "db"; action: "pool_error"; error: string }>;

type TrackerEvent = Readonly<{
  domain: "tracker";
  action: "workspace_load_failed" | "workspace_preferences_unavailable";
  workspaceId: string;
  error: string;
}>;

/**
 * A span could not be started, or the exporter could not store spans in
 * llm_telemetry_spans. Spans are best-effort data and a failure is dropped
 * without touching any chat, so none of these actions is in the `error`
 * family that the CloudWatch web error alarm pages on.
 */
type TelemetryEvent =
  | Readonly<{ domain: "telemetry"; action: "span_export_failed"; rowCount: number; error: string }>
  | Readonly<{
    domain: "telemetry";
    action: "spans_skipped";
    spanCount: number;
    missingAttributes: ReadonlyArray<string>;
    spanNames: ReadonlyArray<string>;
  }>
  | Readonly<{ domain: "telemetry"; action: "pool_error"; error: string }>
  | Readonly<{ domain: "telemetry"; action: "span_start_failed"; spanName: string; requestId: string; error: string }>;

type LogEvent =
  | ChatEvent
  | ChatWorkspaceUnavailableEvent
  | ChatTranscriptionEvent
  | ChatFilesEvent
  | ChatSandboxEvent
  | ChatSandboxRetryEvent
  | ChatSandboxSqlEvent
  | ChatFileDerivativesEvent
  | ChatFileContextEvent
  | ChatFileIngestEvent
  | ChatFileIngestDeclinedEvent
  | ApiEvent
  | SqlApiEvent
  | AuthEvent
  | AccountDeletionEvent
  | DbEvent
  | TrackerEvent
  | TelemetryEvent;

export const log = (event: LogEvent): void => {
  console.log(JSON.stringify(event));
};

type LoggedFailure<Event extends LogEvent> = Readonly<{
  event: Event;
  error: Error | null;
  writeLog: typeof log;
}>;

function reportError({ issue, error }: Readonly<{ issue: GenericLoggedIssue; error: Error | null }>): void {
  captureLoggedError({ issue, error: error ?? new Error(issue) });
}

type BrowserSessionFailureIssue = Extract<LoggedIssue,
  | "web.auth.session_verification_failed"
  | "web.auth.session_refresh_failed"
  | "web.auth.session_refresh_deletion_check_failed"
>;

export function reportBrowserSessionFailure({ issue, error, status }: Readonly<{
  issue: BrowserSessionFailureIssue;
  error: unknown;
  status?: number;
}>): void {
  captureLoggedError({ issue, error: error instanceof Error ? error : new Error(issue), status });
}

export function reportApiFailure({ error }: Readonly<{ error: Error | null }>): void {
  reportError({ issue: "web.api.unexpected", error });
}

export function logApiFailure({ route, method, message, error }: Readonly<{
  route: string;
  method: string;
  message: string;
  error: Error | null;
}>): void {
  log({ domain: "api", action: "error", route, method, error: message });
  reportApiFailure({ error });
}

export function reportChatFailure({ error }: Readonly<{ error: Error | null }>): void {
  reportError({ issue: "web.chat.failed", error });
}

export function reportChatRunInterrupted({ error }: Readonly<{ error: Error }>): void {
  reportError({ issue: "web.chat.run_interrupted", error });
}

type ChatAgentFailureLog = Readonly<{
  context: Readonly<{ requestId: string; userId: string; workspaceId: string; sessionId: string }>;
  message: string;
  writeLog: typeof log;
}>;

type ChatAgentFailure = ChatAgentFailureLog & Readonly<{ error: Error | null }>;

export function logChatAgentFailure({ context, message, writeLog }: ChatAgentFailureLog): void {
  writeLog({
    domain: "chat",
    action: "error",
    vendor: "openai",
    stage: "agent",
    error: message,
    requestId: context.requestId,
    userId: context.userId,
    workspaceId: context.workspaceId,
    sessionId: context.sessionId,
  });
}

export function logChatToolFailure(failure: ChatAgentFailure): void {
  logChatAgentFailure(failure);
  if (!(failure.error instanceof ChatSandboxFunctionError)) {
    reportError({ issue: "web.chat.tool_failed", error: failure.error });
  }
}

export function reportChatSqlOutcomeUnknown({ error }: Readonly<{ error: Error }>): void {
  captureLoggedWarning({ issue: "web.chat.sql_outcome_unknown", error });
}

export function logChatTranscriptionFailure({ event, error }: Omit<LoggedFailure<ChatTranscriptionEvent>, "writeLog">): void {
  log(event);
  reportError({ issue: "web.chat.transcription_failed", error });
}

type ChatAttachmentWarningIssue = Extract<LoggedIssue,
  | "web.chat.attachment_ingest_failed"
  | "web.chat.attachment_conversion_failed"
  | "web.chat.attachment_replay_failed"
  | "web.chat.sandbox_storage_degraded"
>;

export function logChatAttachmentWarning(failure: ChatAgentFailure & Readonly<{
  issue: ChatAttachmentWarningIssue;
}>): void {
  logChatAgentFailure(failure);
  const { error, issue } = failure;
  if (!(error instanceof WorkspaceAccessError) && !(error instanceof ChatSandboxFunctionError)) {
    captureLoggedWarning({ issue, error });
  }
}

type ChatAttachmentCleanupFailure = Extract<ChatFilesEvent, {
  action: "displaced_object_deleted" | "unnamed_objects_deleted";
}> & Readonly<{ outcome: "failed"; error: string }>;

export function logChatAttachmentCleanupWarning({ event, error, writeLog }: LoggedFailure<ChatAttachmentCleanupFailure>): void {
  writeLog(event);
  captureLoggedWarning({ issue: "web.chat.attachment_cleanup_failed", error });
}

type TaskProtectionFailureEvent = Readonly<{
  domain: "chat";
  action: "task_protection_enable_failed" | "task_protection_disable_failed";
  activeProtectedRunCount: number;
  expiresInMinutes: number | undefined;
  error: string;
}>;

export function logTaskProtectionWarning({ event, error, writeLog }: LoggedFailure<TaskProtectionFailureEvent>): void {
  writeLog(event);
  captureLoggedWarning({ issue: "web.chat.task_protection_failed", error });
}

export function logWorkspaceLoadFailure({ workspaceId, message, error }: Readonly<{
  workspaceId: string;
  message: string;
  error: Error | null;
}>): void {
  log({ domain: "tracker", action: "workspace_load_failed", workspaceId, error: message });
  if (!(error instanceof WorkspaceAccessError)) {
    reportError({ issue: "web.tracker.workspace_load_failed", error });
  }
}

export function logWorkspacePreferencesWarning({ workspaceId, message, error }: Readonly<{
  workspaceId: string;
  message: string;
  error: Error | null;
}>): void {
  log({ domain: "tracker", action: "workspace_preferences_unavailable", workspaceId, error: message });
  if (!(error instanceof WorkspaceAccessError)) {
    captureLoggedWarning({ issue: "web.tracker.workspace_preferences_unavailable", error });
  }
}

export function logAccountDeletionTaskFailure({ leaseId, task, error }: Readonly<{
  leaseId: string;
  task: AccountDeletionEvent["task"];
  error: Error | null;
}>): void {
  log({ domain: "account-deletion", action: "error", task, leaseId, error: error === null ? "UnknownError" : error.name });
  reportError({ issue: "web.account_deletion.cleanup_failed", error });
}

export function logAccountDeletionPollFailure({ error }: Readonly<{ error: Error | null }>): void {
  log({
    domain: "auth",
    action: "error",
    error: `Account deletion queue poll failed: ${error === null ? "UnknownError" : error.name}`,
  });
  reportError({ issue: "web.account_deletion.poll_failed", error });
}

export function logTelemetryExportWarning({ rowCount, error }: Readonly<{ rowCount: number; error: Error }>): void {
  log({ domain: "telemetry", action: "span_export_failed", rowCount, error: error.message });
  captureLoggedWarning({ issue: "web.telemetry.export_failed", error });
}
