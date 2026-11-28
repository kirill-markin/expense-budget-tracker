const TRACKER_SESSION_ENDED_EVENT = "tracker-session-ended";

export const invalidateTrackerSession = (): void => {
  window.dispatchEvent(new Event(TRACKER_SESSION_ENDED_EVENT));
};

export const TRACKER_HISTORY_SCRIPT = `(() => {
  const csrfCookieName = document.currentScript.getAttribute("data-csrf-cookie");
  const csrfCookiePrefix = csrfCookieName + "=";
  const readCsrfCookie = () => document.cookie.split(";")
    .map((cookie) => cookie.trim())
    .find((cookie) => cookie.startsWith(csrfCookiePrefix) && cookie.length > csrfCookiePrefix.length);
  const initialCsrfCookie = readCsrfCookie();
  let invalidated = false;
  let cookiePoll;

  const hideTracker = () => {
    invalidated = true;
    window.clearInterval(cookiePoll);
    document.documentElement.style.opacity = "0";
    document.documentElement.inert = true;
  };

  const checkCookie = () => {
    if (invalidated || readCsrfCookie() !== undefined) return;
    hideTracker();
    if (initialCsrfCookie !== undefined) window.location.reload();
  };
  const cookieStore = window.cookieStore;
  // A redirect can clear the cookie before the receipt document commits.
  cookieStore?.addEventListener("change", (event) => {
    if (event.deleted.some((cookie) => cookie.name === csrfCookieName)) checkCookie();
  });
  const watchVisiblePage = () => {
    window.clearInterval(cookiePoll);
    if (document.visibilityState !== "visible" || invalidated) return;
    checkCookie();
    if (cookieStore === undefined && !invalidated) cookiePoll = window.setInterval(checkCookie, 250);
  };
  if (initialCsrfCookie === undefined) hideTracker();
  document.addEventListener("visibilitychange", watchVisiblePage);
  watchVisiblePage();

  window.addEventListener(${JSON.stringify(TRACKER_SESSION_ENDED_EVENT)}, hideTracker);
  window.addEventListener("pagehide", (event) => {
    if (event.persisted) hideTracker();
  });
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted) return;
    event.stopImmediatePropagation();
    window.location.reload();
  }, true);

  // Stop Next.js from restoring its cached route while the new document is loading.
  window.addEventListener("popstate", (event) => {
    const csrfCookie = readCsrfCookie();
    if (!invalidated && csrfCookie !== undefined && csrfCookie === initialCsrfCookie) return;
    event.stopImmediatePropagation();
    hideTracker();
    window.location.reload();
  }, true);
})();`;
