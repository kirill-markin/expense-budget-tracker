import type {
  ChatSessionRunState,
  ChatSessionSnapshot,
} from "@/server/chat/store";
import { z } from "zod";
import { CHAT_MODEL_ID, CHAT_REQUEST_MODEL_ID } from "@/lib/chatModels";
import { parseTimezone } from "@/lib/timezone";
import { validateChatAttachments } from "@/server/chat/attachments/validation";
import { getChatDocumentFileName } from "@/lib/chatFiles";
import {
  isInlineFileContentPart,
  type UnconvertedContentPart,
} from "@/server/chat/types";
import { extractUserEmail, extractUserId, extractWorkspaceId } from "@/server/userId";

/**
 * One turn as a client sends it. A document is still inline bytes here, which
 * the turn prologue turns into a file of the session: the wire keeps accepting
 * that shape until the browser uploads documents ahead of the turn.
 */
export type ChatRequestBody = Readonly<{
  sessionId: string;
  turnId: string | null;
  content: ReadonlyArray<UnconvertedContentPart>;
  model: string;
  timezone: string;
}>;

export type FreshChatRequestBody = Readonly<{
  content: ReadonlyArray<UnconvertedContentPart>;
  model: string;
  timezone: string;
}>;

export type ChatRequestContext = Readonly<{
  userId: string;
  workspaceId: string;
  email: string;
}>;

export type ChatRequestDiagnostics = Readonly<{
  requestId: string;
  model: string;
  sessionId?: string;
  messageCount: number;
  hasAttachments: boolean;
  attachmentFileNames: ReadonlyArray<string>;
  userId?: string;
  workspaceId?: string;
}>;

/**
 * Snapshot payload returned by `GET /api/chat`.
 *
 * The browser chat can receive tool progress through two supported paths:
 * live SSE while a run is connected, and later snapshot polling/recovery when a
 * live stream is absent or interrupted. Session-level invalidation metadata is
 * therefore included here, not only in transient stream events.
 */
export type ChatHistoryResponse = Readonly<{
  sessionId: string;
  runState: ChatSessionRunState;
  activeTurnId: string | null;
  updatedAt: number;
  mainContentInvalidationVersion: number;
  messages: ReadonlyArray<Readonly<{
    messageId: string;
    role: "user" | "assistant";
    content: ReadonlyArray<UnconvertedContentPart>;
    timestamp: number;
    isError: boolean;
    isStopped: boolean;
    completedAt?: number;
  }>>;
}>;

/**
 * Raised when a chat request carries a timezone the runtime cannot format dates
 * in, such as the `Etc/Unknown` reported by browsers that cannot name their own
 * zone.
 *
 * The rejected value is kept as a field so the route can log it as a structured
 * CloudWatch property; the request itself only ever returns a bare 400, which
 * would otherwise leave this class of failure with no server-side signal.
 */
export class InvalidChatTimezoneError extends Error {
  public readonly timezone: string;

  public constructor(timezone: string) {
    super(`timezone must be UTC or a supported IANA timezone, received: ${timezone}`);
    this.name = "InvalidChatTimezoneError";
    this.timezone = timezone;
  }
}

const LEGACY_CHAT_REQUEST_FIELDS = [
  "chatSessionId",
  "codeInterpreterContainerId",
] as const;

const CHAT_TURN_ID_SCHEMA = z.uuid().transform(
  (turnId): string => turnId.toLowerCase(),
);

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isPdfPageContent = (value: unknown): boolean =>
  isRecord(value)
  && typeof value.pageNumber === "number"
  && Number.isSafeInteger(value.pageNumber)
  && typeof value.text === "string"
  && typeof value.jpegBase64Data === "string";

const isContentPart = (value: unknown): value is UnconvertedContentPart => {
  if (!isRecord(value) || typeof value.type !== "string") {
    return false;
  }

  switch (value.type) {
    case "text":
      return typeof value.text === "string";
    case "image":
      return typeof value.mediaType === "string" && typeof value.base64Data === "string";
    case "file":
      return typeof value.mediaType === "string"
        && typeof value.base64Data === "string"
        && typeof value.fileName === "string";
    case "pdf":
      return typeof value.fileName === "string"
        && typeof value.mediaType === "string"
        && typeof value.sourceSha256 === "string"
        && Array.isArray(value.pages)
        && value.pages.every(isPdfPageContent);
    case "tool_call":
      return typeof value.name === "string"
        && (value.status === "started" || value.status === "completed");
    default:
      return false;
  }
};

const collectChatAttachmentFileNames = (
  content: ReadonlyArray<UnconvertedContentPart>,
): ReadonlyArray<string> =>
  content
    .filter((part): part is Extract<UnconvertedContentPart, { type: "file" | "pdf" }> =>
      part.type === "file" || part.type === "pdf")
    .map((part) => part.type === "pdf" ? part.fileName : getChatDocumentFileName(part));

const normalizeParsedContentPart = (
  part: UnconvertedContentPart,
): UnconvertedContentPart => {
  if (part.type !== "pdf") {
    return part;
  }

  return {
    type: "pdf",
    fileName: part.fileName,
    mediaType: part.mediaType,
    sourceSha256: part.sourceSha256,
    pages: part.pages.map((page) => ({
      pageNumber: page.pageNumber,
      text: page.text,
      jpegBase64Data: page.jpegBase64Data,
    })),
  };
};

/**
 * The snapshot names every document of a message and carries the bytes of
 * none.
 *
 * A stored payload keeps the bytes it arrived with, so the transcript would
 * otherwise reload a message about a file with no file in it - and the turn
 * prologue's conversion is in memory, so there is no later snapshot that puts
 * one back. The name is what the transcript renders a document as, and the
 * export says it holds no contents.
 */
const withoutDocumentBytes = (
  content: ReadonlyArray<UnconvertedContentPart>,
): ReadonlyArray<UnconvertedContentPart> =>
  content.map((part) =>
    isInlineFileContentPart(part) ? { ...part, base64Data: "" } : part);

const toChatHistoryMessage = (
  message: ChatSessionSnapshot["messages"][number],
  index: number,
  messages: ChatSessionSnapshot["messages"],
): ChatHistoryResponse["messages"][number] => {
  const next = messages[index + 1];
  // A completed assistant item was last updated by its completion, so
  // `updatedAt` is the time the reply finished. A completed item directly
  // followed by an assistant error is the partial content of a failed run
  // (its `updatedAt` can be the much later recovery time), so it has no
  // finish time; `applyAssistantError` in `lib/chatHistory.ts` keeps the
  // client to the same rule.
  const hasFinished = message.role === "assistant"
    && message.state === "completed"
    && !(next !== undefined && next.role === "assistant" && next.isError);

  return {
    messageId: message.itemId,
    role: message.role,
    content: withoutDocumentBytes(message.content),
    timestamp: message.timestamp,
    isError: message.isError,
    isStopped: message.isStopped,
    ...(hasFinished ? { completedAt: message.updatedAt } : {}),
  };
};

const getActiveTurnId = (
  snapshot: ChatSessionSnapshot,
): string | null => {
  if (snapshot.runState !== "running") {
    return null;
  }
  if (snapshot.activeRunId === null) {
    throw new Error(
      `Running chat snapshot has no active run id: sessionId=${snapshot.sessionId}`,
    );
  }

  return snapshot.activeRunId;
};

export const extractChatRequestContext = (request: Request): ChatRequestContext => ({
  userId: extractUserId(request),
  workspaceId: extractWorkspaceId(request),
  email: extractUserEmail(request),
});

export const isSupportedChatRequestModel = (model: string): boolean =>
  model === CHAT_REQUEST_MODEL_ID || model === CHAT_MODEL_ID;

const parseChatMessageRequestBody = (body: unknown): FreshChatRequestBody => {
  if (!isRecord(body)) {
    throw new Error("Invalid chat request body");
  }

  for (const fieldName of LEGACY_CHAT_REQUEST_FIELDS) {
    if (fieldName in body) {
      throw new Error(`Unsupported legacy chat field: ${fieldName}`);
    }
  }

  const candidate = body as Partial<FreshChatRequestBody>;
  if (!Array.isArray(candidate.content) || candidate.content.length === 0) {
    throw new Error("content array is empty");
  }
  if (!candidate.content.every(isContentPart)) {
    throw new Error("content array contains invalid parts");
  }
  if (typeof candidate.model !== "string" || candidate.model.length === 0) {
    throw new Error("model must be a non-empty string");
  }
  if (typeof candidate.timezone !== "string" || candidate.timezone.length === 0) {
    throw new Error("timezone must be a non-empty string");
  }
  const timezone = parseTimezone(candidate.timezone);
  if (timezone === null) {
    throw new InvalidChatTimezoneError(candidate.timezone);
  }

  const content = candidate.content.map(normalizeParsedContentPart);
  validateChatAttachments(content);

  return {
    content,
    model: candidate.model,
    timezone,
  };
};

export const parseChatRequestBody = (body: unknown): ChatRequestBody => {
  const parsedBody = parseChatMessageRequestBody(body);
  if (!isRecord(body) || typeof body.sessionId !== "string" || body.sessionId.trim().length === 0) {
    throw new Error("sessionId must be a non-empty string");
  }

  let turnId: string | null = null;
  if (body.turnId !== undefined) {
    const parsedTurnId = CHAT_TURN_ID_SCHEMA.safeParse(body.turnId);
    if (!parsedTurnId.success) {
      throw new Error("turnId must be a UUID");
    }
    turnId = parsedTurnId.data;
  }

  return {
    sessionId: body.sessionId,
    turnId,
    ...parsedBody,
  };
};

export const parseFreshChatRequestBody = (body: unknown): FreshChatRequestBody => {
  if (isRecord(body) && "sessionId" in body) {
    throw new Error("sessionId is not supported for fresh chat requests");
  }

  return parseChatMessageRequestBody(body);
};

export const buildChatRequestDiagnostics = (
  requestId: string,
  model: string,
  content: ReadonlyArray<UnconvertedContentPart>,
  userId?: string,
  workspaceId?: string,
  sessionId?: string,
): ChatRequestDiagnostics => ({
  requestId,
  model,
  sessionId,
  messageCount: 1,
  hasAttachments: content.some((part) => part.type !== "text"),
  attachmentFileNames: collectChatAttachmentFileNames(content),
  userId,
  workspaceId,
});

export const toChatHistoryResponse = (
  snapshot: ChatSessionSnapshot,
): ChatHistoryResponse => ({
  sessionId: snapshot.sessionId,
  runState: snapshot.runState,
  activeTurnId: getActiveTurnId(snapshot),
  updatedAt: snapshot.updatedAt,
  mainContentInvalidationVersion: snapshot.mainContentInvalidationVersion,
  messages: snapshot.messages.map(toChatHistoryMessage),
});
