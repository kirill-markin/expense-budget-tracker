import { parseSentryConfig, type SentryConfig } from "@expense-budget-tracker/sentry-policy";

export function readBrowserSentryConfig(): SentryConfig | undefined {
  return parseSentryConfig({
    dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
    environment: process.env.SENTRY_BUILD_ENVIRONMENT,
    release: process.env.SENTRY_BUILD_RELEASE,
  });
}
