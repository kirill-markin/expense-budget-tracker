import assert from "node:assert/strict";
import test from "node:test";

import { getDemoLocalePreference, getInitialLocale, getLocaleFromRequest } from "./localeCookie";

test("Demo language preference resolves independently of the Settings preview", (): void => {
  const cases = [
    { cookies: "; locale=he; app_locale=ru; demo_locale=en", language: "uk", expected: "en" },
    { cookies: "; locale=fa; locale=he; app_locale=ru", language: "uk", expected: "he" },
    { cookies: "; app_locale=ru", language: "uk", expected: "ru" },
    { cookies: "", language: "uk", expected: "uk" },
    { cookies: "", language: "de-AT", expected: "de" },
    { cookies: "", language: "nl", expected: "en" },
  ];

  for (const { cookies, language, expected } of cases) {
    const headers = new Headers({
      cookie: `demo=true${cookies}`,
      "accept-language": language,
      "x-request-path": "/settings?locale=es",
    });
    assert.equal(getLocaleFromRequest(new Request("https://app.example.com/settings?locale=es", { headers })), "es");
    assert.equal(getDemoLocalePreference(headers), expected);
    assert.equal(getLocaleFromRequest(new Request("https://app.example.com/settings", { headers })), expected);
  }
});

test("first-use app locale resolves the continuation hint, saved choice, and browser in order", (): void => {
  const headers = new Headers({ "accept-language": "nl-NL, fr-CA;q=0.8, es;q=0.5" });
  assert.equal(getInitialLocale(headers, "/budget"), "fr");
  headers.set("cookie", "app_locale=pt-BR");
  assert.equal(getInitialLocale(headers, "/budget"), "pt-BR");
  assert.equal(getInitialLocale(headers, "/budget?locale=zh-Hant"), "zh-Hant");
});
