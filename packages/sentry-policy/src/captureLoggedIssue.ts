import { getClient, isEnabled, withScope, type EventHint, type SeverityLevel } from "@sentry/core";

import { LOGGED_ISSUE_ORIGINAL_EXCEPTION } from "./errorDiagnostics.js";
import { isLoggedIssue, LOGGED_ISSUE_TAG, type LoggedIssue } from "./loggedIssues/index.js";

type LoggedError = Readonly<{ issue: LoggedIssue; error: Error }>;
type LoggedWarning = Readonly<{ issue: LoggedIssue; error: Error | null }>;
type LoggedSeverity = Extract<SeverityLevel, "error" | "warning">;

function captureLoggedIssue({ issue, error }: LoggedWarning, level: LoggedSeverity): void {
  if (!isLoggedIssue(issue)) return;

  try {
    const client = getClient();
    if (!client || !isEnabled()) return;

    withScope((scope) => {
      scope.setLevel(level);
      scope.setTag(LOGGED_ISSUE_TAG, issue);
      // The browser SDK deduplicates before the privacy policy rebuilds the fingerprint.
      scope.setFingerprint([issue, level]);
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
