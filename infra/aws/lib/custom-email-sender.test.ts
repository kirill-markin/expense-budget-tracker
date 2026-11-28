import assert from "node:assert/strict";
import test from "node:test";
import {
  ENGLISH_AUTH_EMAIL_COPY,
  getLocalizedSignInEmailCopy,
} from "@expense-budget-tracker/agent-shared/auth-email-copy";
import { handleCustomEmailSenderEvent } from "../lambda/custom-email-sender/index";

test("the authentication email sends localized HTML and plaintext and falls back for legacy or invalid metadata", async (): Promise<void> => {
  const english = ENGLISH_AUTH_EMAIL_COPY.signIn;
  const ptBR = getLocalizedSignInEmailCopy("pt-BR");
  const zhHant = getLocalizedSignInEmailCopy("zh-Hant");
  assert.ok(ptBR);
  assert.ok(zhHant);
  assert.equal(ptBR.subject, "Seu código para entrar no Expense Budget Tracker");
  assert.equal(zhHant.subject, "你的 Expense Budget Tracker 登入驗證碼");
  const cases = [
    { locale: undefined, tag: "en", copy: english },
    { locale: "unsupported", tag: "en", copy: english },
    { locale: "en", tag: "en", copy: english },
    { locale: "pt-BR", tag: "pt-BR", copy: ptBR },
    { locale: "zh-hant", tag: "zh-Hant", copy: zhHant },
  ];
  for (const { locale, tag, copy } of cases) {
    const event = {
      triggerSource: "CustomEmailSender_Authentication",
      request: {
        code: "encrypted-otp",
        clientMetadata: locale === undefined ? undefined : { locale },
        userAttributes: { email: "mailbox@example.com" },
      },
    };
    let sends = 0;
    const result = await handleCustomEmailSenderEvent(event, {
      keyArn: "key-arn",
      keyId: "key-id",
      resendApiKeySecretArn: "secret-arn",
      resendFromEmail: "auth@example.com",
      resendFromName: "Expense Budget Tracker",
    }, {
      decryptCode: async (code) => {
        assert.equal(code, "encrypted-otp");
        return "12345678";
      },
      loadResendApiKey: async () => "test-api-key",
      fetchFn: async (url, options) => {
        sends += 1;
        assert.equal(url, "https://api.resend.com/emails");
        const body = options?.body;
        assert(typeof body === "string");
        const message = JSON.parse(body) as Readonly<{
          html: string;
          subject: string;
          text: string;
        }>;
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
  }
});
