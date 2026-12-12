import { defineConfig } from "@playwright/test";

import { CHAT_TEST_SENTRY_DSN } from "./e2e-local/fixtures/chatFailureSentry";

const localBaseUrl = "http://localhost:3210";
// Use a disposable local database initialized by scripts/migrate.sh for workspace tests.
const workspaceDatabaseUrl = process.env.PLAYWRIGHT_WORKSPACE_DATABASE_URL || undefined;

export default defineConfig({
  testDir: "./e2e-local",
  testMatch: "**/*.local-demo.spec.ts",
  grepInvert: workspaceDatabaseUrl === undefined ? /@workspace\b/ : /@no-database\b/,
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: localBaseUrl,
    browserName: "chromium",
    headless: true,
    permissions: ["clipboard-read", "clipboard-write"],
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: `AUTH_MODE=none CORS_ORIGIN=${localBaseUrl} npm run dev -- -H 127.0.0.1 -p 3210`,
    env: {
      NEXT_PUBLIC_SENTRY_DSN: CHAT_TEST_SENTRY_DSN,
      SENTRY_DSN: "",
      SENTRY_AUTH_TOKEN: "",
      DATABASE_URL: workspaceDatabaseUrl ?? "postgresql://unused:unused@127.0.0.1:1/unused",
    },
    url: `${localBaseUrl}/api/live`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
