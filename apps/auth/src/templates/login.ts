import {
  AUTH_LOCALE_COOKIE,
  COMPACT_LOCALE_PICKER_LIMIT,
  createLocalePickerOptions,
  LOCALE_REGISTRY,
  SUPPORTED_LOCALES,
  type SupportedLocale,
} from "@expense-budget-tracker/agent-shared/locales";
import type { SentryConfig } from "@expense-budget-tracker/sentry-policy";

import { getLoginFeedback } from "../i18n/browserErrors.js";
import { t } from "../i18n/translations.js";
import { escapeHtml } from "./escapeHtml.js";

const serializeScriptValue = (value: string | Readonly<Record<string, string>> | null): string =>
  JSON.stringify(value).replace(/</gu, "\\u003c");

export const LOGIN_SENTRY_ASSET_PATH = "/assets/login-sentry.mjs";

const firstLoginLocales: ReadonlyArray<SupportedLocale> = ["en", "es", "zh"];
const loginLocales: ReadonlyArray<SupportedLocale> = [
  ...firstLoginLocales,
  ...SUPPORTED_LOCALES.filter((locale) => !firstLoginLocales.includes(locale)),
];
const loginLocaleOptions = createLocalePickerOptions(loginLocales, LOCALE_REGISTRY);
const hasLocaleSearch = loginLocaleOptions.length > COMPACT_LOCALE_PICKER_LIMIT;

export const renderLoginPage = (
  locale: SupportedLocale,
  redirectUri: string,
  websiteUrl: string,
  cookieDomain: string,
  browserSentry: SentryConfig | undefined,
): string => {
  const { tag: lang, direction: dir, label: currentLanguage } = LOCALE_REGISTRY[locale];
  const languageLabel = t(locale, "language");

  return `<!DOCTYPE html>
<html lang="${lang}" dir="${dir}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <title>${escapeHtml(t(locale, "title"))}</title>
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='512' height='512' viewBox='0 0 512 512'%3E%3Crect width='512' height='512' rx='96' fill='%23232323'/%3E%3Cpath d='M256 80v352' stroke='%23fff' stroke-width='40' stroke-linecap='round'/%3E%3Cpath d='M336 176c0-44-36-72-80-72s-80 28-80 72c0 48 40 64 80 80s80 32 80 80c0 44-36 72-80 72s-80-28-80-72' stroke='%23fff' stroke-width='40' stroke-linecap='round' stroke-linejoin='round' fill='none'/%3E%3C/svg%3E">
  <style>
    :root {
      --bg: #ffffff;
      --panel: #ffffff;
      --panel-border: #232323;
      --text: #000000;
      --muted: #898989;
      --accent: #232323;
      --danger: #c0392b;
      color-scheme: light dark;
    }

    /* The web app's dark tokens (apps/web/src/app/styles/tokens.css). */
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #000000;
        --panel: #000000;
        --panel-border: #737373;
        --text: #f2f2f2;
        --muted: #aaaaaa;
        --accent: #e0e0e0;
        --danger: #ff8a80;
      }
    }

    * { box-sizing: border-box; }
    *:focus { outline: none; }

    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
    }

    body {
      background: var(--bg);
      color: var(--text);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      display: flex;
      align-items: center;
      justify-content: center;
    }

    .login-page {
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      padding: 16px;
      width: 100%;
    }

    .login-card {
      width: 100%;
      max-width: 360px;
      border: 1px solid var(--panel-border);
      padding: 32px 28px;
      background: var(--panel);
    }

    .login-title {
      margin: 0 0 24px;
      font-size: 20px;
      font-weight: 650;
      letter-spacing: 0.2px;
    }

    .login-label {
      display: block;
      margin-bottom: 6px;
      font-size: 13px;
      color: var(--muted);
    }

    .login-input {
      display: block;
      width: 100%;
      padding: 8px 10px;
      margin-bottom: 16px;
      border: 1px solid var(--panel-border);
      background: var(--bg);
      color: var(--text);
      font-family: inherit;
      font-size: 14px;
    }

    .login-input:focus {
      border-color: var(--text);
    }

    .login-btn {
      display: block;
      width: 100%;
      padding: 10px;
      border: 1px solid var(--panel-border);
      background: var(--accent);
      color: var(--bg);
      font-family: inherit;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
    }

    .login-btn:hover {
      opacity: 0.85;
    }

    .login-btn:disabled {
      opacity: 0.5;
      cursor: default;
    }

    .login-error {
      color: var(--danger);
      font-size: 13px;
      margin-bottom: 12px;
    }

    .login-hint {
      color: var(--muted);
      font-size: 13px;
      margin: 0 0 16px;
    }

    .login-lang {
      position: relative;
      margin-block-end: 16px;
    }

    .login-lang-trigger {
      display: flex;
      align-items: center;
      gap: 10px;
      inline-size: fit-content;
      max-inline-size: 100%;
      min-block-size: 32px;
      margin-inline-start: auto;
      padding-block: 4px;
      padding-inline: 12px;
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--panel-border);
      font-size: 12px;
      cursor: pointer;
      list-style: none;
    }

    .login-lang-trigger::-webkit-details-marker {
      display: none;
    }

    .login-lang[open] .login-lang-chevron {
      transform: rotate(180deg);
    }

    .login-lang-trigger:focus-visible,
    .login-lang-menu input:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }

    .login-lang-menu {
      position: absolute;
      inset-block-start: calc(100% + 4px);
      inset-inline-end: 0;
      z-index: 1;
      inline-size: min(100%, 19rem);
      padding: 8px;
      border: 1px solid var(--panel-border);
      background: var(--panel);
    }

    .login-lang-menu .login-input {
      margin-block-end: 6px;
    }

    .login-lang-menu .login-label,
    .login-lang-search-status {
      color: var(--text);
      font-size: 13px;
    }

    .login-lang-options {
      margin: 0;
      padding: 0;
      max-block-size: min(17rem, 42vh);
      overflow-y: auto;
      overscroll-behavior: contain;
      list-style: none;
    }

    .login-lang-option {
      display: block;
      inline-size: 100%;
      min-block-size: 36px;
      padding: 8px;
      border: 0;
      background: var(--bg);
      color: var(--text);
      font: inherit;
      font-size: 13px;
      text-align: start;
    }

    .login-lang-options [aria-current="true"] .login-lang-option {
      font-weight: 650;
    }

    button.login-lang-option {
      cursor: pointer;
    }

    button.login-lang-option:hover,
    button.login-lang-option:focus-visible {
      background: var(--accent);
      color: var(--bg);
    }

    .hidden { display: none; }

    .login-header {
      position: fixed;
      top: 0;
      inset-inline-start: 0;
      inset-inline-end: 0;
      padding: 12px 16px;
      z-index: 10;
    }

    .login-header a {
      color: var(--text);
      text-decoration: none;
      font-size: 14px;
      font-weight: 600;
    }

    .login-header a:hover {
      opacity: 0.7;
    }

    @media (max-width: 768px) {
      .login-page { padding: 0; }
      .login-card {
        border: none;
        max-width: none;
        padding: 32px 16px;
        min-height: 100vh;
        display: flex;
        flex-direction: column;
        justify-content: center;
      }
    }
  </style>
</head>
<body>
  <div class="login-page">
    <header class="login-header">
      <a href="${escapeHtml(websiteUrl)}" lang="en" dir="ltr">Nentaf: Expense budget tracker</a>
    </header>
    <div class="login-card">
      <details class="login-lang" id="lang-picker">
        <summary class="login-lang-trigger" id="lang-trigger" aria-label="${escapeHtml(`${languageLabel}: ${currentLanguage}`)}">
          ${escapeHtml(currentLanguage)}
          <span class="login-lang-chevron" aria-hidden="true">▾</span>
        </summary>
        <div class="login-lang-menu">
          ${hasLocaleSearch ? `<label class="login-label" for="lang-search">${escapeHtml(t(locale, "languageSearch"))}</label>
          <input class="login-input" id="lang-search" type="search" autocomplete="off" dir="auto" aria-controls="lang-list">
          <div id="lang-search-status" class="login-lang-search-status" role="status"></div>` : ""}
          <ul class="login-lang-options" id="lang-list" role="list" aria-label="${escapeHtml(languageLabel)}">
            ${loginLocaleOptions.map(({ id, tag, direction, label, searchText }) => {
              const searchAttribute = hasLocaleSearch ? ` data-locale-search="${escapeHtml(searchText)}"` : "";
              const optionLabel = `<bdi lang="${escapeHtml(tag)}" dir="${direction}">${escapeHtml(label)}</bdi>`;
              const option = id === locale
                ? `<span class="login-lang-option">${optionLabel}</span>`
                : `<button class="login-lang-option" type="button" value="${escapeHtml(id)}">${optionLabel}</button>`;
              return `<li data-locale="${escapeHtml(id)}"${id === locale ? ' aria-current="true"' : ""}${searchAttribute}>${option}</li>`;
            }).join("\n            ")}
          </ul>
        </div>
      </details>
      <h1 class="login-title">${escapeHtml(t(locale, "title"))}</h1>

      <div id="step-email">
        <label class="login-label" for="login-email">${escapeHtml(t(locale, "email"))}</label>
        <input id="login-email" class="login-input" type="email" autocomplete="email" autofocus>
        <div id="email-error" class="login-error hidden"></div>
        <button id="send-btn" class="login-btn" type="button">${escapeHtml(t(locale, "sendCode"))}</button>
      </div>

      <div id="step-otp" class="hidden">
        <p class="login-hint">${escapeHtml(t(locale, "checkEmail"))}</p>
        <label class="login-label" for="login-otp">${escapeHtml(t(locale, "otp"))}</label>
        <input id="login-otp" class="login-input" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="8">
        <div id="otp-error" class="login-error hidden"></div>
        <button id="verify-btn" class="login-btn" type="button">${escapeHtml(t(locale, "verify"))}</button>
      </div>
    </div>
  </div>

  <script>
    (function() {
      var redirectUri = ${serializeScriptValue(redirectUri)};
      var timezoneCookieDomain = ${serializeScriptValue(cookieDomain)};

      var localePicker = document.getElementById("lang-picker");
      var localeTrigger = document.getElementById("lang-trigger");
      var localeList = document.getElementById("lang-list");

      localeList.querySelectorAll("button").forEach(function(option) {
        option.addEventListener("click", function() {
          document.cookie = "${AUTH_LOCALE_COOKIE}=" + encodeURIComponent(this.value) + "; Path=/; Max-Age=31536000; Secure; SameSite=Lax";
          window.location.href = "/login?redirect_uri=" + encodeURIComponent(redirectUri) + "&lang=" + encodeURIComponent(this.value);
        });
      });

      function dismissLocalePicker(event) {
        if (localePicker.open && !localePicker.contains(event.target)) {
          localePicker.open = false;
        }
      }

      document.addEventListener("click", dismissLocalePicker);
      document.addEventListener("focusin", dismissLocalePicker);
      localePicker.addEventListener("keydown", function(event) {
        if (event.key !== "Escape" || event.isComposing || !localePicker.open) return;
        event.preventDefault();
        localePicker.open = false;
        localeTrigger.focus();
      });

      var csrfToken = "";
      var sendingLabel = ${serializeScriptValue(t(locale, "sending"))};
      var sendCodeLabel = ${serializeScriptValue(t(locale, "sendCode"))};
      var verifyingLabel = ${serializeScriptValue(t(locale, "verifying"))};
      var verifyLabel = ${serializeScriptValue(t(locale, "verify"))};
      var feedback = ${serializeScriptValue(getLoginFeedback(locale))};
      var browserSentry = ${serializeScriptValue(browserSentry ?? null)};

      var emailInput = document.getElementById("login-email");
      var otpInput = document.getElementById("login-otp");
      var sendBtn = document.getElementById("send-btn");
      var verifyBtn = document.getElementById("verify-btn");
      var stepEmail = document.getElementById("step-email");
      var stepOtp = document.getElementById("step-otp");
      var emailError = document.getElementById("email-error");
      var otpError = document.getElementById("otp-error");

      function showError(el, msg) {
        el.textContent = msg;
        el.classList.remove("hidden");
      }

      function showRequestError(el, data, status) {
        var code = data && data.errorCode;
        if (typeof code === "string" && Object.hasOwn(feedback, code)) {
          showError(el, feedback[code]);
          return;
        }

        var serverMessage = data && typeof data.error === "string" ? data.error : "";
        showError(el, serverMessage || feedback.httpError.replace("{status}", String(status)));
      }

      function hideError(el) {
        el.classList.add("hidden");
        el.textContent = "";
      }

      function reportLoginFailure(operation, description, cause, status) {
        if (!browserSentry) return;
        var error = new Error(description, { cause: cause });
        void import(${serializeScriptValue(LOGIN_SENTRY_ASSET_PATH)}).then(function(sentry) {
          sentry.captureLoginFailure(browserSentry, operation, error, status);
        }).catch(function() {
          // Reporting must preserve the outcome of the login request.
        });
      }

      async function requestLogin(operation, body) {
        var response;
        try {
          response = await fetch("/api/" + operation, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "same-origin",
            body: JSON.stringify(body),
          });
        } catch (error) {
          reportLoginFailure(operation, "Login request failed before a response was received.", error, undefined);
          throw error;
        }

        try {
          return { response: response, data: await response.json() };
        } catch (error) {
          var description = error instanceof SyntaxError
            ? "Login response was not valid JSON."
            : "Login response body could not be read.";
          reportLoginFailure(operation, description, error, response.status);
          throw error;
        }
      }

      function isSendCodeSuccess(data) {
        return data?.ok === true && (
          (typeof data.csrfToken === "string" && data.csrfToken.length > 0) ||
          // The demo endpoint issues a browser session instead of an OTP challenge.
          (typeof data.idToken === "string" && typeof data.refreshToken === "string" && Number.isFinite(data.expiresIn))
        );
      }

      otpInput.addEventListener("input", function() {
        otpInput.value = otpInput.value.replace(/\\D/g, "").slice(0, 8);
      });

      emailInput.addEventListener("keydown", function(e) {
        if (e.key === "Enter") sendBtn.click();
      });

      otpInput.addEventListener("keydown", function(e) {
        if (e.key === "Enter") verifyBtn.click();
      });

      sendBtn.addEventListener("click", function() {
        var email = emailInput.value.trim();
        if (!email) return;

        hideError(emailError);
        sendBtn.disabled = true;
        sendBtn.textContent = sendingLabel;

        requestLogin("send-code", { email: email, locale: ${serializeScriptValue(locale)} })
          .then(function(result) {
            var data = result.data;
            var response = result.response;
            if (!response.ok) {
              showRequestError(emailError, data, response.status);
              return;
            }
            if (!isSendCodeSuccess(data)) {
              reportLoginFailure("send-code", "Login response did not match the success contract.", undefined, response.status);
              showError(emailError, feedback.send_code_failed);
              return;
            }
            csrfToken = data.csrfToken || "";
            stepEmail.classList.add("hidden");
            stepOtp.classList.remove("hidden");
            otpInput.focus();
          })
          .catch(function() {
            showError(emailError, feedback.send_code_failed);
          })
          .finally(function() {
            sendBtn.disabled = false;
            sendBtn.textContent = sendCodeLabel;
          });
      });

      verifyBtn.addEventListener("click", function() {
        var code = otpInput.value.trim();
        if (code.length !== 8) return;

        hideError(otpError);
        verifyBtn.disabled = true;
        verifyBtn.textContent = verifyingLabel;

        requestLogin("verify-code", { code: code, csrfToken: csrfToken })
          .then(function(result) {
            var data = result.data;
            var response = result.response;
            if (!response.ok) {
              showRequestError(otpError, data, response.status);
              return;
            }
            if (data?.ok !== true) {
              reportLoginFailure("verify-code", "Login response did not match the success contract.", undefined, response.status);
              showError(otpError, feedback.verify_code_failed);
              return;
            }
            var browserTimezone = "";
            try {
              browserTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
            } catch {
              browserTimezone = "";
            }
            if (browserTimezone) {
              var cookieParts = [
                "browser_timezone=" + encodeURIComponent(browserTimezone),
                "Path=/",
                "Max-Age=86400",
                "Secure",
                "SameSite=Lax"
              ];
              if (timezoneCookieDomain) {
                cookieParts.push("Domain=" + timezoneCookieDomain);
              }
              document.cookie = cookieParts.join("; ");
            }
            window.location.href = redirectUri;
          })
          .catch(function() {
            showError(otpError, feedback.verify_code_failed);
          })
          .finally(function() {
            verifyBtn.disabled = false;
            verifyBtn.textContent = verifyLabel;
          });
      });
    })();
  </script>
  ${hasLocaleSearch ? `<script>
    (function() {
      var search = document.getElementById("lang-search");
      var status = document.getElementById("lang-search-status");
      var options = document.querySelectorAll("#lang-list [data-locale-search]");
      var noMatchesLabel = ${serializeScriptValue(t(locale, "noLanguageMatches"))};

      search.addEventListener("input", function() {
        var query = search.value.trim().normalize("NFKC").toLowerCase();
        var hasMatches = false;
        options.forEach(function(option) {
          var matches = option.dataset.localeSearch.includes(query);
          hasMatches = hasMatches || matches;
          option.hidden = !matches && !option.hasAttribute("aria-current");
        });
        var message = hasMatches ? "" : noMatchesLabel;
        if (status.textContent !== message) status.textContent = message;
      });
    })();
  </script>` : ""}
</body>
</html>`;
};
