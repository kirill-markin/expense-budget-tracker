import type { Envelope, ErrorEvent, EventEnvelope, EventItem, Transport } from "@sentry/core";

import type { SentryReleaseMetadata } from "./config.js";
import { createSentryBeforeSend, sanitizeStoredChatRequestEvent, type SentryEventPolicyOptions } from "./eventPolicy.js";

// Direct ingest is addressed by the SDK transport, so envelope routing metadata can be stripped.
const SENT_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

function isErrorEventItem(item: Envelope[1][number] | undefined): item is EventItem {
  return item?.[0]?.type === "event";
}

function rebuildErrorEnvelope(event: ErrorEvent | null, sentAt: Envelope[0]["sent_at"]): EventEnvelope | null {
  if (!event?.event_id || typeof sentAt !== "string" || !SENT_AT_PATTERN.test(sentAt)) return null;
  return [{ event_id: event.event_id, sent_at: sentAt }, [[{ type: "event" }, event]]];
}

export function sanitizeStoredChatRequestEnvelope(envelope: Envelope, metadata: SentryReleaseMetadata): EventEnvelope | null {
  const [headers, items] = envelope;
  const item = items[0];
  if (items.length !== 1 || !isErrorEventItem(item)) return null;
  return rebuildErrorEnvelope(sanitizeStoredChatRequestEvent(item[1], metadata), headers?.sent_at);
}

export function createSentryErrorTransport<Options>(
  factory: (options: Options) => Transport,
  policy: SentryEventPolicyOptions,
): (options: Options) => Transport {
  const beforeSend = createSentryBeforeSend(policy);

  return (options: Options): Transport => {
    const transport: Transport = factory(options);
    return {
      // SDK-internal errors can skip beforeSend. Other envelope items have their own send paths.
      send: (envelope: Envelope): ReturnType<Transport["send"]> => {
        const eventItem: EventItem | undefined = envelope[1].find(isErrorEventItem);
        if (!eventItem) return Promise.resolve({});

        const sanitized = rebuildErrorEnvelope(beforeSend(eventItem[1]), envelope[0].sent_at);
        return sanitized ? transport.send(sanitized) : Promise.resolve({});
      },
      flush: (timeout?: number): ReturnType<Transport["flush"]> => transport.flush(timeout),
    };
  };
}
