export const readBrowserLogoutRedirect = async (response: Response, sameOriginReturnPath: string): Promise<string> => {
  const body: unknown = await response.json();
  if (typeof body !== "object" || body === null || !("ok" in body) || body.ok !== true) {
    throw new Error("Logout response did not confirm sign-out");
  }
  // A legacy task can serve the POST while ECS rolls out the new browser code.
  if (!("redirectTo" in body)) return sameOriginReturnPath;
  if (typeof body.redirectTo !== "string") {
    throw new Error("Logout response is missing the browser sign-in URL");
  }
  const redirectTo = new URL(body.redirectTo);
  if (redirectTo.pathname !== "/login"
    || (redirectTo.protocol !== "https:" && redirectTo.protocol !== "http:")) {
    throw new Error("Logout response has an invalid browser sign-in URL");
  }
  return redirectTo.href;
};
