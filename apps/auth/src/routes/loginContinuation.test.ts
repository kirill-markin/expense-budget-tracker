import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { createAuthApp } from "../server/app.js";
import { createLoginPageApp } from "./loginPage.js";
import { createVerifyCodeApp } from "./verifyCode.js";

const appOrigin = "https://app.example.com";
const adminOrigin = "https://admin.example.com";
const oauthIssuer = "https://auth.example.com";
const nentafAuthOrigin = "https://auth.nentaf.example";

const configureRedirects = (t: TestContext, cutoverOrigin: string | undefined): void => {
  t.mock.property(process, "env", {
    ...process.env,
    ALLOWED_REDIRECT_URIS: `${appOrigin},${adminOrigin}`,
    OAUTH_ISSUER: oauthIssuer,
    NENTAF_BROWSER_LOGIN_ORIGIN: cutoverOrigin,
  });
};

const loginPath = (redirectUri: string): string => `/login?redirect_uri=${encodeURIComponent(redirectUri)}`;

const readContinuation = (html: string): string => {
  const encoded = /var redirectUri = ("[^\n]*");/u.exec(html)?.[1];
  assert.ok(encoded);
  return JSON.parse(encoded) as string;
};

test("login keeps each tab's selected locale in its app continuation", async (t): Promise<void> => {
  configureRedirects(t, undefined);
  const app = createLoginPageApp({ resolveBrowserSession: async () => null });
  const login = loginPath(`${appOrigin}/budget?month=2026-04&locale=he#spending`);
  const headers = { cookie: "locale=es; locale=ru; app_locale=uk; auth_locale=ar", "accept-language": "es" };
  const [first, second] = await Promise.all([
    app.request(`${login}&lang=ZH-hans`, { headers }),
    app.request(`${login}&lang=fa`, { headers }),
  ]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(first.headers.getSetCookie(), []);
  assert.deepEqual(second.headers.getSetCookie(), []);
  const firstHtml = await first.text();
  assert.match(firstHtml, /<html lang="zh-Hans" dir="ltr">/u);
  assert.equal(readContinuation(firstHtml), `${appOrigin}/budget?month=2026-04&locale=zh-Hans#spending`);
  assert.equal(readContinuation(await second.text()), `${appOrigin}/budget?month=2026-04&locale=fa#spending`);

  const unhintedAppLogin = `${loginPath(`${appOrigin}/budget`)}&carry_locale=1`;
  const later = await app.request(unhintedAppLogin, {
    headers: { cookie: "locale=he", "accept-language": "nl-NL, pt-BR;q=0.8, es;q=0.4" },
  });
  assert.deepEqual(later.headers.getSetCookie(), []);
  const laterHtml = await later.text();
  assert.match(laterHtml, /<html lang="pt-BR" dir="ltr">/u);
  assert.equal(readContinuation(laterHtml), `${appOrigin}/budget?locale=pt-BR`);

  const localizedEntry = await app.request(`${loginPath(`${appOrigin}/budget`)}&lang=fr`, {
    headers: { "accept-language": "pt-BR" },
  });
  assert.equal(readContinuation(await localizedEntry.text()), `${appOrigin}/budget?locale=fr`);

  const remembered = await app.request(unhintedAppLogin, {
    headers: { cookie: "auth_locale=ru; locale=he", "accept-language": "es" },
  });
  assert.equal(readContinuation(await remembered.text()), `${appOrigin}/budget?locale=ru`);

  const account = await app.request(unhintedAppLogin, {
    headers: { cookie: "app_locale=zh-Hant; auth_locale=ru", "accept-language": "es" },
  });
  assert.equal(readContinuation(await account.text()), `${appOrigin}/budget?locale=zh-Hant`);
});

test("login keeps the validated OAuth continuation byte-for-byte", async (t): Promise<void> => {
  configureRedirects(t, undefined);
  const app = createLoginPageApp({ resolveBrowserSession: async () => null });
  const oauthReturn = `${oauthIssuer}/oauth/authorize?client_id=client-1&state=a%2bb%20c&locale=ar`;
  const login = await app.request(`${loginPath(oauthReturn)}&lang=he&carry_locale=1`);
  assert.equal(login.status, 200);
  const html = await login.text();
  assert.match(html, /<html lang="he" dir="rtl">/u);
  assert.equal(readContinuation(html), oauthReturn);
  assert.deepEqual(login.headers.getSetCookie(), []);
  assert.match(html, /document\.cookie = "auth_locale=" \+ encodeURIComponent\(this\.value\) \+ "; Path=\/; Max-Age=31536000; Secure; SameSite=Lax";/u);

  const remembered = await app.request(loginPath(oauthReturn), {
    headers: { cookie: "auth_locale=he; app_locale=ru; locale=ar", "accept-language": "en" },
  });
  assert.equal(remembered.status, 200);
  const rememberedHtml = await remembered.text();
  assert.match(rememberedHtml, /<html lang="he" dir="rtl">/u);
  assert.equal(readContinuation(rememberedHtml), oauthReturn);

  const adminReturn = `${adminOrigin}/reports?search=some%20text`;
  const admin = await app.request(loginPath(adminReturn), { headers: { "accept-language": "he" } });
  assert.equal(admin.status, 200);
  const adminHtml = await admin.text();
  assert.match(adminHtml, /<html lang="he" dir="rtl">/u);
  assert.equal(readContinuation(adminHtml), adminReturn);

  const external = await app.request(`${loginPath("https://app.example.com.other/budget")}&lang=he`);
  assert.equal(external.status, 400);
});

test("legacy app and admin login move to Nentaf only with the configured cutover target", async (t): Promise<void> => {
  configureRedirects(t, undefined);
  const app = createLoginPageApp({ resolveBrowserSession: async () => null });
  const continuation = "/reports/budget?tag=a%2bb%20c&tag=d&locale=he#totals";

  for (const [legacyOrigin, nentafOrigin] of [
    [appOrigin, "https://app.nentaf.example"],
    [adminOrigin, "https://admin.nentaf.example"],
  ]) {
    const login = `${oauthIssuer}${loginPath(`${legacyOrigin}${continuation}`)}`;
    delete process.env.NENTAF_BROWSER_LOGIN_ORIGIN;
    const disabled = await app.request(login);
    assert.equal(disabled.status, 200);
    assert.equal(readContinuation(await disabled.text()), `${legacyOrigin}${continuation}`);

    process.env.NENTAF_BROWSER_LOGIN_ORIGIN = nentafAuthOrigin;
    const enabled = await app.request(`${login}&lang=ZH-hans&carry_locale=1&unrelated=ignored`);
    assert.equal(enabled.status, 302);
    assert.equal(enabled.headers.get("cache-control"), "no-store");
    assert.deepEqual(enabled.headers.getSetCookie(), []);
    const location = new URL(enabled.headers.get("location")!);
    assert.equal(`${location.origin}${location.pathname}`, `${nentafAuthOrigin}/login`);
    assert.deepEqual([...location.searchParams], [
      ["redirect_uri", `${nentafOrigin}${continuation}`],
      ["lang", "ZH-hans"],
      ["carry_locale", "1"],
    ]);

    const ignoredHints = await app.request(`${login}&lang=not-a-locale&carry_locale=0`);
    assert.deepEqual([...new URL(ignoredHints.headers.get("location")!).searchParams], [
      ["redirect_uri", `${nentafOrigin}${continuation}`],
    ]);
  }
});

test("cutover keeps legacy OAuth continuations and in-flight browser OTP on legacy auth", async (t): Promise<void> => {
  configureRedirects(t, nentafAuthOrigin);
  const loginPage = createLoginPageApp({ resolveBrowserSession: async () => null });
  const verifyCode = createVerifyCodeApp({
    lookupBrowserOtpChallenge: async (token) => {
      assert.equal(token, "legacy-otp");
      return { status: "active", email: "fixture@example.com", cognitoSession: "legacy-session", csrfToken: "csrf" };
    },
    verifyEmailOtp: async () => ({ idToken: "id", accessToken: "access", refreshToken: "refresh", expiresIn: 60, clientId: "fixture" }),
    issueBrowserSession: async (c) => {
      assert.equal(new URL(c.req.url).origin, oauthIssuer);
      return true;
    },
    recordBrowserOtpChallengeFailure: async () => assert.fail("Expected OTP verification to succeed"),
    markBrowserOtpChallengeUsed: async () => {},
    now: Date.now,
  });
  const app = createAuthApp({ routes: [loginPage, verifyCode], log: () => {} });
  const authorize = `${oauthIssuer}/oauth/authorize?state=a%2bb%20c&resource=https%3A%2F%2Fmcp.example.com%2Fmcp`;
  const oauth = await app.request(`${oauthIssuer}${loginPath(authorize)}&lang=he&carry_locale=1`);
  assert.equal(oauth.status, 200);
  assert.equal(readContinuation(await oauth.text()), authorize);

  const post = await app.request(`${oauthIssuer}/api/verify-code`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: "otp_session=legacy-otp", "sec-fetch-site": "same-origin" },
    body: JSON.stringify({ code: "12345678", csrfToken: "csrf" }),
  });
  assert.equal(post.status, 200);
  assert.equal(post.headers.get("location"), null);
  assert.deepEqual(await post.json(), { ok: true });

  const browserLogin = loginPath(`${appOrigin}/budget`);
  assert.equal((await app.request(`${oauthIssuer}${browserLogin}`, { method: "HEAD" })).status, 200);
  assert.equal((await app.request(`${nentafAuthOrigin}${browserLogin}`, {
    headers: { "x-forwarded-host": new URL(oauthIssuer).host },
  })).status, 200);
  for (const returnUrl of [
    "https://app.example.com.other/budget",
    "https://app.example.com@outside.example/budget",
    "https://app.example.com:444/budget",
    "http://app.example.com/budget",
  ]) {
    const disallowed = await app.request(`${oauthIssuer}${loginPath(returnUrl)}`);
    assert.equal(disallowed.status, 400, returnUrl);
    assert.equal(disallowed.headers.get("location"), null);
  }
});

test("logout and deletion sign-in show fresh OTP on the account domain during cutover", async (t): Promise<void> => {
  configureRedirects(t, nentafAuthOrigin);
  const resolveBrowserSession = t.mock.fn(async () => ({ userId: "existing-session", email: "other@example.com" }));
  const auth = createLoginPageApp({ resolveBrowserSession });
  for (const [authOrigin, accountOrigin] of [
    [oauthIssuer, appOrigin],
    [nentafAuthOrigin, "https://app.nentaf.example"],
  ]) {
    process.env.OAUTH_ISSUER = authOrigin;
    process.env.ALLOWED_REDIRECT_URIS = accountOrigin;
    const headers = { cookie: "session=an-existing-session; app_locale=ru" };
    for (const path of ["/?signed-out=1", "/settings?delete-account=1"]) {
      const initial = await auth.request(`${authOrigin}${loginPath(accountOrigin + path)}&carry_locale=1`, { headers });
      assert.equal(initial.status, 200);
      assert.equal(initial.headers.get("cache-control"), "no-store");
      assert.equal(initial.headers.get("location"), null);
      const html = await initial.text();
      assert.match(html, /id="login-otp"/u);
      const continuation = readContinuation(html);
      assert.equal(continuation, `${accountOrigin}${path}&locale=ru`);

      const changeLanguage = await auth.request(`${authOrigin}${loginPath(continuation)}&lang=he`, { headers });
      assert.equal(changeLanguage.status, 200);
      assert.equal(readContinuation(await changeLanguage.text()), `${accountOrigin}${path}&locale=he`);
    }
    const unrelated = await auth.request(`${authOrigin}${loginPath(`${accountOrigin}/budget?signed-out=1&delete-account=1`)}`);
    assert.equal(unrelated.status, 302);
    const wrongDomain = authOrigin === oauthIssuer ? "https://app.nentaf.example" : appOrigin;
    const untrusted = await auth.request(`${authOrigin}${loginPath(`${wrongDomain}/settings?delete-account=1`)}`);
    assert.equal(untrusted.status, 400);
  }
  assert.equal(resolveBrowserSession.mock.callCount(), 1);
});

test("cutover preserves the saved login language and the existing locale carry policy", async (t): Promise<void> => {
  configureRedirects(t, nentafAuthOrigin);
  const browser = createLoginPageApp({ resolveBrowserSession: async () => null });
  const signedIn = createLoginPageApp({
    resolveBrowserSession: async () => ({ userId: "fixture", email: "fixture@example.com" }),
  });
  const nentafAppOrigin = "https://app.nentaf.example";
  const returnPath = "/budget?tag=a%2Fb&tag=c#spending";
  const headers = { "accept-language": "en" };
  const legacy = await Promise.all(["", "&carry_locale=1"].map((carry) =>
    browser.request(`${oauthIssuer}${loginPath(`${appOrigin}${returnPath}`)}${carry}`, {
      headers: { ...headers, cookie: "auth_locale=ru" },
    })
  ));

  process.env.ALLOWED_REDIRECT_URIS = nentafAppOrigin;
  process.env.OAUTH_ISSUER = nentafAuthOrigin;
  for (const [index, redirect] of legacy.entries()) {
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get("cache-control"), "no-store");
    const location = redirect.headers.get("location");
    assert.ok(location);
    const login = await browser.request(location, { headers });
    assert.equal(login.status, 200);
    assert.equal(login.headers.get("cache-control"), "no-store");
    const html = await login.text();
    assert.match(html, /<html lang="ru" dir="ltr">/u);
    const continuation = new URL(`${nentafAppOrigin}${returnPath}`);
    if (index === 1) continuation.searchParams.set("locale", "ru");
    assert.equal(readContinuation(html), continuation.href);

    const existingSession = await signedIn.request(location, { headers });
    assert.equal(existingSession.status, 302);
    assert.equal(existingSession.headers.get("cache-control"), "no-store");
    assert.equal(existingSession.headers.get("location"), continuation.href);
  }
});
