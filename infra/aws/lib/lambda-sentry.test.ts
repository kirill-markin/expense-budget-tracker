import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage } from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { compileFunction } from "node:vm";
import type { Context } from "aws-lambda";
import * as Sentry from "@sentry/aws-serverless";
import { captureLoggedError } from "@expense-budget-tracker/sentry-policy";

import { createLambdaSentryWrapper } from "../lambda/sentry";

const DEBUG_ID = "12345678-abcd-1234-abcd-123456789abc";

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
  writeFileSync(file, `${DEBUG_ID}\n`);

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

test("checks the response reserve before conversion and after diagnostic annotation", async (t) => {
  let remainingMs: number = 2_000;
  let remainingAfterFailure: number = 50;
  let exhaustDuringConversion: boolean = true;
  const fault = new Proxy(Object.assign(new Error("synthetic invocation fault"), { code: "ETIMEDOUT" }), {
    getOwnPropertyDescriptor(target, property) {
      if (property === "code") remainingMs = 50;
      return Reflect.getOwnPropertyDescriptor(target, property);
    },
  });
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
    if (exhaustDuringConversion) remainingMs = 50;
    return convertException(error);
  });
  const captureEvent = t.mock.method(client, "captureEvent");
  const flush = t.mock.method(client, "flush", async () => true);

  await assert.rejects(handler(true, lambdaContext(() => remainingMs)), (error: unknown) => error === fault);
  remainingMs = 2_000;
  assert.equal(await handler(false, lambdaContext(() => remainingMs)), response);
  assert.equal(eventFromException.mock.callCount(), 0);

  remainingAfterFailure = 150;
  await assert.rejects(handler(true, lambdaContext(() => remainingMs)), (error: unknown) => error === fault);
  assert.equal(eventFromException.mock.callCount(), 1);

  exhaustDuringConversion = false;
  await assert.rejects(handler(true, lambdaContext(() => remainingMs)), (error: unknown) => error === fault);
  assert.equal(eventFromException.mock.callCount(), 2);
  assert.equal(remainingMs, 50);
  assert.equal(captureEvent.mock.callCount(), 0);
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

const gatewayRequestTimeMs = 1_776_165_600_000;
const gatewayEvents = {
  api: { requestContext: { requestTimeEpoch: gatewayRequestTimeMs } },
  mcp: { version: "2.0", requestContext: { timeEpoch: gatewayRequestTimeMs } },
} as const;

for (const service of ["api", "mcp"] as const) {
  test(`caps ${service} reporting at the gateway deadline with Lambda time remaining`, { timeout: 1_000 }, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: gatewayRequestTimeMs + 28_700 });
    const response = { statusCode: 500 };
    let hasCaptureBudget: boolean | undefined;
    const handler = createLambdaSentryWrapper(service, sentryDebugIdFile(t))(
      async (_event: typeof gatewayEvents[typeof service], _context: Context, reporting?: Readonly<{ canCaptureLoggedIssue: () => boolean }>) => {
        hasCaptureBudget = reporting?.canCaptureLoggedIssue();
        return response;
      },
    );
    const client = Sentry.getClient();
    assert.ok(client);
    let sdkTimeoutMs: number | undefined;
    let onFlushStarted: (() => void) | undefined;
    const flushStarted = new Promise<void>((resolve) => { onFlushStarted = resolve; });
    const flush = t.mock.method(client, "flush", (timeout?: number) => {
      sdkTimeoutMs = timeout;
      onFlushStarted?.();
      return new Promise<boolean>(() => {});
    }, { times: 1 });

    const context = lambdaContext(() => 6_000);
    const result = handler(gatewayEvents[service], context);
    await flushStarted;
    assert.equal(hasCaptureBudget, true);
    assert.equal(sdkTimeoutMs, 100);
    t.mock.timers.tick(200);
    assert.equal(await result, response);

    assert.equal(await handler(gatewayEvents[service], context), response);
    assert.equal(hasCaptureBudget, false);
    assert.equal(flush.mock.callCount(), 1);
  });
}

test("unrelated Lambda services ignore gateway request timestamps", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: gatewayRequestTimeMs + 40_000 });
  const handler = createLambdaSentryWrapper("fx", sentryDebugIdFile(t))(
    async (_event: typeof gatewayEvents.api, _context: Context, reporting?: Readonly<{ canCaptureLoggedIssue: () => boolean }>) =>
      reporting?.canCaptureLoggedIssue(),
  );
  assert.equal(await handler(gatewayEvents.api, lambdaContext(() => 2_000)), true);
});

test("sends vetted codes once per invocation without annotating the original error", { timeout: 3_000 }, async (t) => {
  const envelopes: string[] = [];
  const sink = createServer(async (incoming, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk);
    envelopes.push(Buffer.concat(chunks).toString("utf8"));
    response.end("{}");
  });
  sink.listen(0, "127.0.0.1");
  t.after(() => {
    sink.close();
    sink.closeAllConnections();
  });
  await once(sink, "listening");
  const address = sink.address();
  assert.ok(address && typeof address === "object");

  // Route the SDK's serialized HTTPS envelope to a local HTTP sink.
  const redirect = t.mock.method(https, "request", (options: https.RequestOptions, respond: (response: IncomingMessage) => void) =>
    request({ hostname: address.address, port: address.port, method: options.method, path: options.path }, respond));
  syncBuiltinESMExports();
  t.after(() => {
    redirect.mock.restore();
    syncBuiltinESMExports();
  });

  const privateMessage = "synthetic private invocation fault";
  const makeError = compileFunction("return new Error(message);", ["message"], { filename: "/var/task/index.mjs" });
  const fault: Error = Object.assign(makeError(privateMessage), { code: "23505" });
  const propertyKeys = Reflect.ownKeys(fault);
  const handler = createLambdaSentryWrapper("api", sentryDebugIdFile(t))(async (_event: undefined, _context: Context) => { throw fault; });

  for (let invocation = 0; invocation < 2; invocation += 1) {
    await assert.rejects(handler(undefined, lambdaContext(() => 2_000)), (error: unknown) => error === fault);
    assert.equal(envelopes.length, invocation + 1);
    const body = envelopes[invocation];
    assert.ok(!body.includes(privateMessage));
    const lines = body.split("\n");
    assert.equal(lines.length, 3);
    assert.deepEqual(JSON.parse(lines[1]), { type: "event" });
    const event: Awaited<ReturnType<Sentry.NodeClient["eventFromException"]>> = JSON.parse(lines[2]);
    const exception = event.exception?.values?.[0];
    assert.equal(exception?.mechanism?.handled, false);
    assert.deepEqual(exception?.mechanism?.data, { code: "23505" });
    assert.equal(exception?.value, "A database uniqueness constraint was violated.");
    assert.equal(exception?.stacktrace?.frames?.at(-1)?.filename, "/var/task/index.mjs");
    assert.deepEqual(event.debug_meta?.images, [{
      type: "sourcemap", code_file: "/var/task/index.mjs", debug_id: DEBUG_ID,
    }]);
    assert.equal(event.release, "image-check-release");
    assert.deepEqual(Reflect.ownKeys(fault), propertyKeys);
  }
});

test("delivers one sanitized handled event only while the invocation has time to report it", async (t) => {
  const fault = Object.assign(new Error("private SQL and credentials"), { code: "23505" });
  fault.stack = "Error: private SQL and credentials\n    at query (file:///var/task/index.mjs:23:45)";
  const response = { statusCode: 500 };
  let reportAfterResponse: (() => void) | undefined;
  const handler = createLambdaSentryWrapper("api", sentryDebugIdFile(t))(
    async (_event: undefined, _context: Context, reporting?: Readonly<{ canCaptureLoggedIssue: () => boolean }>) => {
      assert.ok(reporting);
      const report = (): void => {
        if (reporting.canCaptureLoggedIssue()) {
          captureLoggedError({ issue: "backend.api.unavailable", error: fault });
        }
      };
      reportAfterResponse = report;
      report();
      return response;
    },
  );
  const transport = Sentry.getClient()?.getTransport();
  assert.ok(transport);
  const send = t.mock.method(transport, "send", async (_envelope: Parameters<typeof transport.send>[0]) => ({}));

  assert.equal(await handler(undefined, lambdaContext(() => 2_000)), response);
  reportAfterResponse?.();
  assert.equal(await handler(undefined, lambdaContext(() => 100)), response);
  assert.equal(send.mock.callCount(), 1);
  const item = send.mock.calls[0]?.arguments[0]?.[1][0];
  assert.ok(item && item[0].type === "event");
  const event = item[1] as Awaited<ReturnType<Sentry.NodeClient["eventFromException"]>>;
  assert.doesNotMatch(JSON.stringify(event), /private SQL|credentials|query/u);
  assert.deepEqual(event.tags, { service: "api", app_issue: "backend.api.unavailable" });
  assert.deepEqual(event.fingerprint, ["{{ default }}", "backend.api.unavailable"]);
  const exception = event.exception?.values?.[0];
  assert.equal(exception?.mechanism?.handled, true);
  assert.deepEqual(exception?.mechanism?.data, { code: "23505" });
  assert.equal(exception?.value, "A database uniqueness constraint was violated.");
  assert.equal(exception?.stacktrace?.frames?.at(-1)?.filename, "/var/task/index.mjs");
  assert.deepEqual(event.debug_meta?.images, [{
    type: "sourcemap",
    code_file: "/var/task/index.mjs",
    debug_id: "12345678-abcd-1234-abcd-123456789abc",
  }]);
});
