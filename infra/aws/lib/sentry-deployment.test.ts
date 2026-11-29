import assert from "node:assert/strict";
import test from "node:test";
import { readSentryDeployment, verifySentryReleaseProjects } from "./sentry-deployment";

const webDsn = "https://0123456789abcdef0123456789abcdef@fixture.invalid/1";
const backendDsn = "https://fedcba9876543210fedcba9876543210@fixture.invalid/2";
const release = "0123456789abcdef0123456789abcdef01234567";

test("Sentry is opt-in per deployment project", () => {
  const disabled = { runtime: {}, image: {} };
  assert.deepEqual(readSentryDeployment({ SENTRY_AUTH_TOKEN: "fixture-upload-secret", SENTRY_RELEASE: release }), {
    web: disabled, backend: disabled, lambdaRuntime: {},
  });
  const { web, backend } = readSentryDeployment({ SENTRY_BACKEND_DSN: backendDsn });
  assert.deepEqual(web, disabled);
  assert.deepEqual(backend, {
    runtime: { SENTRY_ENVIRONMENT: "production", SENTRY_DSN: backendDsn },
    image: { buildArgs: { SENTRY_ENVIRONMENT: "production" } },
  });
});

test("hosted asset builds receive project metadata and only a token reference", () => {
  const env = {
    SENTRY_WEB_DSN: webDsn,
    SENTRY_BACKEND_DSN: backendDsn,
    SENTRY_AUTH_TOKEN: "fixture-upload-secret",
    SENTRY_RELEASE: release,
    SENTRY_ENVIRONMENT: "staging",
    SENTRY_ORG: "fixture",
    SENTRY_URL: "https://de.sentry.io",
    SENTRY_WEB_PROJECT: "web",
    SENTRY_BACKEND_PROJECT: "backend",
  };
  const { web, backend, lambdaRuntime } = readSentryDeployment(env);
  assert.deepEqual(lambdaRuntime, { SENTRY_ENVIRONMENT: "staging", SENTRY_DSN: backendDsn });
  const metadata = { SENTRY_ENVIRONMENT: "staging", SENTRY_RELEASE: release };
  const buildArgs = { ...metadata, SENTRY_ORG: "fixture", SENTRY_URL: "https://de.sentry.io" };
  const buildSecrets = { SENTRY_AUTH_TOKEN: "type=env,env=SENTRY_AUTH_TOKEN" };
  assert.deepEqual(web, {
    runtime: { ...metadata, SENTRY_DSN: webDsn },
    image: { buildArgs: { ...buildArgs, NEXT_PUBLIC_SENTRY_DSN: webDsn, SENTRY_PROJECT: "web" }, buildSecrets },
  });
  assert.deepEqual(backend, {
    runtime: { ...metadata, SENTRY_DSN: backendDsn },
    image: { buildArgs: { ...buildArgs, SENTRY_PROJECT: "backend" }, buildSecrets },
  });
  assert.throws(() => readSentryDeployment({ ...env, SENTRY_BACKEND_PROJECT: "" }), /SENTRY_BACKEND_PROJECT/u);
  assert.throws(() => readSentryDeployment({ ...env, SENTRY_BACKEND_DSN: webDsn }), /distinct Sentry projects/u);
});

test("detects two different client keys for the same ingest project", () => {
  assert.throws(() => readSentryDeployment({
    SENTRY_WEB_DSN: webDsn,
    SENTRY_BACKEND_DSN: backendDsn.replace(/2$/u, "1"),
  }), /distinct Sentry projects/u);
});

test("checks hosted DSN routing against the project IDs returned by the release API", () => {
  const env = {
    SENTRY_RELEASE: release,
    SENTRY_WEB_PROJECT: "web",
    SENTRY_BACKEND_PROJECT: "backend",
    SENTRY_WEB_DSN: webDsn.replace("fixture.invalid", "o123.ingest.de.sentry.io"),
    SENTRY_BACKEND_DSN: backendDsn.replace("fixture.invalid", "o123.ingest.de.sentry.io"),
  };
  const manifest = { version: release, projects: [{ slug: "web", id: 1 }, { slug: "backend", id: "2" }] };
  assert.doesNotThrow(() => verifySentryReleaseProjects(env, manifest));
  assert.doesNotThrow(() => verifySentryReleaseProjects({ ...env, SENTRY_BACKEND_DSN: "" }, manifest));
  assert.throws(() => verifySentryReleaseProjects({ ...env, SENTRY_WEB_DSN: env.SENTRY_WEB_DSN.replace(/1$/u, "3") }, manifest),
    /SENTRY_WEB_DSN must use the EU ingest endpoint/u);
  assert.throws(() => verifySentryReleaseProjects({ ...env, SENTRY_BACKEND_DSN: backendDsn }, manifest),
    /SENTRY_BACKEND_DSN must use the EU ingest endpoint/u);
  assert.throws(() => verifySentryReleaseProjects(env, { ...manifest, version: "other" }),
    /expected release and project list/u);
});
