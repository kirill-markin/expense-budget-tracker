import {
  BROWSER_SIGN_IN_COOKIE_NAME,
  BROWSER_SIGN_IN_MARKER_RE,
  LEGACY_BROWSER_SIGN_IN_MARKER,
} from "@expense-budget-tracker/agent-shared/browser-cognito-clients";

const TRACKER_SESSION_ENDED_EVENT = "tracker-session-ended";

export const invalidateTrackerSession = (): void => {
  window.dispatchEvent(new Event(TRACKER_SESSION_ENDED_EVENT));
};

export const TRACKER_HISTORY_SCRIPT = `(() => {
  const script = document.currentScript;
  const csrfCookieName = script.getAttribute("data-csrf-cookie");
  const signInCookieName = ${JSON.stringify(BROWSER_SIGN_IN_COOKIE_NAME)};
  const legacySignInMarker = ${JSON.stringify(LEGACY_BROWSER_SIGN_IN_MARKER)};
  const signInMarkerPattern = ${BROWSER_SIGN_IN_MARKER_RE};
  const readCookies = () => document.cookie.split(";").map((cookie) => cookie.trim());
  const readCookie = (cookies, name) => {
    const prefix = name + "=";
    return cookies.findLast((cookie) => cookie.startsWith(prefix))?.slice(prefix.length) || undefined;
  };
  const readSignInMarker = (cookies) => {
    const cookie = readCookie(cookies, signInCookieName);
    if (cookie === undefined) return undefined;
    try {
      const value = decodeURIComponent(cookie);
      return value === legacySignInMarker || signInMarkerPattern.test(value) ? value : undefined;
    } catch {
      return undefined;
    }
  };
  const initialCookies = readCookies();
  const initialCsrfCookie = readCookie(initialCookies, csrfCookieName);
  const renderedMarker = script.getAttribute("data-sign-in-marker");
  let signInMarker = renderedMarker === null ? readSignInMarker(initialCookies) : renderedMarker || undefined;
  let invalidated = false;
  let reloading = false;
  let cookiePoll;

  const hideTracker = () => {
    invalidated = true;
    window.clearInterval(cookiePoll);
    document.documentElement.style.opacity = "0";
    document.documentElement.inert = true;
  };

  const reloadTracker = () => {
    if (reloading) return;
    reloading = true;
    hideTracker();
    window.location.reload();
  };

  const signInChanged = (cookies) => {
    const currentMarker = readSignInMarker(cookies);
    // An inline refresh can give an unmarked legacy session the legacy marker.
    if (signInMarker === undefined && currentMarker === legacySignInMarker) {
      signInMarker = currentMarker;
    }
    return currentMarker !== signInMarker;
  };
  const checkCookies = (cookies) => {
    if (invalidated) return;
    if (signInChanged(cookies)) reloadTracker();
    else if (readCookie(cookies, csrfCookieName) === undefined) {
      if (initialCsrfCookie === undefined) hideTracker();
      else reloadTracker();
    }
  };
  const checkCurrentCookies = () => checkCookies(readCookies());
  const cookieStore = window.cookieStore;
  cookieStore?.addEventListener("change", (event) => {
    if (invalidated) return;
    if (signInMarker !== undefined && event.deleted.some((cookie) => cookie.name === signInCookieName)) reloadTracker();
    else if (event.deleted.some((cookie) => cookie.name === csrfCookieName)
      || event.changed.some((cookie) => cookie.name === signInCookieName)) checkCurrentCookies();
  });
  const watchVisiblePage = () => {
    window.clearInterval(cookiePoll);
    if (document.visibilityState !== "visible" || invalidated) return;
    checkCurrentCookies();
    // An overwrite can replace the cookie without a Cookie Store event.
    if (!invalidated) cookiePoll = window.setInterval(checkCurrentCookies, 250);
  };
  checkCookies(initialCookies);
  document.addEventListener("visibilitychange", watchVisiblePage);
  watchVisiblePage();

  window.addEventListener("focus", checkCurrentCookies);
  window.addEventListener(${JSON.stringify(TRACKER_SESSION_ENDED_EVENT)}, hideTracker);
  window.addEventListener("pagehide", (event) => {
    if (!event.persisted) return;
    hideTracker();
    // Leaving can cancel a pending reload. A later restore must revalidate again.
    reloading = false;
  });
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted) return;
    event.stopImmediatePropagation();
    reloadTracker();
  }, true);

  // Stop Next.js from restoring its cached route while the new document is loading.
  window.addEventListener("popstate", (event) => {
    if (!invalidated) {
      const cookies = readCookies();
      if (!signInChanged(cookies) && readCookie(cookies, csrfCookieName) === initialCsrfCookie) return;
    }
    event.stopImmediatePropagation();
    reloadTracker();
  }, true);
})();`;
