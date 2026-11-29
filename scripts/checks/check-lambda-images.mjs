import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const architecture = process.argv[2];
assert.ok(architecture === "amd64" || architecture === "arm64", "Specify amd64 or arm64");
const bases = JSON.parse(await readFile("infra/aws/lambda-images/bases.json", "utf8"));
const functions = architecture === "arm64" ? ["sandbox"] : [
  "fx", "authorizer", "api", "mcp", "admin-reader", "signup", "email",
  "website-analytics-collector", "website-analytics-writer", "website-analytics-coverage",
];
const timeouts = {
  fx: 300, authorizer: 10, api: 35, mcp: 35, "admin-reader": 30, sandbox: 120, signup: 3, email: 30,
  "website-analytics-collector": 8, "website-analytics-writer": 30, "website-analytics-coverage": 10,
};
const docker = (args, options) => execFileSync("docker", args, { timeout: 1_200_000, ...options });

const invoke = async (container, event) => {
  const invokeCode = `
    const response = await fetch("http://127.0.0.1:8080/2015-03-31/functions/function/invocations", {
      method: "POST", body: process.argv[1], signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw new Error(\`Lambda emulator returned HTTP \${response.status}\`);
    process.stdout.write(await response.text());
  `;
  for (let attempt = 1; ; attempt++) {
    try {
      return JSON.parse(docker([
        "exec", container, "node", "--input-type=module", "-e", invokeCode, JSON.stringify(event),
      ], { encoding: "utf8", timeout: 125_000 }));
    } catch (error) {
      if (attempt === 20 || !error.stderr?.includes("ECONNREFUSED")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
};

for (const name of functions) {
  const tag = `lambda-image-check:${name}`;
  const checkSentry = name === "api" || name === "sandbox";
  docker([
    "build", "--platform", `linux/${architecture}`, "--file", "infra/aws/lambda-images/Dockerfile",
    "--build-arg", `AWS_NODE_BASE=${bases[architecture]}`, "--build-arg", `FUNCTION=${name}`,
    ...(checkSentry ? ["--build-arg", "SENTRY_RELEASE=image-check-release"] : []),
    "--tag", tag, ".",
  ], { stdio: "inherit" });
  const temp = await mkdtemp(join(tmpdir(), "lambda-image-probe-"));
  let container;
  try {
    const sentryOptions = [];
    if (checkSentry) {
      const cert = join(temp, "cert.pem");
      const key = join(temp, "key.pem");
      execFileSync("openssl", [
        "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=Lambda image probe",
        "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert,
      ], { timeout: 10_000, stdio: ["ignore", "ignore", "pipe"] });
      await chmod(key, 0o644);
      sentryOptions.push(
        "--mount", `type=bind,src=${key},dst=/sentry-probe.key,readonly`,
        "--mount", `type=bind,src=${cert},dst=/sentry-probe.crt,readonly`,
        "--env", "SENTRY_DSN=https://0123456789abcdef0123456789abcdef@127.0.0.1:18443/123",
        "--env", "SENTRY_ENVIRONMENT=image-check",
        "--env", "SENTRY_RELEASE=runtime-release-must-not-win",
      );
    }
    container = docker([
      "run", "--detach", "--network", "none", "--read-only", "--tmpfs", "/tmp:rw,exec,size=512m", "--user", "10001:10001",
      "--env", "AWS_REGION=eu-central-1", "--env", "AWS_DEFAULT_REGION=eu-central-1",
      "--env", `AWS_LAMBDA_FUNCTION_TIMEOUT=${timeouts[name]}`,
      "--env", "AWS_ACCESS_KEY_ID=image-probe", "--env", "AWS_SECRET_ACCESS_KEY=image-probe",
      "--env", "AWS_EC2_METADATA_DISABLED=true",
      "--env", `NODE_EXTRA_CA_CERTS=${checkSentry ? "/sentry-probe.crt" : "/var/task/rds-global-bundle.pem"}`,
      "--env", "NODE_OPTIONS=--max-old-space-size=6144",
      "--env", "CHAT_SANDBOX_OBJECT_HOSTS=image-probe.invalid",
      "--env", "PUBLIC_API_BASE_URL=https://api.example.com/v1",
      "--env", "PUBLIC_AUTH_BASE_URL=https://auth.example.com",
      "--env", "OAUTH_ISSUER=https://auth.example.com",
      "--env", "OAUTH_RESOURCE=https://mcp.example.com/mcp",
      ...sentryOptions, tag, "probe.handler",
    ], { encoding: "utf8" }).trim();
    if (checkSentry) {
      const result = await invoke(container, { checkSentry: true });
      assert.deepEqual(result, { sentryEgress: "ok" });
    }
    const body = await invoke(container, {});
    assert.equal(body.packagedHandler, "ok", JSON.stringify(body));
    assert.equal(body.function, name);
    assert.equal(body.supervisor.architecture, architecture === "arm64" ? "arm64" : "x64");
    assert.equal(body.child.node, body.supervisor.node);
    const logs = docker(["logs", container], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    if (name === "sandbox") {
      const childLogs = logs.split("\n").filter((line) => line.includes('"process":"sandbox_session_child"'));
      assert.ok(childLogs.some((line) => line.includes(`"node":"${body.supervisor.node}"`)), "Actual sandbox session child must assert and report the patched Node version");
    }
    process.stdout.write(`${JSON.stringify(body)}\n`);
  } finally {
    try {
      if (container) {
        try {
          docker(["logs", container], { stdio: "inherit" });
        } finally {
          docker(["rm", "--force", container], { stdio: "inherit" });
        }
      }
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
}
