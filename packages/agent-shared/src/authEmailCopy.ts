import { DEFAULT_LOCALE, type SupportedLocale } from "./locales.js";

import { signInEmail as de } from "./authEmail/de.js";
import { signInEmail as fr } from "./authEmail/fr.js";
import { signInEmail as id } from "./authEmail/id.js";
import { signInEmail as it } from "./authEmail/it.js";
import { signInEmail as ja } from "./authEmail/ja.js";
import { signInEmail as ko } from "./authEmail/ko.js";
import { signInEmail as pl } from "./authEmail/pl.js";
import { signInEmail as ptBR } from "./authEmail/pt-br.js";
import { signInEmail as tr } from "./authEmail/tr.js";
import { signInEmail as vi } from "./authEmail/vi.js";
import { signInEmail as zhHant } from "./authEmail/zh-hant.js";

export type OtpEmailCopy = Readonly<{
  subject: string;
  headline: string;
  expiry: string;
}>;

const englishOtpExpiry = "This code expires soon. If you did not request it, you can ignore this email.";

export const ENGLISH_AUTH_EMAIL_COPY = {
  signIn: {
    subject: "Your Expense Budget Tracker sign-in code",
    headline: "Use this sign-in code to continue in Expense Budget Tracker:",
    expiry: englishOtpExpiry,
  },
  passwordReset: {
    subject: "Your Expense Budget Tracker password reset code",
    headline: "Use this password reset code for Expense Budget Tracker:",
    expiry: englishOtpExpiry,
  },
  verification: {
    subject: "Your Expense Budget Tracker verification code",
    headline: "Use this verification code for Expense Budget Tracker:",
    expiry: englishOtpExpiry,
  },
  temporaryPassword: {
    subject: "Your Expense Budget Tracker temporary password",
    message: (password: string): string => `Your temporary password for Expense Budget Tracker is: ${password}`,
  },
  securityNotice: {
    subject: "Expense Budget Tracker security notice",
    message: "Expense Budget Tracker detected suspicious activity on your account. Review your recent sign-in attempts.",
  },
} as const;

const signInEmailTranslations = {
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
} satisfies Readonly<Partial<Record<Exclude<SupportedLocale, typeof DEFAULT_LOCALE>, OtpEmailCopy>>>;

export type LocalizedSignInEmailLocale = keyof typeof signInEmailTranslations;

export const LOCALIZED_SIGN_IN_EMAIL_LOCALES: ReadonlyArray<LocalizedSignInEmailLocale> =
  Object.keys(signInEmailTranslations) as LocalizedSignInEmailLocale[];

export const isLocalizedSignInEmailLocale = (locale: string): locale is LocalizedSignInEmailLocale =>
  Object.hasOwn(signInEmailTranslations, locale);

export const getLocalizedSignInEmailCopy = (locale: SupportedLocale | null): OtpEmailCopy | undefined =>
  locale !== null && isLocalizedSignInEmailLocale(locale) ? signInEmailTranslations[locale] : undefined;
