/**
 * Terminal-first agent auth bootstrap.
 *
 * Accepts an email address, applies DB-backed abuse controls, starts the
 * Cognito Email OTP flow when allowed, and always returns the next action
 * envelope instead of browser cookies or redirects.
 */
import { randomInt } from "node:crypto";
import { Hono, type Context } from "hono";
import {
  createAgentOtpChallenge,
  createSupersedingAgentOtpChallenge,
  reissueLatestAgentOtpChallenge,
} from "../server/otp/otpChallengeStore.js";
import { buildErrorEnvelope, buildSuccessEnvelope, buildVerifyCodeAction } from "../server/agent/agentEnvelope.js";
import { getClientIp } from "../server/clientIp.js";
import { initiateEmailOtp, isCognitoOtpSendRejection } from "../server/cognitoAuth.js";
import { createDemoAgentOtpSession, getDemoEmailPassword } from "../server/demoEmailAccess.js";
import { log, maskEmail, reportAuthError } from "../server/logger.js";
import { checkAndRecordOtpSendDecision, type OtpSendDecision } from "../server/otp/otpRateLimit.js";
import { hasUndeliverableReservedDomain } from "../server/reservedEmailDomains.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const JITTER_MIN_MS = 200;
const JITTER_MAX_MS = 800;

const delay = (): Promise<void> =>
  new Promise((resolve) => {
    const ms = randomInt(JITTER_MIN_MS, JITTER_MAX_MS);
    setTimeout(resolve, ms);
  });

type AgentSendCodeDependencies = Readonly<{
  delay: () => Promise<void>;
  getClientIp: (context: Context) => string;
  initiateEmailOtp: (email: string) => Promise<Readonly<{ session: string }>>;
  getDemoEmailPassword: (email: string) => string | null;
  createDemoAgentOtpSession: (email: string) => string;
  checkAndRecordOtpSendDecision: (normalizedEmail: string, requestIp: string) => Promise<OtpSendDecision>;
  createAgentOtpChallenge: (normalizedEmail: string, cognitoSession: string, nowMs: number) => Promise<string>;
  createSupersedingAgentOtpChallenge: (
    normalizedEmail: string,
    cognitoSession: string,
    nowMs: number,
  ) => Promise<string>;
  reissueLatestAgentOtpChallenge: (normalizedEmail: string, nowMs: number) => Promise<string | null>;
  now: () => number;
}>;

const normalizeEmail = (value: string): string => value.trim().toLowerCase();

export const createAgentSendCodeApp = (dependencies: AgentSendCodeDependencies): Hono => {
  const app = new Hono();

  app.post("/api/agent/send-code", async (c) => {
    let body: { email?: string };
    try {
      body = await c.req.json<{ email?: string }>();
    } catch {
      return c.json(
        buildErrorEnvelope(
          {},
          [],
          "Send a JSON body with a valid email address and retry.",
          "invalid_request",
          "Invalid request body",
        ),
        400,
      );
    }

    const email = typeof body.email === "string" ? normalizeEmail(body.email) : "";
    if (!EMAIL_RE.test(email) || email.length > 256) {
      return c.json(
        buildErrorEnvelope(
          { field: "email", expected: "valid email address" },
          [],
          "Provide a valid email address and retry.",
          "invalid_email",
          "Invalid email",
        ),
        400,
      );
    }

    // The review email short-circuits ahead of the limiter so a deploy smoke can
    // always sign in, and supersedes its own previous challenge instead of being
    // metered, so repeated sends leave a single live row behind.
    if (dependencies.getDemoEmailPassword(email) !== null) {
      // Verify-code resolves the token as an opaque handle and reads the demo
      // marker off the stored session, so the review email persists that marker
      // in place of a Cognito session and no code is ever sent.
      const demoSession = dependencies.createDemoAgentOtpSession(email);

      let otpSessionToken: string;
      try {
        otpSessionToken = await dependencies.createSupersedingAgentOtpChallenge(
          email,
          demoSession,
          dependencies.now(),
        );
      } catch (error) {
        log({
          domain: "auth",
          action: "agent_send_code_demo_sign_in_error",
          maskedEmail: maskEmail(email),
          error: error instanceof Error ? error.message : String(error),
        });
        if (error instanceof Error) reportAuthError({ issue: "auth.demo_sign_in_failed", error });
        return c.json(
          buildErrorEnvelope(
            { retryable: true },
            [],
            "The auth backend is temporarily unavailable. Retry in a moment.",
            "auth_backend_unavailable",
            "Failed to send code",
          ),
          500,
        );
      }

      log({ domain: "auth", action: "agent_send_code_demo_sign_in", maskedEmail: maskEmail(email) });
      return c.json(
        buildSuccessEnvelope(
          { otpSessionToken },
          [buildVerifyCodeAction()],
          "Demo review account recognized. Call verify-code next to mint the API key for this session.",
        ),
        200,
      );
    }

    // Runs after the review-email branch, which allowlists @example.com addresses.
    if (hasUndeliverableReservedDomain(email)) {
      log({
        domain: "auth",
        action: "agent_send_code_rejected",
        reason: "undeliverable_email",
        maskedEmail: maskEmail(email),
      });
      return c.json(
        buildErrorEnvelope(
          { field: "email", expected: "email address at a domain that can receive mail" },
          [],
          "Ask the user for a real email address they can read, then retry.",
          "undeliverable_email",
          "This email domain cannot receive mail",
        ),
        400,
      );
    }

    const requestIp = dependencies.getClientIp(c);

    let decision: OtpSendDecision;
    try {
      decision = await dependencies.checkAndRecordOtpSendDecision(email, requestIp);
    } catch (error) {
      log({ domain: "auth", action: "error", error: error instanceof Error ? error.message : String(error) });
      if (error instanceof Error) reportAuthError({ issue: "auth.otp_send_limit_check_failed", error });
      return c.json(
        buildErrorEnvelope(
          { retryable: true },
          [],
          "Agent auth is temporarily unavailable. Retry in a moment.",
          "agent_send_unavailable",
          "Failed to evaluate send limits",
        ),
        500,
      );
    }

    if (decision === "blocked_ip_limit") {
      return c.json(
        buildErrorEnvelope(
          {},
          [],
          "Too many requests from this network. Wait before trying again.",
          "rate_limited",
          "Too many OTP requests from this IP",
        ),
        429,
      );
    }

    let otpSessionToken = "";
    try {
      if (decision === "allowed") {
        const [result] = await Promise.all([dependencies.initiateEmailOtp(email), dependencies.delay()]);
        otpSessionToken = await dependencies.createAgentOtpChallenge(email, result.session, dependencies.now());
      } else if (decision === "blocked_email_limit") {
        await dependencies.delay();
        const reissuedChallenge = await dependencies.reissueLatestAgentOtpChallenge(email, dependencies.now());
        if (reissuedChallenge === null) {
          return c.json(
            buildErrorEnvelope(
              {},
              [],
              "Too many recent codes for this email. Wait before trying again.",
              "rate_limited",
              "Too many OTP requests for this email",
            ),
            429,
          );
        }
        otpSessionToken = reissuedChallenge;
      }
    } catch (error) {
      log({ domain: "auth", action: "send_code_error", error: error instanceof Error ? error.message : String(error) });
      if (error instanceof Error && !isCognitoOtpSendRejection(error)) {
        reportAuthError({ issue: "auth.otp_send_failed", error });
      }
      return c.json(
        buildErrorEnvelope(
          { retryable: true },
          [],
          "The auth backend is temporarily unavailable. Retry in a moment.",
          "auth_backend_unavailable",
          "Failed to send code",
        ),
        500,
      );
    }

    log({ domain: "auth", action: "agent_send_code", maskedEmail: maskEmail(email), decision });

    return c.json(
      buildSuccessEnvelope(
        { otpSessionToken },
        [buildVerifyCodeAction()],
        "Tell the user to check their email for the 8-digit code. If the email is not visible, tell them to check spam or junk. Then ask for the code and call verify_code. Do not suggest immediately requesting another code.",
      ),
      200,
    );
  });

  return app;
};

const app = createAgentSendCodeApp({
  delay,
  getClientIp,
  initiateEmailOtp,
  getDemoEmailPassword,
  createDemoAgentOtpSession,
  checkAndRecordOtpSendDecision,
  createAgentOtpChallenge,
  createSupersedingAgentOtpChallenge,
  reissueLatestAgentOtpChallenge,
  now: () => Date.now(),
});

export default app;
