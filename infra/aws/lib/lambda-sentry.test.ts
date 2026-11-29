import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { Context } from "aws-lambda";
import * as Sentry from "@sentry/aws-serverless";

import { createLambdaSentryWrapper } from "../lambda/sentry";

function sentryDebugIdFile(t: TestContext): URL {
  const directory: string = mkdtempSync(join(__dirname, ".sentry-test-"));
  t.after(async () => {
    t.mock.timers.reset();
    try {
      await Sentry.close(20);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  const file: string = join(directory, "sentry-debug-id");
  writeFileSync(file, "12345678-abcd-1234-abcd-123456789abc\n");

  const settings = {
    SENTRY_DSN: "https://0123456789abcdef0123456789abcdef@example.invalid/123",
    SENTRY_ENVIRONMENT: "test",
    SENTRY_BUILD_RELEASE: "image-check-release",
    SENTRY_RELEASE: "runtime-release-must-not-win",
  };
  for (const [key, value] of Object.entries(settings)) {
    const previous: string | undefined = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  return pathToFileURL(file);
}

function lambdaContext(getRemainingTimeInMillis: () => number): Context {
  return { callbackWaitsForEmptyEventLoop: true, getRemainingTimeInMillis } as Context;
}

test("checks the response reserve before and after exception conversion", async (t) => {
  let remainingMs: number = 2_000;
  let remainingAfterFailure: number = 50;
  const fault = new Error("synthetic invocation fault");
  const response = { statusCode: 200 };
  const handler = createLambdaSentryWrapper("api", sentryDebugIdFile(t))(async (shouldThrow: boolean, context: Context) => {
    assert.equal(context.callbackWaitsForEmptyEventLoop, false);
    remainingMs = shouldThrow ? remainingAfterFailure : 101;
    if (shouldThrow) throw fault;
    return response;
  });
  const client = Sentry.getClient();
  const transport = client?.getTransport();
  assert.ok(client && transport);
  const send = t.mock.method(transport, "send", async () => ({}));
  const convertException = client.eventFromException.bind(client);
  const eventFromException = t.mock.method(client, "eventFromException", (error: unknown) => {
    remainingMs = 50;
    return convertException(error);
  });
  const flush = t.mock.method(client, "flush", async () => true);

  await assert.rejects(handler(true, lambdaContext(() => remainingMs)), (error: unknown) => error === fault);
  remainingMs = 2_000;
  assert.equal(await handler(false, lambdaContext(() => remainingMs)), response);
  assert.equal(eventFromException.mock.callCount(), 0);

  remainingAfterFailure = 150;
  await assert.rejects(handler(true, lambdaContext(() => remainingMs)), (error: unknown) => error === fault);
  assert.equal(eventFromException.mock.callCount(), 1);
  assert.equal(flush.mock.callCount(), 0);
  assert.equal(send.mock.callCount(), 0);
});

for (const [remainingMs, totalMs, phaseMs] of [[141, 41, 20], [2_000, 500, 250]] as const) {
  test(`caps Sentry flush with ${remainingMs} ms left in the invocation`, { timeout: 1_000 }, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const response = { statusCode: 200 };
    const handler = createLambdaSentryWrapper("api", sentryDebugIdFile(t))(async (_event: undefined, _context: Context) => response);
    const client = Sentry.getClient();
    assert.ok(client);
    let sdkTimeoutMs: number | undefined;
    const flushStarted = new Promise<void>((resolve) => {
      t.mock.method(client, "flush", (timeout?: number) => {
        sdkTimeoutMs = timeout;
        resolve();
        return new Promise<boolean>(() => {});
      }, { times: 1 });
    });

    const result = handler(undefined, lambdaContext(() => remainingMs));
    await flushStarted;
    assert.equal(sdkTimeoutMs, phaseMs);
    t.mock.timers.tick(totalMs);
    assert.equal(await result, response);
  });
}

test("reports uncaught failures once per invocation without annotating the error", async (t) => {
  const fault = new Error("synthetic invocation fault");
  const propertyKeys = Reflect.ownKeys(fault);
  const handler = createLambdaSentryWrapper("api", sentryDebugIdFile(t))(async (_event: undefined, _context: Context) => { throw fault; });
  const transport = Sentry.getClient()?.getTransport();
  assert.ok(transport);
  const send = t.mock.method(transport, "send", async (_envelope: Parameters<typeof transport.send>[0]) => ({}));

  for (let invocation = 0; invocation < 2; invocation += 1) {
    await assert.rejects(handler(undefined, lambdaContext(() => 2_000)), (error: unknown) => error === fault);
    assert.equal(send.mock.callCount(), invocation + 1);
    const item = send.mock.calls[invocation]?.arguments[0]?.[1][0];
    assert.ok(item);
    assert.equal(item[0].type, "event");
    const event = item[1] as Awaited<ReturnType<Sentry.NodeClient["eventFromException"]>>;
    assert.equal(event.exception?.values?.[0]?.mechanism?.handled, false);
    assert.equal(event.release, "image-check-release");
    assert.deepEqual(Reflect.ownKeys(fault), propertyKeys);
  }
});
