import type { Instrumentation } from "next";

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.SENTRY_DSN?.trim()) {
    const { registerNextServerSentry } = await import("../../web/src/server/sentry");
    registerNextServerSentry("admin");
  }
}

export const onRequestError: Instrumentation.onRequestError = async (...args) => {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.SENTRY_DSN?.trim()) {
    const { captureNextRequestError } = await import("../../web/src/server/sentry");
    captureNextRequestError(...args);
  }
};
