import { isLocalizedSignInEmailLocale, type LocalizedSignInEmailLocale } from "./authEmailCopy.js";
import type { SupportedLocale } from "./locales.js";

export type LocalizedCognitoClients = ReadonlyMap<SupportedLocale, string>;

export type BrowserCognitoClients = Readonly<{
  defaultClientId: string;
  localizedClients: LocalizedCognitoClients;
  allowedClientIds: string[];
}>;

const LOCALIZED_CLIENT_ENV = "COGNITO_LOCALIZED_CLIENT_IDS";
const CLIENT_TOKEN_PREFIX = "ebt-cognito-v1:";

export const BROWSER_SIGN_IN_COOKIE_NAME = "logged_in";
export const LEGACY_BROWSER_SIGN_IN_MARKER = "1";
export const BROWSER_SIGN_IN_MARKER_RE = /^[0-9a-f]{32}$/u;

export const readBrowserSignInMarker = (value: string | undefined): string | undefined =>
  value !== undefined && (value === LEGACY_BROWSER_SIGN_IN_MARKER || BROWSER_SIGN_IN_MARKER_RE.test(value))
    ? value
    : undefined;

export const parseLocalizedCognitoClients = (json: string | undefined): LocalizedCognitoClients => {
  if (json === undefined || json === "") return new Map();
  let decoded: unknown;
  try {
    decoded = JSON.parse(json);
  } catch (cause) {
    throw new Error(`${LOCALIZED_CLIENT_ENV} must contain valid JSON`, { cause });
  }
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
    throw new Error(`${LOCALIZED_CLIENT_ENV} must be a locale-to-client-ID JSON object`);
  }

  const clients = new Map<LocalizedSignInEmailLocale, string>();
  const ids = new Set<string>();
  for (const [locale, id] of Object.entries(decoded)) {
    if (!isLocalizedSignInEmailLocale(locale) || typeof id !== "string" || !/^[\w+]+$/u.test(id) || ids.has(id)) {
      throw new Error(`${LOCALIZED_CLIENT_ENV} has an invalid or duplicate Cognito client ID for locale "${locale}"`);
    }
    clients.set(locale, id);
    ids.add(id);
  }
  return clients;
};

export const readBrowserCognitoClients = (
  environment: Readonly<Record<string, string | undefined>>,
): BrowserCognitoClients => {
  const defaultClientId = environment.COGNITO_CLIENT_ID?.trim();
  if (defaultClientId === undefined || defaultClientId === "") throw new Error("COGNITO_CLIENT_ID is not configured");

  const localizedClients = parseLocalizedCognitoClients(environment[LOCALIZED_CLIENT_ENV]);
  if (Array.from(localizedClients.values()).includes(defaultClientId)) {
    throw new Error(`${LOCALIZED_CLIENT_ENV} reuses COGNITO_CLIENT_ID`);
  }
  return { defaultClientId, localizedClients, allowedClientIds: [defaultClientId, ...localizedClients.values()] };
};

export const readCognitoIdTokenClientId = (
  payload: Readonly<{ aud?: unknown; token_use?: unknown }> | undefined,
  clients: BrowserCognitoClients,
): string | null => {
  const audience = payload?.aud;
  return payload?.token_use === "id" && typeof audience === "string" && clients.allowedClientIds.includes(audience)
    ? audience
    : null;
};

export class InvalidCognitoClientTokenError extends Error {}

// Keep legacy challenges and refresh cookies raw. Cognito binds each opaque
// token to its issuing client, and we only use the prefix to route it.
export const encodeCognitoClientToken = (token: string, clientId: string, defaultClientId: string): string =>
  clientId === defaultClientId ? token : `${CLIENT_TOKEN_PREFIX}${clientId}:${token}`;

export const decodeCognitoClientToken = (
  value: string,
  clients: BrowserCognitoClients,
): Readonly<{ token: string; clientId: string }> => {
  if (!value.startsWith(CLIENT_TOKEN_PREFIX)) return { token: value, clientId: clients.defaultClientId };

  const separator = value.indexOf(":", CLIENT_TOKEN_PREFIX.length);
  if (separator === -1 || separator === value.length - 1) {
    throw new InvalidCognitoClientTokenError("Malformed Cognito client token");
  }
  const clientId = value.slice(CLIENT_TOKEN_PREFIX.length, separator);
  if (!clients.allowedClientIds.includes(clientId)) {
    throw new InvalidCognitoClientTokenError("Cognito token references an unconfigured browser client");
  }
  return { token: value.slice(separator + 1), clientId };
};

export const decodeCognitoRefreshToken = (
  value: string,
  clients: BrowserCognitoClients,
  expectedClientId: string | null,
): Readonly<{ token: string; clientId: string }> => {
  const decoded = decodeCognitoClientToken(value, clients);
  if (expectedClientId !== null && decoded.clientId !== expectedClientId) {
    throw new InvalidCognitoClientTokenError("Cognito refresh token does not match the session client");
  }
  return decoded;
};
