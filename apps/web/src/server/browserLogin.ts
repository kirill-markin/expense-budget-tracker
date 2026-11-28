import { CARRY_LOCALE_QUERY_PARAM, LOCALE_REGISTRY } from "@expense-budget-tracker/agent-shared/locales";
import { parseLocaleHint, readAppLocaleCookie } from "@/lib/localeCookie";

export const buildBrowserLoginUrl = (returnPath: string, localeQuery: URLSearchParams, headers: Headers): URL => {
  const appOrigin = URL.parse(process.env.CORS_ORIGIN ?? "");
  if (appOrigin === null || appOrigin.origin !== process.env.CORS_ORIGIN
    || (appOrigin.protocol !== "https:" && appOrigin.protocol !== "http:")) {
    throw new Error("CORS_ORIGIN must be the public app origin when AUTH_MODE=cognito");
  }
  const authDomain = process.env.AUTH_DOMAIN;
  const authOrigin = URL.parse(`${appOrigin.protocol}//${authDomain ?? ""}`);
  if (authOrigin === null || authOrigin.host !== authDomain
    || authOrigin.origin !== `${appOrigin.protocol}//${authDomain}`) {
    throw new Error("AUTH_DOMAIN must be the public auth host when AUTH_MODE=cognito");
  }

  const loginUrl = new URL("/login", authOrigin);
  loginUrl.searchParams.set("redirect_uri", returnPath === "/" ? appOrigin.origin : `${appOrigin.origin}${returnPath}`);
  const locale = parseLocaleHint(localeQuery) ?? readAppLocaleCookie(headers);
  if (locale === null) {
    loginUrl.searchParams.set(CARRY_LOCALE_QUERY_PARAM, "1");
  } else {
    loginUrl.searchParams.set("lang", LOCALE_REGISTRY[locale].tag);
  }
  return loginUrl;
};
