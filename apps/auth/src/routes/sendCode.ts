/**
 * Email OTP initiation endpoint. Accepts an email address, calls Cognito
 * InitiateAuth with EMAIL_OTP challenge, and stores a short-lived opaque
 * browser challenge handle in a cookie after shared app-level anti-abuse
 * checks pass.
 *
 * Auto-creates the Cognito account if the user doesn't exist yet.
 *
 * A random delay (200–800 ms) is added before responding to equalise timing
 * between new and existing users, preventing email-existence enumeration.
 *
 * Security: opaque challenge cookie + CSRF token + 3-min TTL.
 */
import { randomBytes, randomInt } from "node:crypto";
import { Hono, type Context } from "hono";
import { setCookie } from "hono/cookie";
import { readBrowserCognitoClients } from "@expense-budget-tracker/agent-shared/browser-cognito-clients";
import { parseSupportedLocale, type SupportedLocale } from "@expense-budget-tracker/agent-shared/locales";
import { browserError } from "../i18n/browserErrors.js";
import { createBrowserOtpChallenge } from "../server/otp/otpChallengeStore.js";
import { getClientIp } from "../server/clientIp.js";
import { initiateBrowserEmailOtp, isCognitoOtpRateLimit, isCognitoOtpSendRejection, signInWithPassword, type TokenResult } from "../server/cognitoAuth.js";
import { getDemoEmailPassword } from "../server/demoEmailAccess.js";
import { log, maskEmail, reportAuthError } from "../server/logger.js";
import { issueBrowserSession } from "../server/oauth/session.js";
import { checkAndRecordOtpSendDecision, type OtpSendDecision } from "../server/otp/otpRateLimit.js";
import { hasUndeliverableReservedDomain } from "../server/reservedEmailDomains.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const JITTER_MIN_MS = 200;
const JITTER_MAX_MS = 800;
const jitterDelay = (): Promise<void> =>
  new Promise((resolve) => {
    const ms = randomInt(JITTER_MIN_MS, JITTER_MAX_MS);
    setTimeout(resolve, ms);
  });

type SendCodeDependencies = Readonly<{
  delay: () => Promise<void>;
  createCsrfToken: () => string;
  getClientIp: (context: Context) => string;
  initiateEmailOtp: (email: string, locale: SupportedLocale | null) => Promise<Readonly<{ session: string }>>;
  signInWithPassword: (email: string, password: string) => Promise<TokenResult>;
  issueDemoBrowserSession: (context: Context, tokens: TokenResult) => Promise<boolean>;
  getDemoEmailPassword: (email: string) => string | null;
  checkAndRecordOtpSendDecision: (normalizedEmail: string, requestIp: string) => Promise<OtpSendDecision>;
  createBrowserOtpChallenge: (
    normalizedEmail: string,
    cognitoSession: string,
    csrfToken: string,
    nowMs: number,
  ) => Promise<string>;
  now: () => number;
}>;

const normalizeEmail = (value: string): string => value.trim().toLowerCase();

const createCsrfToken = (): string => randomBytes(32).toString("hex");

export const createSendCodeApp = (dependencies: SendCodeDependencies): Hono => {
  const app = new Hono();

  app.post("/api/send-code", async (c) => {
    let body: { email?: string; locale?: string };
    try {
      body = await c.req.json<typeof body>();
    } catch {
      return c.json(browserError("invalid_request_body"), 400);
    }

    const email = typeof body.email === "string" ? normalizeEmail(body.email) : "";

    if (!EMAIL_RE.test(email) || email.length > 256) {
      return c.json(browserError("invalid_email"), 400);
    }

    const demoPassword = dependencies.getDemoEmailPassword(email);
    if (demoPassword !== null) {
      try {
        const tokens = await dependencies.signInWithPassword(email, demoPassword);
        if (!(await dependencies.issueDemoBrowserSession(c, tokens))) {
          return c.json(browserError("demo_sign_in_failed"), 500);
        }
        log({ domain: "auth", action: "send_code_demo_sign_in", maskedEmail: maskEmail(email) });
        return c.json({ ok: true, idToken: tokens.idToken, refreshToken: tokens.refreshToken, expiresIn: tokens.expiresIn });
      } catch (err) {
        log({ domain: "auth", action: "send_code_demo_sign_in_error", error: err instanceof Error ? err.message : String(err) });
        if (err instanceof Error && !isCognitoOtpRateLimit(err)) {
          reportAuthError({ issue: "auth.demo_sign_in_failed", error: err });
        }
        return c.json(browserError("demo_sign_in_failed"), 500);
      }
    }

    // Runs after the review-email branch, which allowlists @example.com addresses.
    if (hasUndeliverableReservedDomain(email)) {
      log({
        domain: "auth",
        action: "send_code_rejected",
        reason: "undeliverable_email",
        maskedEmail: maskEmail(email),
      });
      return c.json(browserError("invalid_email"), 400);
    }

    const requestIp = dependencies.getClientIp(c);

    let decision: OtpSendDecision;
    try {
      decision = await dependencies.checkAndRecordOtpSendDecision(email, requestIp);
    } catch (err) {
      log({ domain: "auth", action: "error", error: err instanceof Error ? err.message : String(err) });
      if (err instanceof Error) reportAuthError({ issue: "auth.otp_send_limit_check_failed", error: err });
      return c.json(browserError("send_code_failed"), 500);
    }

    if (decision !== "allowed") {
      await dependencies.delay();
      log({ domain: "auth", action: "send_code_rate_limited", maskedEmail: maskEmail(email), decision });
      return c.json(browserError("send_rate_limited"), 429);
    }

    const locale = typeof body.locale === "string" ? parseSupportedLocale(body.locale) : null;
    const csrfToken = dependencies.createCsrfToken();

    let otpSessionToken: string;
    try {
      const [result] = await Promise.all([dependencies.initiateEmailOtp(email, locale), dependencies.delay()]);
      otpSessionToken = await dependencies.createBrowserOtpChallenge(
        email,
        result.session,
        csrfToken,
        dependencies.now(),
      );
    } catch (err) {
      log({ domain: "auth", action: "send_code_error", error: err instanceof Error ? err.message : String(err) });
      if (err instanceof Error && !isCognitoOtpSendRejection(err)) {
        reportAuthError({ issue: "auth.otp_send_failed", error: err });
      }
      return c.json(browserError("send_code_failed"), 500);
    }

    log({ domain: "auth", action: "send_code", maskedEmail: maskEmail(email) });

    setCookie(c, "otp_session", otpSessionToken, {
      path: "/",
      maxAge: 180,
      httpOnly: true,
      secure: true,
      sameSite: "Strict",
    });

    return c.json({ ok: true, csrfToken });
  });

  return app;
};

const app = createSendCodeApp({
  delay: jitterDelay,
  createCsrfToken,
  getClientIp,
  initiateEmailOtp: initiateBrowserEmailOtp,
  signInWithPassword,
  issueDemoBrowserSession: (c, tokens) =>
    issueBrowserSession(c, tokens, readBrowserCognitoClients(process.env).defaultClientId),
  getDemoEmailPassword,
  checkAndRecordOtpSendDecision,
  createBrowserOtpChallenge,
  now: () => Date.now(),
});

export default app;
