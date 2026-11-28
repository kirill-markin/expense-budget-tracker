/**
 * Email OTP verification endpoint. Reads the opaque OTP session handle from a
 * cookie, resolves the server-side browser challenge, validates the 8-digit
 * code via Cognito RespondToAuthChallenge, and on success sets session (35d) +
 * refresh (35d) + logged_in (35d) cookies with Domain=COOKIE_DOMAIN so they
 * are visible on app.* and the marketing site.
 *
 * Returns { ok: true } on success — client JS redirects to redirect_uri.
 *
 * CSRF token is compared with crypto.timingSafeEqual to prevent timing attacks.
 */
import { timingSafeEqual } from "node:crypto";
import { InvalidCognitoClientTokenError } from "@expense-budget-tracker/agent-shared/browser-cognito-clients";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { browserError } from "../i18n/browserErrors.js";
import {
  lookupBrowserOtpChallenge,
  markBrowserOtpChallengeUsed,
  recordBrowserOtpChallengeFailure,
  type BrowserOtpChallengeLookup,
} from "../server/otp/otpChallengeStore.js";
import { verifyBrowserEmailOtp } from "../server/cognitoAuth.js";
import { log, maskEmail } from "../server/logger.js";

const CODE_RE = /^\d{8}$/;

type CognitoFailure = Error & Readonly<{
  cognitoType?: string;
}>;

type VerifyCodeDependencies = Readonly<{
  lookupBrowserOtpChallenge: (otpSessionToken: string, nowMs: number) => Promise<BrowserOtpChallengeLookup>;
  verifyEmailOtp: typeof verifyBrowserEmailOtp;
  recordBrowserOtpChallengeFailure: (
    normalizedEmail: string,
    cognitoSession: string,
    nowMs: number,
  ) => Promise<Readonly<{ expired: boolean }>>;
  markBrowserOtpChallengeUsed: (normalizedEmail: string, cognitoSession: string, nowMs: number) => Promise<void>;
  now: () => number;
}>;

const getCookieDomain = (): string | undefined => {
  const domain = process.env.COOKIE_DOMAIN ?? "";
  return domain === "" ? undefined : domain;
};

const clearOtpSessionCookie = (c: Context): void => {
  deleteCookie(c, "otp_session", { path: "/", secure: true });
};

const isInvalidOtpCodeError = (error: unknown): boolean => {
  const cognitoError = error as CognitoFailure;
  return cognitoError.cognitoType === "CodeMismatchException"
    || cognitoError.cognitoType === "NotAuthorizedException";
};

const isExpiredOtpCodeError = (error: unknown): boolean => {
  if (error instanceof InvalidCognitoClientTokenError) return true;
  const cognitoError = error as CognitoFailure;
  return cognitoError.cognitoType === "ExpiredCodeException"
    || cognitoError.cognitoType === "InvalidParameterException";
};

export const createVerifyCodeApp = (dependencies: VerifyCodeDependencies): Hono => {
  const app = new Hono();

  app.post("/api/verify-code", async (c) => {
    const otpSessionToken = getCookie(c, "otp_session") ?? "";
    if (otpSessionToken === "") {
      clearOtpSessionCookie(c);
      return c.json(browserError("otp_session_expired"), 400);
    }

    const challenge = await dependencies.lookupBrowserOtpChallenge(otpSessionToken, dependencies.now());
    if (challenge.status !== "active") {
      clearOtpSessionCookie(c);
      return c.json(browserError("otp_session_expired"), 400);
    }

    let body: { code?: string; csrfToken?: string };
    try {
      body = await c.req.json<{ code?: string; csrfToken?: string }>();
    } catch {
      return c.json(browserError("invalid_request_body"), 400);
    }

    const csrfToken = typeof body.csrfToken === "string" ? body.csrfToken : "";
    const csrfMatch =
      csrfToken.length === challenge.csrfToken.length
      && timingSafeEqual(Buffer.from(csrfToken), Buffer.from(challenge.csrfToken));
    if (!csrfMatch) {
      return c.json(browserError("otp_session_expired"), 400);
    }

    const code = typeof body.code === "string" ? body.code.trim() : "";
    if (!CODE_RE.test(code)) {
      return c.json(browserError("invalid_otp_code"), 400);
    }

    let tokens: Awaited<ReturnType<typeof verifyBrowserEmailOtp>>;
    try {
      tokens = await dependencies.verifyEmailOtp(challenge.email, code, challenge.cognitoSession);
    } catch (error) {
      if (isInvalidOtpCodeError(error)) {
        const failure = await dependencies.recordBrowserOtpChallengeFailure(
          challenge.email,
          challenge.cognitoSession,
          dependencies.now(),
        );
        if (failure.expired) {
          log({
            domain: "auth",
            action: "verify_code_challenge_expired",
            transport: "browser",
            maskedEmail: maskEmail(challenge.email),
          });
          clearOtpSessionCookie(c);
          return c.json(browserError("otp_session_expired"), 400);
        }
        log({ domain: "auth", action: "verify_code_error", error: error instanceof Error ? error.message : String(error) });
        return c.json(browserError("verify_code_failed"), 400);
      }

      if (isExpiredOtpCodeError(error)) {
        clearOtpSessionCookie(c);
        return c.json(browserError("otp_session_expired"), 400);
      }

      log({ domain: "auth", action: "verify_code_error", error: error instanceof Error ? error.message : String(error) });
      return c.json(browserError("verify_code_failed"), 400);
    }

    await dependencies.markBrowserOtpChallengeUsed(
      challenge.email,
      challenge.cognitoSession,
      dependencies.now(),
    );

    const cookieDomain = getCookieDomain();

    setCookie(c, "session", tokens.idToken, {
      path: "/",
      maxAge: 3024000,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
      domain: cookieDomain,
    });

    setCookie(c, "refresh", tokens.refreshToken, {
      path: "/",
      maxAge: 3024000,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
      domain: cookieDomain,
    });

    setCookie(c, "logged_in", "1", {
      path: "/",
      maxAge: 3024000,
      httpOnly: false,
      secure: true,
      sameSite: "Lax",
      domain: cookieDomain,
    });

    clearOtpSessionCookie(c);
    return c.json({ ok: true });
  });

  return app;
};

const app = createVerifyCodeApp({
  lookupBrowserOtpChallenge,
  verifyEmailOtp: verifyBrowserEmailOtp,
  recordBrowserOtpChallengeFailure,
  markBrowserOtpChallengeUsed,
  now: () => Date.now(),
});

export default app;
