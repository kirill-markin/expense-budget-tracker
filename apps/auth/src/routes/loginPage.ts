import { Hono } from "hono";
import {
  getRawQueryByteLength,
  MAX_OAUTH_LOGIN_QUERY_BYTES,
  requiresFreshBrowserLogin,
} from "@expense-budget-tracker/agent-shared";
import {
  APP_LOCALE_COOKIE,
  AUTH_LOCALE_COOKIE,
  CARRY_LOCALE_QUERY_PARAM,
  LOCALE_REGISTRY,
  type SupportedLocale,
  matchAcceptLanguage,
  parseSupportedLocale,
} from "@expense-budget-tracker/agent-shared/locales";
import { getCookie } from "hono/cookie";
import { renderLoginPage } from "../templates/login.js";
import { resolveBrowserSession } from "../server/oauth/session.js";

export type LoginPageDependencies = Readonly<{
  resolveBrowserSession: typeof resolveBrowserSession;
}>;

const defaultDependencies: LoginPageDependencies = {
  resolveBrowserSession,
};

const getAllowedOrigins = (): ReadonlyArray<string> => {
  const raw = process.env.ALLOWED_REDIRECT_URIS ?? "";
  const configured = raw === "" ? [] : raw.split(",");
  const oauthIssuer = process.env.OAUTH_ISSUER ?? "";
  return [...configured, ...(oauthIssuer === "" ? [] : [oauthIssuer])].map((u) => {
    try {
      return new URL(u.trim()).origin;
    } catch {
      return u.trim();
    }
  });
};

const isBrowserContinuation = (url: URL): boolean =>
  (url.protocol === "https:" || url.protocol === "http:")
  && url.origin !== URL.parse(process.env.OAUTH_ISSUER ?? "")?.origin;

const getHostedAuthOrigin = (value: string | undefined): URL | null => {
  const url = URL.parse(value ?? "");
  return url !== null && url.origin === value && url.protocol === "https:"
    && url.port === "" && url.hostname.startsWith("auth.") ? url : null;
};

const getNentafBrowserLogin = (request: Request, returnUrl: URL, savedLocale: SupportedLocale | null): URL | null => {
  const nentafAuth = getHostedAuthOrigin(process.env.NENTAF_BROWSER_LOGIN_ORIGIN);
  if (nentafAuth === null || request.method !== "GET") return null;

  const legacyAuth = getHostedAuthOrigin(process.env.OAUTH_ISSUER);
  const requestUrl = new URL(request.url);
  if (legacyAuth === null || requestUrl.host !== legacyAuth.host || legacyAuth.host === nentafAuth.host) return null;
  if (returnUrl.protocol !== "https:" || returnUrl.username !== "" || returnUrl.password !== "") return null;

  const legacyDomain = legacyAuth.hostname.slice("auth.".length);
  const browserHost = ["app", "admin"].find((label) => returnUrl.origin === `https://${label}.${legacyDomain}`);
  if (browserHost === undefined) return null;

  const continuation = new URL(returnUrl);
  continuation.hostname = `${browserHost}.${nentafAuth.hostname.slice("auth.".length)}`;
  const login = new URL("/login", nentafAuth);
  login.searchParams.set("redirect_uri", continuation.href);
  const lang = requestUrl.searchParams.get("lang");
  if (lang !== null && parseSupportedLocale(lang) !== null) login.searchParams.set("lang", lang);
  else if (savedLocale !== null && parseSupportedLocale(returnUrl.searchParams.get("locale")) === null) {
    login.searchParams.set("display_lang", LOCALE_REGISTRY[savedLocale].tag);
  }
  if (requestUrl.searchParams.get(CARRY_LOCALE_QUERY_PARAM) === "1") {
    login.searchParams.set(CARRY_LOCALE_QUERY_PARAM, "1");
  }
  return getRawQueryByteLength(login.href) <= MAX_OAUTH_LOGIN_QUERY_BYTES ? login : null;
};

export const createLoginPageApp = (dependencies: LoginPageDependencies): Hono => {
  const app = new Hono();

  app.get("/login", async (c) => {
    c.header("Cache-Control", "no-store");
    if (getRawQueryByteLength(c.req.url) > MAX_OAUTH_LOGIN_QUERY_BYTES) {
      return c.text(`Login query must not exceed ${MAX_OAUTH_LOGIN_QUERY_BYTES} UTF-8 bytes`, 400);
    }
    const redirectUri = c.req.query("redirect_uri") ?? "";

    if (redirectUri === "") {
      return c.text("Missing redirect_uri parameter", 400);
    }

    const returnUrl = URL.parse(redirectUri);
    if (returnUrl === null || !getAllowedOrigins().includes(returnUrl.origin)) {
      return c.text("Invalid redirect_uri", 400);
    }

    const browserContinuation = isBrowserContinuation(returnUrl);
    const freshLogin = browserContinuation && requiresFreshBrowserLogin(returnUrl);
    const continuationLocale = browserContinuation ? parseSupportedLocale(returnUrl.searchParams.get("locale")) : null;
    const requestedLocale = parseSupportedLocale(c.req.query("lang"));
    const carryLocale = browserContinuation
      && (requestedLocale !== null || continuationLocale !== null || c.req.query(CARRY_LOCALE_QUERY_PARAM) === "1");
    const appLocale = parseSupportedLocale(getCookie(c, APP_LOCALE_COOKIE));
    const authLocale = parseSupportedLocale(getCookie(c, AUTH_LOCALE_COOKIE));
    const savedLocale = browserContinuation ? appLocale ?? authLocale : authLocale ?? appLocale;
    if (!freshLogin) {
      const nentafLogin = getNentafBrowserLogin(c.req.raw, returnUrl, savedLocale);
      if (nentafLogin !== null) return c.redirect(nentafLogin.href, 302);
    }

    const displayLocale = browserContinuation ? parseSupportedLocale(c.req.query("display_lang")) : null;
    const locale = requestedLocale ?? continuationLocale ?? displayLocale ?? savedLocale ?? matchAcceptLanguage(c.req.header("accept-language"));

    // The OAuth authorize continuation carries the original client's parameters.
    let continuation = redirectUri;
    if (carryLocale && continuationLocale !== locale) {
      returnUrl.searchParams.set("locale", LOCALE_REGISTRY[locale].tag);
      continuation = returnUrl.toString();
    }

    if (!freshLogin && await dependencies.resolveBrowserSession(c) !== null) {
      return c.redirect(continuation, 302);
    }

    const domain = process.env.COOKIE_DOMAIN ?? "";
    const websiteUrl = domain.startsWith(".")
      ? `https://${domain.slice(1)}`
      : `https://${domain}`;
    return c.html(renderLoginPage(locale, continuation, websiteUrl, domain));
  });

  return app;
};

export default createLoginPageApp(defaultDependencies);
