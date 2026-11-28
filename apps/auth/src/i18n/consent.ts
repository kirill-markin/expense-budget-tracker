import { DEFAULT_LOCALE, type SupportedLocale } from "@expense-budget-tracker/agent-shared/locales";

import { consent as de } from "./locales/de.js";
import { consent as fr } from "./locales/fr.js";
import { consent as id } from "./locales/id.js";
import { consent as it } from "./locales/it.js";
import { consent as ja } from "./locales/ja.js";
import { consent as ko } from "./locales/ko.js";
import { consent as pl } from "./locales/pl.js";
import { consent as ptBR } from "./locales/pt-br.js";
import { consent as tr } from "./locales/tr.js";
import { consent as vi } from "./locales/vi.js";
import { consent as zhHant } from "./locales/zh-hant.js";

const englishConsent = {
  title: "Connect an app | Expense Budget Tracker",
  heading: "Connect {clientName} to Expense Budget Tracker?",
  warningLabel: "Before you continue:",
  warning: "The connecting app supplied the displayed name {clientName}. Expense Budget Tracker has not verified who operates it. Continue only if you started this connection and recognize the destination below.",
  callbackHeading: "After approval, you'll return to",
  destinationNote: "This destination summary helps you recognize the connection. See Technical details for the exact redirect URI. The destination does not verify who operates the app.",
  permissionsHeading: "Access in Expense Budget Tracker",
  permissionsIntro: "This app is asking for the following access:",
  readLabel: "Read access:",
  readDetails: "View all financial data in the workspaces you can access.",
  writeLabel: "Write access:",
  writeDetails: "Create, change, and delete financial data and manage workspace settings.",
  technicalDetails: "Technical details",
  clientId: "Client ID",
  redirectUri: "Exact redirect URI",
  resource: "Requested resource",
  allow: "Allow",
  deny: "Deny",
};

type ConsentTranslations = Readonly<Record<keyof typeof englishConsent, string>>;

const consentTranslations: Readonly<Partial<Record<SupportedLocale, ConsentTranslations>>> = {
  en: englishConsent,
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

export const getConsentTranslations = (locale: SupportedLocale): Readonly<{
  locale: SupportedLocale;
  copy: ConsentTranslations;
}> => {
  const copy = consentTranslations[locale];
  return copy === undefined ? { locale: DEFAULT_LOCALE, copy: englishConsent } : { locale, copy };
};
