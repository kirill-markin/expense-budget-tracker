import { z } from "zod";
import { CATALOG_URL, linkId, locale, pageId, type EventRequest } from "./contracts.js";

const MAX_CATALOG_BYTES = 1_048_576;
const MAX_PAGES = 5_000;
const CATALOG_TTL_MS = 60_000;

const catalogSchema = z.strictObject({
  schemaVersion: z.literal(1),
  pages: z.array(z.strictObject({
    id: pageId,
    kind: z.enum(["home", "blog_index", "blog_article", "docs_index", "docs_article", "marketing", "legal"]),
    locales: z.array(locale).min(1).max(64),
  })).min(1).max(MAX_PAGES),
  links: z.array(z.strictObject({ id: linkId, pageIds: z.array(pageId).min(1).max(MAX_PAGES) })).max(500),
});

type Catalog = Readonly<{
  localesByPage: ReadonlyMap<string, ReadonlySet<string>>;
  pagesByLink: ReadonlyMap<string, ReadonlySet<string>>;
}>;

const parseCatalog = (value: unknown): Catalog => {
  const result = catalogSchema.safeParse(value);
  if (!result.success) throw new Error("Analytics catalog does not match the v1 schema");

  const localesByPage = new Map<string, ReadonlySet<string>>();
  for (const page of result.data.pages) {
    const locales = new Set(page.locales);
    if (localesByPage.has(page.id) || locales.size !== page.locales.length) {
      throw new Error("Analytics catalog contains a duplicate page or locale");
    }
    localesByPage.set(page.id, locales);
  }

  const pagesByLink = new Map<string, ReadonlySet<string>>();
  for (const link of result.data.links) {
    const pages = new Set(link.pageIds);
    if (pagesByLink.has(link.id) || pages.size !== link.pageIds.length || link.pageIds.some((id) => !localesByPage.has(id))) {
      throw new Error("Analytics catalog contains a duplicate link or invalid page reference");
    }
    pagesByLink.set(link.id, pages);
  }

  return { localesByPage, pagesByLink };
};

const fetchCatalog = async (fetchResponse: typeof fetch): Promise<Catalog> => {
  const response = await fetchResponse(CATALOG_URL, {
    redirect: "error",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(2_000),
  });
  const declaredLength = Number(response.headers.get("content-length"));
  const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (response.status !== 200 || response.body === null || type !== "application/json" || declaredLength > MAX_CATALOG_BYTES) {
    await response.body?.cancel();
    throw new Error("Analytics catalog response must be bounded JSON with HTTP 200");
  }

  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_CATALOG_BYTES) throw new Error("Analytics catalog exceeds the byte limit");
    chunks.push(chunk);
  }

  const json = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes));
  return parseCatalog(JSON.parse(json));
};

export const createCatalogLoader = (fetchResponse: typeof fetch, now: () => number): (() => Promise<Catalog>) => {
  let cache: Readonly<{ catalog: Catalog; expiresMs: number }> | undefined;
  let inFlight: Promise<Catalog> | undefined;

  return async (): Promise<Catalog> => {
    if (cache !== undefined && now() < cache.expiresMs) return cache.catalog;
    inFlight ??= fetchCatalog(fetchResponse).then((catalog) => {
      cache = { catalog, expiresMs: now() + CATALOG_TTL_MS };
      return catalog;
    }).finally(() => { inFlight = undefined; });
    return inFlight;
  };
};

export const isRegisteredEvent = (catalog: Catalog, event: EventRequest): boolean => {
  const locales = catalog.localesByPage.get(event.pageId);
  if (locales === undefined) return false;
  if (event.name === "site_page_viewed") return locales.has(event.locale);
  if (event.name === "site_link_clicked") return catalog.pagesByLink.get(event.linkId)?.has(event.pageId) === true;
  return true;
};
