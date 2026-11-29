import assert from "node:assert/strict";
import test from "node:test";
import { MAX_OAUTH_LOGIN_QUERY_BYTES } from "@expense-budget-tracker/agent-shared";
import { SUPPORTED_LOCALES } from "@expense-budget-tracker/agent-shared/locales";
import { createLoginPageApp } from "./loginPage.js";
import { clearBrowserSessionCookies } from "../server/oauth/session.js";

test("login clears an invalid non-empty session instead of redirecting in a loop", async (): Promise<void> => {
  const previousAllowedRedirects = process.env.ALLOWED_REDIRECT_URIS;
  const previousIssuer = process.env.OAUTH_ISSUER;
  const previousCookieDomain = process.env.COOKIE_DOMAIN;
  process.env.ALLOWED_REDIRECT_URIS = "https://app.example.com";
  process.env.OAUTH_ISSUER = "https://auth.example.com";
  process.env.COOKIE_DOMAIN = ".example.com";
  const app = createLoginPageApp({
    resolveBrowserSession: async (c) => {
      clearBrowserSessionCookies(c);
      return null;
    },
  });

  try {
    const redirectUri = "https://auth.example.com/oauth/authorize?client_id=client-1";
    const response = await app.request(`/login?redirect_uri=${encodeURIComponent(redirectUri)}`, {
      headers: { Cookie: "session=expired-session" },
    });
    assert.equal(response.status, 200);
    const cookies = response.headers.getSetCookie().join("\n");
    assert.match(cookies, /session=;/u);
    assert.match(cookies, /refresh=;/u);
    assert.match(cookies, /logged_in=;/u);
    assert.doesNotMatch(cookies, /locale=/u);

    const fixedQuery = `redirect_uri=${encodeURIComponent(redirectUri)}&padding=`;
    const exactQuery = `${fixedQuery}${"x".repeat(MAX_OAUTH_LOGIN_QUERY_BYTES - fixedQuery.length)}`;
    const exactBoundary = await app.request(`/login?${exactQuery}`);
    assert.equal(exactBoundary.status, 200);

    const oversized = await app.request(`/login?${exactQuery}x`);
    assert.equal(oversized.status, 400);
    assert.equal(
      await oversized.text(),
      `Login query must not exceed ${MAX_OAUTH_LOGIN_QUERY_BYTES} UTF-8 bytes`,
    );
  } finally {
    if (previousAllowedRedirects === undefined) delete process.env.ALLOWED_REDIRECT_URIS;
    else process.env.ALLOWED_REDIRECT_URIS = previousAllowedRedirects;
    if (previousIssuer === undefined) delete process.env.OAUTH_ISSUER;
    else process.env.OAUTH_ISSUER = previousIssuer;
    if (previousCookieDomain === undefined) delete process.env.COOKIE_DOMAIN;
    else process.env.COOKIE_DOMAIN = previousCookieDomain;
  }
});

test("login renders supported locale and picker values without remembering a URL hint", async (t): Promise<void> => {
  const previousAllowedRedirects = process.env.ALLOWED_REDIRECT_URIS;
  process.env.ALLOWED_REDIRECT_URIS = "https://app.example.com";
  t.after(() => {
    if (previousAllowedRedirects === undefined) delete process.env.ALLOWED_REDIRECT_URIS;
    else process.env.ALLOWED_REDIRECT_URIS = previousAllowedRedirects;
  });

  const app = createLoginPageApp({ resolveBrowserSession: async () => null });
  const redirectUri = "https://app.example.com/budget?tag=a%2Bb#totals";
  const loginPath = "/login?redirect_uri=" + encodeURIComponent(redirectUri);

  for (const lang of ["zh", "ZH-hans"]) {
    const response = await app.request(`${loginPath}&lang=${lang}`, { headers: { "Accept-Language": "ar" } });
    assert.equal(response.status, 200);
    assert.deepEqual(response.headers.getSetCookie(), []);

    const html = await response.text();
    assert.match(html, /<html lang="zh-Hans" dir="ltr">/u);
    const picker = /<details class="login-lang" id="lang-picker">([\s\S]+?)<\/details>/u.exec(html)?.[1];
    assert.ok(picker);
    assert.match(picker, /<summary[^>]+aria-label="语言: 简体中文">\s*简体中文\s*<span[^>]+aria-hidden="true"/u);
    assert.match(picker, /<label[^>]+for="lang-search">搜索语言<\/label>/u);
    assert.match(picker, /<input[^>]+id="lang-search" type="search"[^>]+aria-controls="lang-list"/u);
    assert.match(picker, /<ul[^>]+id="lang-list"[^>]+aria-label="语言">/u);
    assert.match(picker, /<li data-locale="zh" aria-current="true"[^>]*><span[^>]*><bdi lang="zh-Hans" dir="ltr">简体中文 \(zh-Hans\)<\/bdi>/u);
    assert.match(picker, /<button[^>]+type="button" value="zh-Hant"><bdi lang="zh-Hant" dir="ltr">繁體中文 \(zh-Hant\)<\/bdi><\/button>/u);
    const pickerLocales = Array.from(picker.matchAll(/<li data-locale="([^"]+)"/gu), (match) => match[1]);
    assert.deepEqual(pickerLocales.slice(0, 3), ["en", "es", "zh"]);
    assert.deepEqual(pickerLocales.slice(3), SUPPORTED_LOCALES.filter((locale) => !["en", "es", "zh"].includes(locale)));
    assert.ok(html.includes('var redirectUri = "https://app.example.com/budget?tag=a%2Bb&locale=zh-Hans#totals";'));
    assert.match(html, /window\.location\.href = "\/login\?redirect_uri=" \+ encodeURIComponent\(redirectUri\) \+ "&lang=" \+ encodeURIComponent\(this\.value\);/u);
  }

  const response = await app.request(`${loginPath}&lang=es-MX`, {
    headers: { "Accept-Language": "ru;q=0, es;q=1.1, he-IL;q=0.8, ar;q=0.7" },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(response.headers.getSetCookie(), []);
  const html = await response.text();
  assert.match(html, /<html lang="he" dir="rtl">/u);
  assert.match(html, /"internal_server_error":"[^"]+/u);
});
