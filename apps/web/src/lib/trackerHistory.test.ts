import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { CSRF_COOKIE_NAME } from "./csrf";
import { BROWSER_SIGN_IN_COOKIE_NAME } from "@expense-budget-tracker/agent-shared/browser-cognito-clients";
import { TRACKER_HISTORY_SCRIPT } from "./trackerHistory";

const startTracker = (options: Readonly<{
  supportsCookieStore: boolean;
  visibilityState: "visible" | "hidden";
  renderedMarker: string | undefined;
  cookies: ReadonlyArray<readonly [string, string]>;
}>) => {
  const cookies = new Map(options.cookies);
  const attributes = new Map([["data-csrf-cookie", CSRF_COOKIE_NAME]]);
  if (options.renderedMarker !== undefined) attributes.set("data-sign-in-marker", options.renderedMarker);
  const document = Object.assign(new EventTarget(), {
    documentElement: { inert: false, style: { opacity: "" } },
    currentScript: {
      getAttribute: (name: string) => attributes.get(name) ?? null,
    },
    visibilityState: options.visibilityState,
  });
  Object.defineProperty(document, "cookie", {
    get: () => Array.from(cookies, ([name, value]) => `${name}=${value}`).join("; "),
  });
  let reloads = 0;
  const polls = new Set<() => void>();
  const cookieStore = options.supportsCookieStore ? new EventTarget() : undefined;
  const window = Object.assign(new EventTarget(), {
    cookieStore,
    location: { reload: () => { reloads += 1; } },
    setInterval: (callback: () => void) => { polls.add(callback); return callback; },
    clearInterval: (callback: () => void) => { polls.delete(callback); },
  });
  runInNewContext(TRACKER_HISTORY_SCRIPT, { document, window });
  return {
    cookieStore, cookies, document, polls, window,
    get reloads() { return reloads; },
    changeCookie(name: string, value: string | null) {
      if (value === null) cookies.delete(name);
      else cookies.set(name, value);
      cookieStore?.dispatchEvent(Object.assign(new Event("change"), {
        deleted: value === null ? [{ name }] : [],
        changed: value === null ? [] : [{ name, value }],
      }));
    },
    show() {
      document.visibilityState = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
    },
  };
};

const lifecycleEvent = (name: string) => Object.assign(new Event(name), { persisted: true });
const oldMarker = "ab".repeat(16);
const newMarker = "cd".repeat(16);

test("auth-host sign-out hides the tracker and reloads only once with host-only CSRF intact", () => {
  for (const supportsCookieStore of [true, false]) {
    for (const visibilityState of ["visible", "hidden"] as const) {
      const tracker = startTracker({
        supportsCookieStore, visibilityState, renderedMarker: "1",
        cookies: [[CSRF_COOKIE_NAME, "csrf"], [BROWSER_SIGN_IN_COOKIE_NAME, "1"]],
      });
      assert.equal(tracker.document.documentElement.inert, false);
      assert.equal(tracker.polls.size, visibilityState === "visible" ? 1 : 0);
      assert.equal(tracker.window.dispatchEvent(new Event("popstate")), true);
      assert.equal(tracker.reloads, 0);

      tracker.changeCookie(BROWSER_SIGN_IN_COOKIE_NAME, null);
      assert.equal(tracker.cookies.get(CSRF_COOKIE_NAME), "csrf");
      if (!supportsCookieStore) {
        tracker.polls.forEach((poll) => poll());
        if (visibilityState === "hidden") {
          assert.equal(tracker.reloads, 0);
          tracker.show();
        }
      }
      assert.equal(tracker.document.documentElement.inert, true);
      assert.equal(tracker.document.documentElement.style.opacity, "0");
      assert.equal(tracker.reloads, 1);
      assert.equal(tracker.polls.size, 0);

      tracker.changeCookie(BROWSER_SIGN_IN_COOKIE_NAME, "1");
      tracker.show();
      tracker.window.dispatchEvent(new Event("popstate"));
      tracker.window.dispatchEvent(lifecycleEvent("pageshow"));
      assert.equal(tracker.document.documentElement.inert, true);
      assert.equal(tracker.reloads, 1);
    }
  }
});

test("startup hides a stale document synchronously and keeps valid unmarked sessions usable", () => {
  for (const supportsCookieStore of [true, false]) {
    for (const visibilityState of ["visible", "hidden"] as const) {
      const base = { supportsCookieStore, visibilityState, cookies: [[CSRF_COOKIE_NAME, "csrf"]] as const };
      const stale = startTracker({ ...base, renderedMarker: oldMarker });
      assert.equal(stale.document.documentElement.inert, true);
      assert.equal(stale.reloads, 1);

      const missingCsrf = startTracker({ ...base, renderedMarker: "", cookies: [] });
      assert.equal(missingCsrf.document.documentElement.inert, true);
      assert.equal(missingCsrf.reloads, 0);

      for (const initialMarker of [undefined, "invalid", "1"]) {
        const legacy = startTracker({
          ...base, renderedMarker: "",
          cookies: initialMarker === undefined ? base.cookies : [...base.cookies, [BROWSER_SIGN_IN_COOKIE_NAME, initialMarker]],
        });
        legacy.show();
        legacy.window.dispatchEvent(new Event("popstate"));
        assert.equal(legacy.document.documentElement.inert, false);
        assert.equal(legacy.reloads, 0);

        legacy.changeCookie(BROWSER_SIGN_IN_COOKIE_NAME, "1");
        legacy.polls.forEach((poll) => poll());
        assert.equal(legacy.reloads, 0);
        legacy.changeCookie(BROWSER_SIGN_IN_COOKIE_NAME, null);
        legacy.polls.forEach((poll) => poll());
        assert.equal(legacy.document.documentElement.inert, true);
        assert.equal(legacy.reloads, 1);
      }
    }
  }
});

test("a held tracker document stays inert when another login finishes before startup", () => {
  for (const renderedMarker of [oldMarker, "1", ""]) {
    for (const visibilityState of ["visible", "hidden"] as const) {
      const tracker = startTracker({
        supportsCookieStore: true, visibilityState, renderedMarker,
        cookies: [[CSRF_COOKIE_NAME, "csrf"], [BROWSER_SIGN_IN_COOKIE_NAME, newMarker]],
      });
      assert.equal(tracker.document.documentElement.inert, true);
      assert.equal(tracker.document.documentElement.style.opacity, "0");
      assert.equal(tracker.reloads, 1);
    }
  }
});

test("visibility, focus, Back and the visible observer detect a replacement without a Cookie Store event", () => {
  for (const check of ["visibility", "focus", "popstate", "poll"] as const) {
    for (const renderedMarker of [oldMarker, undefined]) {
      const tracker = startTracker({
        supportsCookieStore: true,
        visibilityState: check === "poll" ? "visible" : "hidden",
        renderedMarker,
        cookies: [[CSRF_COOKIE_NAME, "csrf"], [BROWSER_SIGN_IN_COOKIE_NAME, oldMarker]],
      });
      tracker.changeCookie(BROWSER_SIGN_IN_COOKIE_NAME, oldMarker);
      tracker.polls.forEach((poll) => poll());
      assert.equal(tracker.reloads, 0);
      tracker.cookies.delete(BROWSER_SIGN_IN_COOKIE_NAME);
      tracker.cookies.set(BROWSER_SIGN_IN_COOKIE_NAME, newMarker);
      assert.equal(tracker.reloads, 0);
      if (check === "visibility") tracker.show();
      else if (check === "poll") tracker.polls.forEach((poll) => poll());
      else tracker.window.dispatchEvent(new Event(check));
      assert.equal(tracker.document.documentElement.inert, true);
      assert.equal(tracker.reloads, 1);
    }
  }
});

test("a Cookie Store change can invalidate a hidden tracker before it regains focus", () => {
  const tracker = startTracker({
    supportsCookieStore: true, visibilityState: "hidden", renderedMarker: oldMarker,
    cookies: [[CSRF_COOKIE_NAME, "csrf"], [BROWSER_SIGN_IN_COOKIE_NAME, oldMarker]],
  });
  tracker.changeCookie(BROWSER_SIGN_IN_COOKIE_NAME, newMarker);
  assert.equal(tracker.document.documentElement.inert, true);
  assert.equal(tracker.reloads, 1);
});

test("a queued sign-out event still invalidates the tracker after the marker returns", () => {
  const tracker = startTracker({
    supportsCookieStore: true, visibilityState: "hidden", renderedMarker: "1",
    cookies: [[CSRF_COOKIE_NAME, "csrf"], [BROWSER_SIGN_IN_COOKIE_NAME, "1"]],
  });
  tracker.cookieStore?.dispatchEvent(Object.assign(new Event("change"), {
    deleted: [{ name: BROWSER_SIGN_IN_COOKIE_NAME }], changed: [],
  }));
  assert.equal(tracker.document.documentElement.inert, true);
  assert.equal(tracker.reloads, 1);
});

test("Back blocks stale route restoration and BFCache reloads a hidden tracker", () => {
  const options = {
    supportsCookieStore: false, visibilityState: "visible", renderedMarker: "1",
    cookies: [[CSRF_COOKIE_NAME, "csrf"], [BROWSER_SIGN_IN_COOKIE_NAME, "1"]],
  } as const;
  const stale = startTracker(options);
  let restored = 0;
  stale.window.addEventListener("popstate", () => { restored += 1; });
  stale.window.dispatchEvent(new Event("popstate"));
  assert.equal(restored, 1);
  stale.changeCookie(BROWSER_SIGN_IN_COOKIE_NAME, null);
  stale.window.dispatchEvent(new Event("popstate"));
  assert.equal(restored, 1);
  assert.equal(stale.document.documentElement.inert, true);
  assert.equal(stale.reloads, 1);
  stale.window.dispatchEvent(lifecycleEvent("pagehide"));
  stale.window.dispatchEvent(lifecycleEvent("pageshow"));
  assert.equal(stale.reloads, 2);

  const cached = startTracker(options);
  cached.window.dispatchEvent(lifecycleEvent("pagehide"));
  assert.equal(cached.document.documentElement.inert, true);
  cached.window.dispatchEvent(lifecycleEvent("pageshow"));
  assert.equal(cached.reloads, 1);
});
