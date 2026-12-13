import type {
  ChatStreamEvent,
  ReasoningSummaryContentPart,
  StreamPosition,
  ToolCallContentPart,
} from "@/server/chat/types";
import { toError } from "../chatRequestFailure";

type ApplyMainContentInvalidationVersion = (
  nextVersion: number,
  source: "live",
) => void;

export type ChatStreamTransportHandlers = Readonly<{
  appendAssistantChunk: (text: string, streamPosition: StreamPosition) => void;
  upsertReasoningSummary: (reasoningSummary: ReasoningSummaryContentPart) => void;
  upsertToolCall: (toolCall: ToolCallContentPart) => void;
  markAssistantError: (errorText: string) => void;
  applyMainContentInvalidationVersion: ApplyMainContentInvalidationVersion;
}>;

export type ChatStreamTransportResult = Readonly<{
  receivedContent: boolean;
  reachedTerminalState: boolean;
}>;

export type DrainChatStreamChunkParams = Readonly<{
  buffer: string;
  chunk: string;
}>;

export type DrainChatStreamChunkResult = Readonly<{
  buffer: string;
  events: ReadonlyArray<ChatStreamEvent>;
  decodeError: Error | null;
}>;

const buildToolContentStreamPosition = (
  event: Extract<ChatStreamEvent, { type: "delta" | "reasoning_summary" | "tool_call" }>,
): StreamPosition => ({
  itemId: event.itemId,
  responseIndex: event.responseIndex,
  outputIndex: event.outputIndex,
  contentIndex: event.type === "delta" ? event.contentIndex : null,
  sequenceNumber: event.sequenceNumber,
});

const isStreamIndex = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isOptionalString = (value: unknown): boolean =>
  value === undefined || typeof value === "string";

const isChatStreamEvent = (value: unknown): value is ChatStreamEvent => {
  if (typeof value !== "object" || value === null || !("type" in value)) {
    return false;
  }
  const event = value as Readonly<Record<string, unknown>>;
  switch (event.type) {
    case "session":
      return typeof event.sessionId === "string" && event.sessionId.length > 0;
    case "error":
      return typeof event.message === "string";
    case "done":
      return true;
    case "delta":
    case "tool_call":
    case "reasoning_summary":
      if (
        typeof event.itemId !== "string"
        || !isStreamIndex(event.outputIndex)
        || (event.responseIndex !== undefined && !isStreamIndex(event.responseIndex))
        || (event.sequenceNumber !== null && !isStreamIndex(event.sequenceNumber))
      ) {
        return false;
      }
      if (event.type === "delta") {
        return typeof event.text === "string" && isStreamIndex(event.contentIndex);
      }
      if (event.type === "reasoning_summary") {
        return typeof event.summary === "string";
      }
      return typeof event.id === "string"
        && typeof event.name === "string"
        && (event.status === "started" || event.status === "completed")
        && isOptionalString(event.providerStatus)
        && isOptionalString(event.input)
        && isOptionalString(event.output)
        && (event.mainContentInvalidationVersion === undefined || isStreamIndex(event.mainContentInvalidationVersion));
    default:
      return false;
  }
};

const parseChatStreamEventLine = (
  line: string,
): ChatStreamEvent | null => {
  if (!line.startsWith("data:")) {
    return null;
  }

  const event: unknown = JSON.parse(line.slice(5));
  if (!isChatStreamEvent(event)) {
    throw new SyntaxError("Chat stream returned an invalid event");
  }
  return event;
};

export const drainChatStreamChunk = (
  params: DrainChatStreamChunkParams,
): DrainChatStreamChunkResult => {
  const lines = `${params.buffer}${params.chunk}`.split("\n");
  const nextBuffer = lines.pop() ?? "";
  const events: Array<ChatStreamEvent> = [];

  for (const line of lines) {
    try {
      const event = parseChatStreamEventLine(line.trim());
      if (event === null) {
        continue;
      }
      events.push(event);
      if (event.type === "done" || event.type === "error") {
        break;
      }
    } catch (error) {
      return { buffer: nextBuffer, events, decodeError: toError(error) };
    }
  }

  return { buffer: nextBuffer, events, decodeError: null };
};

export const applyChatStreamEvent = (
  event: ChatStreamEvent,
  handlers: ChatStreamTransportHandlers,
): ChatStreamTransportResult => {
  if (event.type === "session") {
    return {
      receivedContent: false,
      reachedTerminalState: false,
    };
  }

  if (event.type === "delta") {
    handlers.appendAssistantChunk(event.text, buildToolContentStreamPosition(event));
    return {
      receivedContent: true,
      reachedTerminalState: false,
    };
  }

  if (event.type === "reasoning_summary") {
    handlers.upsertReasoningSummary({
      type: "reasoning_summary",
      summary: event.summary,
      streamPosition: buildToolContentStreamPosition(event),
    });
    return {
      receivedContent: true,
      reachedTerminalState: false,
    };
  }

  if (event.type === "tool_call") {
    handlers.upsertToolCall({
      type: "tool_call",
      id: event.id,
      name: event.name,
      status: event.status,
      providerStatus: event.providerStatus ?? null,
      input: event.input ?? null,
      output: event.output ?? null,
      streamPosition: buildToolContentStreamPosition(event),
    });

    // Transcript completion alone is not the refresh contract. The route
    // refreshes only when the completed tool event also carries the persisted
    // session invalidation version assigned by the runtime.
    if (event.status === "completed" && typeof event.mainContentInvalidationVersion === "number") {
      handlers.applyMainContentInvalidationVersion(
        event.mainContentInvalidationVersion,
        "live",
      );
    }

    return {
      receivedContent: true,
      reachedTerminalState: false,
    };
  }

  if (event.type === "error") {
    handlers.markAssistantError(event.message);
    return {
      receivedContent: false,
      reachedTerminalState: true,
    };
  }

  return {
    receivedContent: false,
    reachedTerminalState: true,
  };
};
