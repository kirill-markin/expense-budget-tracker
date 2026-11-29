import type { Envelope, EventItem, Transport } from "@sentry/core";

import { createSentryBeforeSend, type SentryEventPolicyOptions } from "./eventPolicy.js";

// Direct ingest is addressed by the SDK transport, so envelope routing metadata can be stripped.
const SENT_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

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
        const eventItem: EventItem | undefined = envelope[1].find((item): item is EventItem => item[0].type === "event");
        if (!eventItem) return Promise.resolve({});

        const event = beforeSend(eventItem[1]);
        const sentAt = envelope[0].sent_at;
        if (!event?.event_id || typeof sentAt !== "string" || !SENT_AT_PATTERN.test(sentAt)) return Promise.resolve({});

        return transport.send([{ event_id: event.event_id, sent_at: sentAt }, [[{ type: "event" }, event]]]);
      },
      flush: (timeout?: number): ReturnType<Transport["flush"]> => transport.flush(timeout),
    };
  };
}
