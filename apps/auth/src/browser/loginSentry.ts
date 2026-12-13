import { defaultStackParser, getClient, init, linkedErrorsIntegration, makeFetchTransport } from "@sentry/browser";
import {
  annotateSentryExceptionCodes,
  captureLoggedError,
  createSentryErrorTransport,
  type GenericLoggedIssue,
  type SentryConfig,
  type SentryEventPolicyOptions,
} from "@expense-budget-tracker/sentry-policy";

const loginIssues = {
  "send-code": "web.login.send_code_failed",
  "verify-code": "web.login.verify_code_failed",
} as const satisfies Record<string, GenericLoggedIssue>;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function captureLoginFailure(
  config: SentryConfig,
  operation: keyof typeof loginIssues,
  error: Error,
  status: number | undefined,
): void {
  if (!getClient()) {
    const { href, origin, pathname } = location;
    const loginSource: string = origin + "/login";
    const pageUrl: string = href.split("#", 1)[0];
    const fragment: string = href.slice(pageUrl.length);
    // Browser stacks may omit the document fragment.
    const optionalFragment: string = fragment ? "(?:" + escapeRegex(fragment) + ")?" : "";
    const inlineLoginFrame: RegExp = new RegExp(
      "^([ \\t]*at (?:[^\\n]*? \\(|async )?|[^@\\r\\n:/]*@)"
        + escapeRegex(pageUrl) + optionalFragment
        + "(?=:\\d+(?::\\d+)?\\)?[ \\t]*$)",
      "gmu",
    );
    const policy: SentryEventPolicyOptions = {
      service: "web",
      metadata: config,
      artifacts: () => [{
        codeFile: "app:///login.js",
        aliases: [loginSource],
        aliasesOnly: true,
      }],
    };
    init({
      ...config,
      // Shorten exact inline source URLs before the SDK can truncate the frame's position.
      stackParser: (stack, skipFirstLines, framesToPop) => defaultStackParser(
        pathname === "/login" ? stack.replace(inlineLoginFrame, (_match, prefix: string) => prefix + loginSource) : stack,
        skipFirstLines,
        framesToPop,
      ),
      defaultIntegrations: false,
      integrations: [linkedErrorsIntegration({ limit: 2 })],
      sendClientReports: false,
      dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
      enhanceFetchErrorMessages: false,
      beforeSend: (event, hint) => annotateSentryExceptionCodes(event, hint.originalException),
      transport: createSentryErrorTransport(makeFetchTransport, policy),
      transportOptions: { fetchOptions: { credentials: "omit", referrerPolicy: "no-referrer" } },
    });
  }

  captureLoggedError({ issue: loginIssues[operation], error, status });
}
