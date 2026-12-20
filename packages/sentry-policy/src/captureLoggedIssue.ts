import { captureEvent, getClient, isEnabled, withScope, type EventHint, type SeverityLevel } from "@sentry/core";

import { LOGGED_ISSUE_ORIGINAL_EXCEPTION, sentryErrorType } from "./errorDiagnostics.js";
import { CHAT_REQUEST_FAILED_TITLE, type ChatRequestFailureMetadata } from "./loggedIssues/chatRequest.js";
import { createEcbStalenessWarning, type EcbStalenessMetadata } from "./loggedIssues/ecbStaleness.js";
import { isLoggedIssue, LOGGED_ISSUE_TAG, type LoggedIssue } from "./loggedIssues/index.js";
import type { CHAT_REQUEST_FAILED_ISSUE } from "./loggedIssues/web-browser.js";

export type GenericLoggedIssue = Exclude<LoggedIssue, typeof CHAT_REQUEST_FAILED_ISSUE>;

type LoggedError =
  | Readonly<{ issue: GenericLoggedIssue; error: Error; status?: number }>
  | Readonly<{ issue: typeof CHAT_REQUEST_FAILED_ISSUE; error: Error; chatRequest: ChatRequestFailureMetadata }>;
type LoggedWarning = Readonly<{ issue: GenericLoggedIssue; error: Error | null }>;
type LoggedSeverity = Extract<SeverityLevel, "error" | "warning">;

function chatExceptionType(error: Error): string {
  try {
    return sentryErrorType(error.name);
  } catch {
    return "Error";
  }
}

function captureLoggedIssue(report: LoggedError | LoggedWarning, level: LoggedSeverity): void {
  const { issue, error } = report;
  if (!isLoggedIssue(issue)) return;

  try {
    const client = getClient();
    if (!client || !isEnabled()) return;

    withScope((scope) => {
      scope.setLevel(level);
      scope.setTag(LOGGED_ISSUE_TAG, issue);
      // The browser SDK deduplicates before the privacy policy rebuilds the fingerprint.
      scope.setFingerprint([issue, level]);
      if ("chatRequest" in report) {
        const { operation, stage, kind, status, requestId } = report.chatRequest;
        scope.captureEvent({
          level,
          tags: { chat_operation: operation, chat_stage: stage, chat_kind: kind, http_status: status },
          extra: { request_id: requestId },
          exception: { values: [{ type: chatExceptionType(report.error), value: CHAT_REQUEST_FAILED_TITLE }] },
        });
        return;
      }

      scope.setTag("http_status", "status" in report ? report.status : undefined);

      if (error === null) {
        scope.captureEvent({ level, message: issue });
        return;
      }

      // Convert before enqueueing so a throwing stack accessor cannot stall the SDK flush.
      void client.eventFromException(error).then((event) => {
        // The SDK can read linked causes and Next's digest without marking the caller's Error.
        const originalException: object = Object.create(error, {
          [LOGGED_ISSUE_ORIGINAL_EXCEPTION]: { value: error },
        });
        const hint: EventHint = { originalException };
        scope.captureEvent(event, hint);
      }).then(undefined, () => {
        // A reporting failure must preserve the application's outcome.
      });
    });
  } catch {
    // A reporting failure must preserve the application's outcome.
  }
}

export function captureLoggedError(report: LoggedError): void {
  captureLoggedIssue(report, "error");
}

export function captureLoggedWarning(report: LoggedWarning): void {
  captureLoggedIssue(report, "warning");
}

export function captureConfirmedEcbStaleness(report: EcbStalenessMetadata): void {
  try {
    if (!isEnabled()) return;
    const event = createEcbStalenessWarning(report.expectedDate, report.staleCurrencies);
    if (event) captureEvent(event);
  } catch {
    // A reporting failure must preserve the application's outcome.
  }
}
