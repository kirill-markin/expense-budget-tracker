import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:https";
import { assertPatchedRuntime } from "./runtime.mjs";
import * as entry from "./index.mjs";

async function checkSentryEgress(functionName, context, debugId) {
  const envelopes = [];
  const sink = createServer({
    key: readFileSync("/sentry-probe.key"),
    cert: readFileSync("/sentry-probe.crt"),
  }, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    envelopes.push({ path: new URL(request.url, "https://127.0.0.1").pathname, body: Buffer.concat(chunks).toString("utf8") });
    // Hold the second response open to exercise the wrapper's deadline.
    if (envelopes.length !== 2) response.end("{}");
  });
  sink.listen(18443, "127.0.0.1");
  await once(sink, "listening");
  try {
    const failure = functionName === "sandbox"
      ? {
          event: { operation: "private-probe@example.invalid" },
          message: /Chat sandbox request names no operation/u,
          description: "An application error occurred.",
        }
      : {
          event: null,
          message: /Cannot read properties of null/u,
          description: "An operation accessed a property of null.",
        };
    await assert.rejects(entry.handler(failure.event, context), failure.message);
    assert.equal(envelopes.length, 1, "The real SDK must send one envelope before Lambda returns");
    const event = readSentryEvent(envelopes[0], debugId);
    assert.doesNotMatch(envelopes[0].body, failure.message);
    assert.doesNotMatch(envelopes[0].body, /private-probe@example.invalid/u);
    assert.deepEqual(event.tags, { service: functionName });
    assert.equal(event.exception.values[0].value, failure.description);
    assert.equal(event.exception.values[0].mechanism.handled, false);

    const start = performance.now();
    const deadline = start + 400;
    const shortContext = {
      ...context,
      getRemainingTimeInMillis: () => Math.min(context.getRemainingTimeInMillis(), deadline - performance.now()),
    };
    await assert.rejects(entry.handler(failure.event, shortContext), failure.message);
    assert.equal(envelopes.length, 2, "The second envelope must reach the unresponsive sink");
    assert.ok(performance.now() - start < 400, "An unresponsive sink must respect the shortened invocation budget");

    if (functionName === "sandbox") await entry.runSandboxSmoke(entry.handler, context);
    else await checkApi(context);
    assert.equal(envelopes.length, 2, "A successful warm invocation must not send an envelope");

    if (functionName === "api") {
      await checkHandledApiFailure(context);
      assert.equal(envelopes.length, 3, "The handled API failure must send one envelope");
      const event = readSentryEvent(envelopes[2], debugId);
      assert.doesNotMatch(envelopes[2].body, /DATABASE_URL|private-probe@example.invalid/u);
      assert.deepEqual(event.tags, { service: "api", app_issue: "backend.api.unavailable" });
      assert.deepEqual(event.fingerprint, ["{{ default }}", "backend.api.unavailable"]);
      assert.equal(event.exception.values[0].value, "An application error occurred.");
      assert.equal(event.exception.values[0].mechanism.handled, true);
    }
  } finally {
    const closed = once(sink, "close");
    sink.close();
    sink.closeAllConnections();
    await closed;
  }
}

function readSentryEvent({ path, body }, debugId) {
  assert.equal(path, "/api/123/envelope/");
  const lines = body.split("\n");
  assert.equal(lines.length, 3, "Only one error item may leave the image");
  const [header, item, event] = lines.map((line) => JSON.parse(line));
  assert.deepEqual(Object.keys(header).sort(), ["event_id", "sent_at"]);
  assert.deepEqual(item, { type: "event" });
  assert.equal(event.environment, process.env.SENTRY_ENVIRONMENT);
  assert.equal(event.release, "image-check-release");
  assert.ok(event.exception.values[0].stacktrace.frames.some((frame) => frame.filename === "/var/task/index.mjs"));
  assert.deepEqual(event.debug_meta.images, [{
    type: "sourcemap", code_file: "/var/task/index.mjs", debug_id: debugId,
  }]);
  return event;
}

async function checkHandledApiFailure(context) {
  assert.equal(process.env.DB_SECRET_ARN, undefined);
  assert.equal(process.env.DATABASE_URL, undefined);
  const result = await entry.handler({
    httpMethod: "GET",
    path: "/v1/me",
    headers: {},
    requestContext: {
      requestTimeEpoch: Date.now(),
      authorizer: { userId: "image-probe-user", email: "private-probe@example.invalid" },
    },
  }, context);
  assert.equal(result.statusCode, 500);
  assert.deepEqual(result.headers, { "content-type": "application/json" });
  assert.deepEqual(JSON.parse(result.body), {
    ok: false,
    data: { retryable: true },
    actions: [],
    instructions: "Retry the request in a moment.",
    error: {
      code: "agent_auth_unavailable",
      message: "The service is temporarily unavailable. Retry in a moment.",
    },
  });
}

async function checkApi(context) {
  const result = await entry.handler({ httpMethod: "GET", path: "/v1/", headers: {}, requestContext: {} }, context);
  assert.equal(result.statusCode, 200);
  assert.ok(JSON.parse(result.body));
}

// The probe is selectable only as the image command. The deployed command is index.handler.
export const handler = async (event, context) => {
  assert.equal(typeof entry.handler, "function", "Packaged production handler must initialize");
  const debugId = readFileSync(new URL("./sentry-debug-id", import.meta.url), "utf8").trim();
  assert.match(debugId, /^[a-f0-9-]{36}$/u);
  assert.equal(existsSync(new URL("./index.mjs.map", import.meta.url)), false, "Source maps must stay in the builder");
  const functionName = process.env.LAMBDA_IMAGE_FUNCTION;
  if (event.checkSentry === true) {
    assert.ok(functionName === "api" || functionName === "sandbox");
    await checkSentryEgress(functionName, context, debugId);
    return { sentryEgress: "ok" };
  }
  const supervisor = assertPatchedRuntime();
  const child = JSON.parse(execFileSync(process.execPath, [
    "--input-type=module", "-e",
    "import { assertPatchedRuntime } from './runtime.mjs'; process.stdout.write(JSON.stringify(assertPatchedRuntime()));",
  ], { cwd: "/var/task", encoding: "utf8", timeout: 10_000 }).trim().split("\n").at(-1));
  assert.equal(child.node, supervisor.node);
  switch (functionName) {
    case "sandbox":
      await entry.runSandboxSmoke(entry.handler, context);
      break;
    case "signup": {
      const result = await entry.handler({ request: { userAttributes: { email: "probe@example.com" } }, response: {} }, context);
      assert.equal(result.response.autoConfirmUser, true);
      assert.equal(result.response.autoVerifyEmail, true);
      break;
    }
    case "authorizer": {
      const result = await entry.handler({ authorizationToken: "", methodArn: "arn:aws:execute-api:eu-central-1:123456789012:probe/v1/GET/" }, context);
      assert.equal(result.policyDocument.Statement[0].Effect, "Deny");
      break;
    }
    case "api":
      await checkApi(context);
      break;
    case "mcp": {
      const domainName = new URL(process.env.OAUTH_RESOURCE).host;
      const result = await entry.handler({
        version: "2.0", rawPath: "/.well-known/oauth-protected-resource/mcp", rawQueryString: "",
        routeKey: "GET /.well-known/oauth-protected-resource/mcp",
        headers: { host: domainName }, isBase64Encoded: false,
        requestContext: { domainName, http: { method: "GET", path: "/.well-known/oauth-protected-resource/mcp" } },
      }, context);
      assert.equal(result.statusCode, 200);
      assert.equal(JSON.parse(result.body).resource, process.env.OAUTH_RESOURCE);
      break;
    }
    case "admin-reader":
      // Validation runs before any database access, so this probe reads nothing.
      await assert.rejects(entry.handler({ action: "probe" }, context), /Invalid admin-reader event/u);
      break;
    case "website-analytics-collector": {
      const result = await entry.handler({
        headers: { Origin: "https://nentaf.com" },
        multiValueHeaders: {},
        requestContext: { domainName: "api.nentaf.com" },
      });
      assert.equal(result.statusCode, 503);
      assert.equal(JSON.parse(result.body).code, "analytics_disabled");
      await assert.rejects(entry.dailyKeyExpiryHandler(), /^Error: website_analytics_daily_key_expiry_failed$/u);
      break;
    }
    case "website-analytics-writer":
      await assert.rejects(entry.retentionHandler({}, context), /website_analytics_retention_unavailable/u);
      assert.deepEqual(await entry.handler({ Records: [] }), { batchItemFailures: [] });
      break;
    case "website-analytics-coverage":
      await assert.rejects(entry.handler({ action: "probe" }), /invalid_website_analytics_coverage_command/u);
      break;
    case "fx":
    case "email":
      // Importing initializes real SDK clients; invoking would fetch data or send mail.
      break;
    default:
      throw new Error(`Unknown LAMBDA_IMAGE_FUNCTION: ${functionName}`);
  }
  return { function: functionName, supervisor, child, packagedHandler: "ok" };
};
