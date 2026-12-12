import type { ChatRequestFailureMetadata } from "@expense-budget-tracker/sentry-policy";
import { reportChatRequestFailure } from "@/lib/sentryBrowser";
import { ChatTransportError } from "./chatRequestFailure";

export type ChatHistoryNotice = Readonly<{
  message: string;
  failure: Readonly<{
    operation: "catalog" | "history";
    error: ChatTransportError;
    stage?: ChatRequestFailureMetadata["stage"];
  }> | null;
}>;

export type ChatReplyFailureTracking = {
  reported: boolean;
};

export type ChatReplyFailuresBySession = Map<string, Map<string | null, ChatReplyFailureTracking>>;

const reportedFailures = new WeakSet<ChatTransportError>();

export const reportVisibleChatFailure = (
  operation: ChatRequestFailureMetadata["operation"],
  error: unknown,
  stage?: ChatRequestFailureMetadata["stage"],
): boolean => {
  if (!(error instanceof ChatTransportError) || !error.details || reportedFailures.has(error)) {
    return false;
  }
  const cause = error.cause instanceof Error ? error.cause : error;
  if (cause.name === "AbortError") {
    return false;
  }
  reportedFailures.add(error);
  reportChatRequestFailure({ ...error.details, operation, stage: stage ?? error.details.stage, cause });
  return true;
};
