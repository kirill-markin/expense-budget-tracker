import { isChatRequestFailureEvent, sanitizeStoredChatRequestEnvelope, type SentryReleaseMetadata } from "@expense-budget-tracker/sentry-policy";
import { makeOfflineTransport, parseRetryAfterHeader, updateRateLimits, type Envelope, type EventItem, type Transport, type TransportMakeRequestResponse } from "@sentry/core";
import { makeFetchTransport } from "@sentry/nextjs";

import { createSentryBrowserChatStore } from "./sentryBrowserChatStore";

const TRANSIENT_INGEST_STATUSES: ReadonlySet<number> = new Set([408, 500, 502, 503, 504]);

export const makeSentryBrowserChatTransport = (metadata: SentryReleaseMetadata): typeof makeFetchTransport => (options): Transport => {
  const fetchTransport = makeFetchTransport(options);
  let rateLimits: ReturnType<typeof updateRateLimits> = {};
  let retryAfterUntil = 0;

  const send = async (envelope: Envelope): Promise<TransportMakeRequestResponse> => {
    const response = await fetchTransport.send(envelope);
    const now = Date.now();
    if (response.statusCode !== 413) rateLimits = updateRateLimits(rateLimits, response, now);
    const retryAfter = response.headers?.["retry-after"];
    // The SDK gives category limits precedence over Retry-After when both headers are present.
    if (response.statusCode === 503 && retryAfter) {
      retryAfterUntil = Math.max(retryAfterUntil, now + parseRetryAfterHeader(retryAfter, now));
    }
    return response;
  };

  const offline = makeOfflineTransport(() => ({
    send: async (envelope) => {
      const sanitized = sanitizeStoredChatRequestEnvelope(envelope, metadata);
      if (!sanitized) return {};

      // Check before the fetch transport can discard errors during a rate limit.
      if (Math.max(rateLimits.error ?? 0, rateLimits.all ?? 0, retryAfterUntil) > Date.now()) {
        throw new Error("Sentry chat error delivery is rate limited.");
      }

      const response = await send(sanitized);
      const status = response.statusCode;
      if (status === undefined || TRANSIENT_INGEST_STATUSES.has(status)) {
        throw new Error(`Sentry chat envelope delivery must retry (ingest status ${status ?? "unavailable"}).`);
      }
      // A rejected envelope, including a 429, must let the SDK advance the queue.
      return status >= 400 ? {} : response;
    },
    flush: fetchTransport.flush,
  }))({ ...options, createStore: () => createSentryBrowserChatStore(metadata), flushAtStartup: true });

  window.addEventListener("online", () => { void offline.flush(); });
  return {
    send: async (envelope) => {
      const event = envelope[1].find((item): item is EventItem => item[0].type === "event")?.[1];
      return event && isChatRequestFailureEvent(event)
        ? offline.send(envelope)
        : send(envelope);
    },
    flush: offline.flush,
  };
};
