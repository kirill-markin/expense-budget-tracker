import assert from "node:assert/strict";
import test from "node:test";
import * as cdk from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { readSentryDeployment, verifySentryReleaseProjects } from "./sentry-deployment";
import { ExpenseBudgetTrackerStack } from "./stack";

const webDsn = "https://0123456789abcdef0123456789abcdef@fixture.invalid/1";
const backendDsn = "https://fedcba9876543210fedcba9876543210@fixture.invalid/2";
const backendDsnSecretArn = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:sentry-backend-abcdef";
const release = "0123456789abcdef0123456789abcdef01234567";

test("Sentry is opt-in per deployment project", () => {
  const disabled = { runtime: {}, image: {} };
  assert.deepEqual(readSentryDeployment({ SENTRY_AUTH_TOKEN: "fixture-upload-secret", SENTRY_RELEASE: release }), {
    web: disabled, backend: disabled,
  });
  assert.throws(() => readSentryDeployment({ SENTRY_BACKEND_DSN: backendDsn }), /SENTRY_BACKEND_DSN_SECRET_ARN/u);
  const { web, backend } = readSentryDeployment({ SENTRY_BACKEND_DSN_SECRET_ARN: backendDsnSecretArn });
  assert.deepEqual(web, disabled);
  assert.deepEqual(backend, {
    dsnSecretArn: backendDsnSecretArn,
    runtime: { SENTRY_ENVIRONMENT: "production" },
    image: { buildArgs: { SENTRY_ENVIRONMENT: "production" } },
  });
});

test("hosted asset builds receive project metadata and only a token reference", () => {
  const env = {
    SENTRY_WEB_DSN: webDsn,
    SENTRY_BACKEND_DSN: backendDsn,
    SENTRY_BACKEND_DSN_SECRET_ARN: backendDsnSecretArn,
    SENTRY_AUTH_TOKEN: "fixture-upload-secret",
    SENTRY_RELEASE: release,
    SENTRY_ENVIRONMENT: "staging",
    SENTRY_ORG: "fixture",
    SENTRY_URL: "https://de.sentry.io",
    SENTRY_WEB_PROJECT: "web",
    SENTRY_BACKEND_PROJECT: "backend",
  };
  const sentry = readSentryDeployment(env);
  const { web, backend } = sentry;
  assert.ok(!JSON.stringify(sentry).includes(backendDsn));
  const metadata = { SENTRY_ENVIRONMENT: "staging", SENTRY_RELEASE: release };
  const buildArgs = { ...metadata, SENTRY_ORG: "fixture", SENTRY_URL: "https://de.sentry.io" };
  const buildSecrets = { SENTRY_AUTH_TOKEN: "type=env,env=SENTRY_AUTH_TOKEN" };
  assert.deepEqual(web, {
    runtime: { ...metadata, SENTRY_DSN: webDsn },
    image: { buildArgs: { ...buildArgs, NEXT_PUBLIC_SENTRY_DSN: webDsn, SENTRY_PROJECT: "web" }, buildSecrets },
  });
  assert.deepEqual(backend, {
    dsnSecretArn: backendDsnSecretArn,
    runtime: metadata,
    image: { buildArgs: { ...buildArgs, SENTRY_PROJECT: "backend" }, buildSecrets },
  });
  assert.throws(() => readSentryDeployment({ ...env, SENTRY_BACKEND_PROJECT: "" }), /SENTRY_BACKEND_PROJECT/u);
});

test("detects two different client keys for the same ingest project", () => {
  assert.throws(() => verifySentryReleaseProjects({
    SENTRY_RELEASE: release,
    SENTRY_WEB_DSN: webDsn,
    SENTRY_BACKEND_DSN: backendDsn.replace(/2$/u, "1"),
  }, { version: release, projects: [] }), /distinct Sentry projects/u);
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

test("hosted templates use secret references and keep release metadata separate", (t) => {
  t.mock.property(process, "env", {
    SENTRY_WEB_DSN: webDsn,
    SENTRY_BACKEND_DSN: backendDsn,
    SENTRY_BACKEND_DSN_SECRET_ARN: backendDsnSecretArn,
    SENTRY_RELEASE: release,
  });
  const certificateArn = "arn:aws:acm:eu-central-1:123456789012:certificate/00000000-0000-0000-0000-000000000000";
  const app = new cdk.App({ context: {
    "aws:cdk:disable-asset-staging": true,
    domainName: "example.com",
    certificateArn,
    natAmiId: "ami-0123456789abcdef0",
    alertEmail: "alerts@example.com",
    githubRepo: "example/expense-budget-tracker",
    resendApiKeySecretArn: "arn:aws:secretsmanager:eu-central-1:123456789012:secret:resend-abcdef",
    resendSenderEmail: "sender@example.com",
    adminEmails: "admin@example.com",
  } });
  const stack = new ExpenseBudgetTrackerStack(app, "SentryBackendTest", {
    env: { account: "123456789012", region: "eu-central-1" },
  });
  const template = Template.fromStack(stack);

  assert.ok(!JSON.stringify(template.toJSON()).includes(new URL(backendDsn).username));
  for (const name of ["auth", "admin"]) {
    template.hasResourceProperties("AWS::ECS::TaskDefinition", {
      ContainerDefinitions: [Match.objectLike({
        Name: name,
        Environment: Match.arrayWith([
          { Name: "SENTRY_ENVIRONMENT", Value: "production" },
          { Name: "SENTRY_RELEASE", Value: release },
        ]),
        Secrets: Match.arrayWith([{ Name: "SENTRY_DSN", ValueFrom: backendDsnSecretArn }]),
      })],
    });
    const taskEntry = Object.entries(template.findResources("AWS::ECS::TaskDefinition", {
      Properties: { ContainerDefinitions: [Match.objectLike({ Name: name })] },
    }))[0];
    assert.ok(taskEntry);
    const [taskId, task] = taskEntry;
    const environment: { Name: string; Value: string }[] = task.Properties.ContainerDefinitions[0].Environment;
    assert.ok(!environment.some(({ Name }) => Name === "SENTRY_DSN"));
    assert.equal(environment.find(({ Name }) => Name === "AUTH_BROWSER_SENTRY_DSN")?.Value, name === "auth" ? webDsn : undefined);

    const executionRoleId: string = task.Properties.ExecutionRoleArn["Fn::GetAtt"][0];
    const policies = template.findResources("AWS::IAM::Policy", { Properties: { Roles: [{ Ref: executionRoleId }] } });
    const secretReadPolicy = Object.keys(policies).find((id) => JSON.stringify(policies[id].Properties.PolicyDocument).includes(backendDsnSecretArn));
    assert.ok(secretReadPolicy);
    const [service] = Object.values(template.findResources("AWS::ECS::Service", {
      Properties: { TaskDefinition: { Ref: taskId } },
    }));
    assert.ok(service?.DependsOn.includes(secretReadPolicy));
  }
  template.resourcePropertiesCountIs("AWS::Lambda::Function", {
    PackageType: "Image",
    Environment: { Variables: {
      SENTRY_DSN: `{{resolve:secretsmanager:${backendDsnSecretArn}:SecretString:::}}`,
      SENTRY_ENVIRONMENT: "production",
      SENTRY_RELEASE: Match.absent(),
      SENTRY_BUILD_RELEASE: Match.absent(),
    } },
  }, 8);
});
