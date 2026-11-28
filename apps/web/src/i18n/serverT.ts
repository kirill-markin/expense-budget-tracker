import type { SupportedLocale } from "@/lib/locale";

import type { TranslationBundle } from "./i18nConfig";

import ar from "./ar.json";
import de from "./de.json";
import en from "./en.json";
import es from "./es.json";
import fa from "./fa.json";
import fr from "./fr.json";
import he from "./he.json";
import id from "./id.json";
import it from "./it.json";
import ja from "./ja.json";
import ko from "./ko.json";
import pl from "./pl.json";
import ptBR from "./pt-br.json";
import ru from "./ru.json";
import tr from "./tr.json";
import uk from "./uk.json";
import vi from "./vi.json";
import zh from "./zh.json";
import zhHant from "./zh-hant.json";

const bundles: Readonly<Record<SupportedLocale, TranslationBundle>> = {
  en,
  ru,
  es,
  uk,
  fa,
  zh,
  ar,
  he,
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

export const getMessages = (locale: SupportedLocale): TranslationBundle => bundles[locale];

/** Direct key lookup for server components. Falls back to English on missing key. */
export const t = (locale: SupportedLocale, key: string): string => {
  const value = getMessages(locale)[key];
  if (value !== undefined) return value;
  const fallback = bundles.en[key];
  if (fallback !== undefined) {
    console.warn("Missing translation for key '%s' in locale '%s'", key, locale);
    return fallback;
  }
  console.warn("Missing translation key '%s'", key);
  return key;
};

/** Key lookup with {{var}} interpolation for server components. */
export const ti = (locale: SupportedLocale, key: string, params: Readonly<Record<string, string | number>>): string => {
  let value = t(locale, key);
  for (const [paramKey, paramValue] of Object.entries(params)) {
    value = value.replaceAll(`{{${paramKey}}}`, String(paramValue));
  }
  return value;
};
