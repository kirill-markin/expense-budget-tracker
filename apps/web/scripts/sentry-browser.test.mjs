import assert from "node:assert/strict";
import test from "node:test";
import { runInThisContext } from "node:vm";
import * as Sentry from "@sentry/nextjs";

import { captureNextBrowserError, initNextBrowserSentry } from "../src/lib/sentryBrowser.ts";

const ORIGIN = "http://127.0.0.1:3000";
const CHUNK = `${ORIGIN}/_next/static/chunks/entry.js`;
const CANONICAL_CHUNK = "app:///_next/static/chunks/entry.js";
const LAZY_CHUNK = `${ORIGIN}/_next/static/chunks/lazy.js`;
const FOREIGN_CHUNK = "http://localhost:3000/_next/static/chunks/entry.js";
const UNLOADED_CHUNK = `${ORIGIN}/_next/static/chunks/unloaded.js`;
const ENTRY_ID = "11111111-1111-1111-1111-111111111111";
const LAZY_ID = "22222222-2222-2222-2222-222222222222";
const OTHER_ID = "33333333-3333-3333-3333-333333333333";
const PRIVATE = "synthetic-private-value";

function registerChunk(filename, id, lineOffset) {
  runInThisContext(
    `(globalThis._debugIds ??= {})[new Error().stack] = "${id}"\n//# sourceURL=${filename}`,
    { lineOffset },
  );
}

function browserError(filename) {
  return runInThisContext(`new TypeError("${PRIVATE}")\n//# sourceURL=${filename}`);
}

test("Next browser transport trusts only registered same-origin URLs", async () => {
  assert.match(import.meta.resolve("@sentry/nextjs"), /index\.client\.js$/u);
  const sent = [];
  initNextBrowserSentry({
    dsn: "https://00000000000000000000000000000000@127.0.0.1:1/1",
    environment: "local",
    release: "synthetic-build",
  }, ORIGIN, () => ({
    send: async (envelope) => {
      sent.push(envelope);
      return { statusCode: 200 };
    },
    flush: async () => true,
  }));

  const client = Sentry.getClient();
  assert.ok(client);
  try {
    assert.equal(client.getIntegrationByName("NextjsClientStackFrameNormalization"), undefined);
    registerChunk(CHUNK, ENTRY_ID, 0);
    registerChunk(FOREIGN_CHUNK, OTHER_ID, 0);

    captureNextBrowserError(browserError(CHUNK));
    assert.equal(await Sentry.flush(1000), true);

    registerChunk(CHUNK, OTHER_ID, 2);
    registerChunk(LAZY_CHUNK, LAZY_ID, 0);
    captureNextBrowserError(browserError(LAZY_CHUNK));
    captureNextBrowserError(browserError(CHUNK));
    captureNextBrowserError(browserError(FOREIGN_CHUNK));
    captureNextBrowserError(browserError(UNLOADED_CHUNK));

    const canonicalError = browserError(CANONICAL_CHUNK);
    assert.ok(Sentry.defaultStackParser(canonicalError.stack).some((frame) => frame.filename === CANONICAL_CHUNK));
    captureNextBrowserError(canonicalError);
    client.captureEvent({
      exception: { values: [{ type: "Error", value: PRIVATE, stacktrace: { frames: [{ filename: CANONICAL_CHUNK }] } }] },
      debug_meta: { images: [{ type: "sourcemap", code_file: CANONICAL_CHUNK, debug_id: ENTRY_ID }] },
    }, { data: { __sentry__: true } });
    Sentry.captureException(Object.assign(browserError(LAZY_CHUNK), { digest: "synthetic-next-server-error" }));
    assert.equal(await Sentry.flush(1000), true);

    assert.equal(sent.length, 7);
    for (const [index, codeFile, debugId] of [
      [0, CANONICAL_CHUNK, ENTRY_ID],
      [1, "app:///_next/static/chunks/lazy.js", LAZY_ID],
      [2, CANONICAL_CHUNK, ENTRY_ID],
    ]) {
      const event = sent[index][1][0][1];
      assert.deepEqual(event.debug_meta, { images: [{ type: "sourcemap", code_file: codeFile, debug_id: debugId }] });
      assert.equal(event.exception.values[0].stacktrace.frames.at(-1).filename, codeFile);
      assert.equal(event.release, "synthetic-build");
    }
    for (const index of [3, 4, 5, 6]) {
      const event = sent[index][1][0][1];
      assert.equal(event.debug_meta, undefined);
      assert.equal(event.exception.values[0].stacktrace, undefined);
    }
    assert.ok(!JSON.stringify(sent).includes(PRIVATE));
  } finally {
    await client.close(1000);
    delete globalThis._debugIds;
  }
});
