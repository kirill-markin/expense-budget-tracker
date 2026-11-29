import assert from "node:assert/strict";
import test from "node:test";
import {
  ENGLISH_AUTH_EMAIL_COPY,
  getLocalizedSignInEmailCopy,
} from "@expense-budget-tracker/agent-shared/auth-email-copy";
import { buildResendIdempotencyKey, handleCustomEmailSenderEvent } from "../lambda/custom-email-sender/index";

test("the sender selects copy by the exact configured Cognito client ID for authentication only", async (): Promise<void> => {
  const english = ENGLISH_AUTH_EMAIL_COPY.signIn;
  const ptBR = getLocalizedSignInEmailCopy("pt-BR");
  const zhHant = getLocalizedSignInEmailCopy("zh-Hant");
  assert.ok(ptBR);
  assert.ok(zhHant);
  const cases = [
    { clientId: undefined, tag: "en", copy: english, lookups: 0 },
    { clientId: "originalclient", tag: "en", copy: english, lookups: 1 },
    { clientId: "ptclientprefix", tag: "en", copy: english, lookups: 1 },
    { clientId: "PTCLIENT", tag: "en", copy: english, lookups: 1 },
    { clientId: "ptclient", tag: "pt-BR", copy: ptBR, lookups: 1 },
    { clientId: "zhclient", tag: "zh-Hant", copy: zhHant, lookups: 1 },
    { clientId: "ptclient", tag: "en", copy: english, lookups: 0, omitParameter: true },
    { clientId: "ptclient", tag: "en", copy: english, lookups: 1, lookupFails: true },
    { clientId: "ptclient", tag: "en", copy: ENGLISH_AUTH_EMAIL_COPY.passwordReset, lookups: 0, reset: true },
  ];
  for (const { clientId, tag, copy, lookups, omitParameter, lookupFails, reset } of cases) {
    const event = {
      triggerSource: reset ? "CustomEmailSender_ForgotPassword" : "CustomEmailSender_Authentication",
      callerContext: clientId === undefined ? undefined : { clientId },
      request: {
        code: "encrypted-otp",
        clientMetadata: { locale: "fr" },
        userAttributes: { email: "mailbox@example.com" },
      },
    };
    let sends = 0;
    let parameterReads = 0;
    const result = await handleCustomEmailSenderEvent(event, {
      keyArn: "key-arn",
      keyId: "key-id",
      resendApiKeySecretArn: "secret-arn",
      resendFromEmail: "auth@example.com",
      resendFromName: '"Nentaf: expense budget tracker"',
      localizedClientParameter: omitParameter ? undefined : "/test/client-ids",
    }, {
      decryptCode: async (code) => {
        assert.equal(code, "encrypted-otp");
        return "12345678";
      },
      loadResendApiKey: async () => "test-api-key",
      loadLocalizedClientIds: async (name) => {
        assert.equal(name, "/test/client-ids");
        parameterReads += 1;
        if (lookupFails) throw new Error("Parameter temporarily unavailable");
        return JSON.stringify({ "pt-BR": "ptclient", "zh-Hant": "zhclient", fr: "frclient" });
      },
      fetchFn: async (url, options) => {
        sends += 1;
        assert.equal(url, "https://api.resend.com/emails");
        const body = options?.body;
        assert(typeof body === "string");
        const message = JSON.parse(body) as Readonly<{
          from: string;
          html: string;
          subject: string;
          text: string;
        }>;
        assert.equal(message.from, '"Nentaf: expense budget tracker" <auth@example.com>');
        assert.ok(message.html.startsWith(`<div lang="${tag}" dir="ltr"`));
        assert.match(message.html, /12345678/u);
        assert.ok(message.html.includes(copy.headline));
        assert.equal(message.subject, copy.subject);
        assert.equal(message.text, `${copy.headline}\n\n12345678\n\n${copy.expiry}`);
        return Response.json({ id: "resend-message-id" });
      },
    });

    assert.equal(result, event);
    assert.equal(sends, 1);
    assert.equal(parameterReads, lookups);
  }
});

test("a recovered locale lookup keeps the same Resend key and suppresses duplicate delivery", async (): Promise<void> => {
  const event = {
    triggerSource: "CustomEmailSender_Authentication",
    callerContext: { clientId: "ptclient" },
    request: { code: "encrypted-otp", userAttributes: { email: "mailbox@example.com" } },
  };
  const environment = {
    keyArn: "key-arn",
    keyId: "key-id",
    resendApiKeySecretArn: "secret-arn",
    resendFromEmail: "auth@example.com",
    resendFromName: '"Nentaf: expense budget tracker"',
    localizedClientParameter: "/test/client-ids",
  };
  const keys: Array<string | null> = [];
  const subjects: string[] = [];
  let lookups = 0;
  const dependencies = {
    decryptCode: async () => "12345678",
    loadResendApiKey: async () => "test-api-key",
    loadLocalizedClientIds: async () => {
      lookups += 1;
      if (lookups === 1) throw new Error("Parameter temporarily unavailable");
      return JSON.stringify({ "pt-BR": "ptclient" });
    },
    fetchFn: async (_url: Parameters<typeof fetch>[0], options?: RequestInit) => {
      keys.push(new Headers(options?.headers).get("Idempotency-Key"));
      subjects.push((JSON.parse(String(options?.body)) as { subject: string }).subject);
      return keys.length === 1
        ? Response.json({ id: "resend-message-id" })
        : Response.json({ name: "invalid_idempotent_request" }, { status: 409 });
    },
  };

  await handleCustomEmailSenderEvent(event, environment, dependencies);
  await handleCustomEmailSenderEvent(event, environment, dependencies);
  assert.deepEqual(subjects, [ENGLISH_AUTH_EMAIL_COPY.signIn.subject, getLocalizedSignInEmailCopy("pt-BR")?.subject]);
  const legacyKey = "cognito-custom-email-sender-1f0b599d033b762dd5e85e6cb6226017494e79eec8ec2cb22d47b975a70f6bc1";
  assert.deepEqual(keys, [legacyKey, legacyKey]);

  const concurrentKeys: Array<string | null> = [];
  await handleCustomEmailSenderEvent(event, environment, {
    ...dependencies,
    fetchFn: async (_url, options) => {
      concurrentKeys.push(new Headers(options?.headers).get("Idempotency-Key"));
      return concurrentKeys.length === 1
        ? Response.json({ name: "concurrent_idempotent_requests" }, { status: 409 })
        : Response.json({ id: "resend-message-id" });
    },
  });
  assert.deepEqual(concurrentKeys, [legacyKey, legacyKey]);
});

test("the remaining Cognito triggers keep their legacy Resend keys", (): void => {
  const legacyDigests = {
    ForgotPassword: "d26816d1817b36aba0641bf3c02e9bbdc4443b60e2d5ae8695020c081a9a6212",
    ResendCode: "8d0509a583be3540bdd269d9925a82f2c5918304c05e84873e8fe5af7d848243",
    SignUp: "d4afd1d67a531312a2370ed85ff725fd7036414c4170efd633f5f89795f32a89",
    UpdateUserAttribute: "7d964e3aa1998c3816fd2891a16eed2d3aa5c4ac5c8bb041a6d5f578b6d0bf60",
    VerifyUserAttribute: "7a640df025f5a22d6683b875eea5ccccbdef1948d43f7418ad6addf0a3f98188",
    AdminCreateUser: "874b57d8913676dc6d09c205e86e8d1c31c2c2e6833dd0a4951d7aa47200f2bd",
    AccountTakeOverNotification: "ef2cdcb08f53fa365fb8a58a034aa35e74c5bff2e46bcb1b000f70108eff1750",
  };
  const email = "mailbox@example.com";
  for (const [triggerName, expectedDigest] of Object.entries(legacyDigests)) {
    const isSecurityNotice = triggerName === "AccountTakeOverNotification";
    const event = {
      triggerSource: `CustomEmailSender_${triggerName}`,
      request: {
        code: isSecurityNotice ? undefined : "encrypted-otp",
        userAttributes: { email },
      },
    };
    const invocationId = isSecurityNotice ? "test-invocation" : null;
    assert.equal(
      buildResendIdempotencyKey(event, email, invocationId),
      `cognito-custom-email-sender-${expectedDigest}`,
      event.triggerSource,
    );
  }
});
