import type { ErrorEvent, Event } from "@sentry/core";

import { sentryErrorType } from "../errorDiagnostics.js";
import { LOGGED_ISSUE_TAG } from "./index.js";
import { CHAT_REQUEST_FAILED_ISSUE } from "./web-browser.js";

export const CHAT_REQUEST_FAILED_TITLE = "Chat request failed.";

const OPERATIONS = [
  "send", "stream", "history", "stop", "catalog", "new-session", "rename-session", "delete-session",
  "attachment", "transcription", "account-suggestions",
] as const;
const STAGES = ["request", "response", "decode", "bootstrap", "retry", "poll", "reconcile"] as const;
const KINDS = ["network", "http", "invalid-response", "interrupted", "remote-error", "timeout", "unexpected"] as const;
const OPERATION_VALUES: ReadonlySet<string> = new Set(OPERATIONS);
const STAGE_VALUES: ReadonlySet<string> = new Set(STAGES);
const KIND_VALUES: ReadonlySet<string> = new Set(KINDS);
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export type ChatRequestFailureMetadata = Readonly<{
  operation: typeof OPERATIONS[number];
  stage: typeof STAGES[number];
  kind: typeof KINDS[number];
  status?: number;
  requestId?: string;
}>;

export function isChatRequestFailureEvent(event: Event): boolean {
  return event.type === undefined && event.level === "error" && event.tags?.[LOGGED_ISSUE_TAG] === CHAT_REQUEST_FAILED_ISSUE;
}

export const isChatRequestId = (value: unknown): value is string =>
  typeof value === "string" && REQUEST_ID.test(value);

export function sanitizeChatRequestFailure(event: Event): Pick<ErrorEvent, "tags" | "extra" | "fingerprint" | "exception"> | null {
  const { chat_operation: operation, chat_stage: stage, chat_kind: kind, http_status: status } = event.tags ?? {};
  if (
    typeof operation !== "string" || !OPERATION_VALUES.has(operation)
    || typeof stage !== "string" || !STAGE_VALUES.has(stage)
    || typeof kind !== "string" || !KIND_VALUES.has(kind)
  ) return null;

  const requestId = event.extra?.request_id;
  return {
    tags: {
      service: "web",
      [LOGGED_ISSUE_TAG]: CHAT_REQUEST_FAILED_ISSUE,
      chat_operation: operation,
      chat_stage: stage,
      chat_kind: kind,
      ...(typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 && { http_status: status }),
    },
    ...(isChatRequestId(requestId) && { extra: { request_id: requestId } }),
    fingerprint: [CHAT_REQUEST_FAILED_ISSUE, operation, kind],
    exception: { values: [{
      type: sentryErrorType(event.exception?.values?.[0]?.type),
      value: CHAT_REQUEST_FAILED_TITLE,
      mechanism: { type: "generic", handled: true },
    }] },
  };
}
