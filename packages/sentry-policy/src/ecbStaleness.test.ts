import assert from "node:assert/strict";
import test from "node:test";

import { withScope, type Envelope, type Event, type Transport } from "@sentry/core";
import { ServerRuntimeClient } from "@sentry/core/server";

import {
  captureConfirmedEcbStaleness,
  captureLoggedWarning,
  createSentryBeforeSend,
  createSentryErrorTransport,
  type EcbStalenessMetadata,
  type SentryEventPolicyOptions,
} from "./index.js";

const ISSUE = "backend.fx.partial_failure";
const SECRET = "private-fx-diagnostics";
const POLICY: SentryEventPolicyOptions = {
  service: "fx",
  metadata: { environment: "production", release: "9f1e7a5a163f4bca7f30a6ec7c09d50b4d7cc4da" },
  artifacts: () => [],
};
const STALENESS: EcbStalenessMetadata = {
  expectedDate: "2026-03-02",
  staleCurrencies: [{ currency: "GBP", lastActualRateDate: "2026-02-27" }, { currency: "TRY", lastActualRateDate: null }],
};

function recordingTransport(sent: Envelope[]): Transport {
  return {
    send: async (envelope) => {
      sent.push(envelope);
      return { statusCode: 200 };
    },
    flush: async () => true,
  };
}

function addPrivateFields(event: Event): Event {
  return {
    ...event,
    message: SECRET,
    environment: SECRET,
    release: SECRET,
    fingerprint: [SECRET],
    user: { id: "12345678-abcd-4234-8bcd-123456789abc", email: SECRET },
    request: { url: `https://example.invalid/${SECRET}`, data: SECRET },
    exception: { values: [{ type: "Error", value: SECRET }] },
    tags: { ...event.tags, private: SECRET },
    extra: { ...event.extra, payload: SECRET },
  };
}

test("the FX SDK and transport filter ECB diagnostics and preserve generic warnings and errors", async () => {
  const prepared: Event[] = [];
  const sent: Envelope[] = [];
  const beforeSend = createSentryBeforeSend(POLICY);
  const client = new ServerRuntimeClient({
    dsn: "https://0123456789abcdef0123456789abcdef@example.invalid/123",
    integrations: [],
    stackParser: () => [],
    beforeSend: (event, hint) => {
      const filtered = beforeSend(event, hint);
      if (filtered) prepared.push(structuredClone(filtered));
      return filtered;
    },
    transport: createSentryErrorTransport(() => recordingTransport(sent), POLICY),
  });
  client.addEventProcessor((event) => event.tags?.fx_source === "ecb" ? addPrivateFields(event) : event);
  client.on("beforeSendEvent", (event) => {
    if (event.tags?.fx_source === "ecb") Object.assign(event, addPrivateFields(event));
  });

  await withScope(async (scope) => {
    scope.setClient(client);
    client.init();
    try {
      captureConfirmedEcbStaleness(STALENESS);
      captureLoggedWarning({ issue: ISSUE, error: null });
      scope.captureException(new TypeError(SECRET));
    } finally {
      assert.equal(await client.close(1000), true);
    }
  });

  assert.equal(prepared.length, 3);
  assert.deepEqual(sent.map((envelope) => envelope[1][0][1]), prepared);
  const [confirmed, generic, error] = prepared;
  assert.deepEqual(confirmed, {
    type: undefined,
    event_id: confirmed.event_id,
    timestamp: confirmed.timestamp,
    platform: confirmed.platform,
    level: "warning",
    environment: POLICY.metadata.environment,
    release: POLICY.metadata.release,
    message: ISSUE,
    tags: { service: "fx", app_issue: ISSUE, fx_source: "ecb" },
    fingerprint: [ISSUE],
    extra: { expected_date: STALENESS.expectedDate, stale_currencies: STALENESS.staleCurrencies },
  });
  assert.equal(generic.message, ISSUE);
  assert.deepEqual(generic.tags, { service: "fx", app_issue: ISSUE });
  assert.deepEqual(generic.fingerprint, [ISSUE]);
  assert.equal(generic.extra, undefined);
  assert.equal(generic.environment, POLICY.metadata.environment);
  assert.deepEqual(error.tags, { service: "fx" });
  assert.equal(error.exception?.values?.[0]?.value, "An operation received an incompatible value.");
  assert.ok(!JSON.stringify(sent).includes(SECRET));
});

test("both privacy passes reject invalid ECB metadata and strip extra fields from valid rows", async () => {
  const sent: Envelope[] = [];
  const beforeSend = createSentryBeforeSend(POLICY);
  const transport = createSentryErrorTransport(() => recordingTransport(sent), POLICY)(undefined);
  const raw: Event = {
    event_id: "0123456789abcdef0123456789abcdef",
    level: "warning",
    tags: { app_issue: ISSUE, fx_source: "ecb" },
    extra: {
      expected_date: STALENESS.expectedDate,
      stale_currencies: STALENESS.staleCurrencies.map((stale) => ({ ...stale, payload: SECRET })),
    },
  };
  const send = (event: Event): ReturnType<Transport["send"]> =>
    transport.send([{ sent_at: "2026-03-02T16:20:00.000Z" }, [[{ type: "event" }, event]]]);

  for (const extra of [
    { ...raw.extra, expected_date: "2026-02-29" },
    { ...raw.extra, expected_date: `${STALENESS.expectedDate}\n` },
    { ...raw.extra, stale_currencies: [{ currency: "NOK", lastActualRateDate: null }] },
    { ...raw.extra, stale_currencies: [{ currency: "GBP", lastActualRateDate: STALENESS.expectedDate }] },
    { ...raw.extra, stale_currencies: [{ currency: "GBP" }] },
    { ...raw.extra, stale_currencies: [STALENESS.staleCurrencies[0], STALENESS.staleCurrencies[0]] },
    { ...raw.extra, stale_currencies: [] },
    { ...raw.extra, stale_currencies: Array.from({ length: 6 }, () => STALENESS.staleCurrencies[0]) },
  ]) {
    const invalid = { ...raw, extra };
    assert.equal(beforeSend(invalid), null);
    await send(invalid);
  }
  assert.equal(sent.length, 0);

  const filtered = beforeSend(raw);
  assert.deepEqual(filtered?.extra?.stale_currencies, STALENESS.staleCurrencies);
  await send(raw);
  assert.deepEqual(sent.map((envelope) => envelope[1][0][1]), [filtered]);
});
