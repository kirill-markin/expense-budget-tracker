import { type SupportedLocale } from "@expense-budget-tracker/agent-shared/locales";

import { feedback as de } from "./locales/de.js";
import { feedback as fr } from "./locales/fr.js";
import { feedback as id } from "./locales/id.js";
import { feedback as it } from "./locales/it.js";
import { feedback as ja } from "./locales/ja.js";
import { feedback as ko } from "./locales/ko.js";
import { feedback as pl } from "./locales/pl.js";
import { feedback as ptBR } from "./locales/pt-br.js";
import { feedback as tr } from "./locales/tr.js";
import { feedback as vi } from "./locales/vi.js";
import { feedback as zhHant } from "./locales/zh-hant.js";

const browserErrorMessages = {
  internal_server_error: "Internal server error",
  invalid_request_body: "Invalid request body",
  invalid_email: "Invalid email",
  demo_sign_in_failed: "Demo sign-in failed",
  send_code_failed: "Failed to send code — please try again",
  send_rate_limited: "Too many requests — please wait before trying again",
  otp_session_expired: "Session expired — request a new code",
  invalid_otp_code: "Enter an 8-digit code",
  verify_code_failed: "Verification failed — please try again",
} as const;

type BrowserErrorCode = keyof typeof browserErrorMessages;

export const browserError = (errorCode: BrowserErrorCode): Readonly<{ error: string; errorCode: BrowserErrorCode }> => ({
  error: browserErrorMessages[errorCode],
  errorCode,
});

const englishFeedback = { ...browserErrorMessages, httpError: "Error: {status}" };
type LoginFeedback = Readonly<Record<keyof typeof englishFeedback, string>>;

const feedbackTranslations: Readonly<Partial<Record<SupportedLocale, LoginFeedback>>> = {
  de,
  fr,
  id,
  it,
  ja,
  ko,
  pl,
  "pt-BR": ptBR,
  tr,
  vi,
  "zh-Hant": zhHant,
};

export const getLoginFeedback = (locale: SupportedLocale): LoginFeedback => ({
  ...englishFeedback,
  ...feedbackTranslations[locale],
});
