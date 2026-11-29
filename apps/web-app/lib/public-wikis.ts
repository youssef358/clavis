import { PUBLIC_WIKI_QUERY_MAX_LENGTH } from "@clavis/shared";

// The public listing's addresses and formats, shared by its Server Components (the listing page,
// the landing) and its Client Components (the search, the cards, "Show more").

/** The listing's page. */
export const PUBLIC_WIKIS_PATH = "/wiki";

/** How many wikis the landing's shelf shows (three of them on a phone). */
export const SHELF_SIZE = 6;

/** How long the listing waits after the last key before it searches. */
export const SEARCH_DEBOUNCE_MS = 250;

/**
 * `?q=` as the listing reads it: its first value, without NUL characters (which api-service
 * refuses), trimmed, cut to the length api-service accepts. Anything else (no value, an array
 * of nothing) is no search.
 */
export function searchQuery(value: string | string[] | null | undefined): string {
  const first = Array.isArray(value) ? value[0] : value;
  return (first ?? "").replaceAll("\u0000", "").trim().slice(0, PUBLIC_WIKI_QUERY_MAX_LENGTH);
}

/** The listing's address for a search: `/wiki`, or `/wiki?q=<words>`. */
export function publicWikisPath(query: string): string {
  const words = searchQuery(query);
  return words === ""
    ? PUBLIC_WIKIS_PATH
    : `${PUBLIC_WIKIS_PATH}?${new URLSearchParams({ q: words })}`;
}

/** GET: a page of the public listing (publicWikiList), searched, after a cursor, or shorter. */
export function publicWikisApiPath(
  options: { query?: string; cursor?: string | null; limit?: number } = {},
): string {
  const params = new URLSearchParams();
  const words = searchQuery(options.query);
  if (words !== "") params.set("q", words);
  if (options.cursor) params.set("cursor", options.cursor);
  if (options.limit !== undefined) params.set("limit", String(options.limit));
  const query = params.toString();
  return query === "" ? "/api/public/wikis" : `/api/public/wikis?${query}`;
}

/** 1234567 as "1,234,567": the same on the server and in every browser, unlike Intl's defaults. */
export function groupDigits(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * Stars as a card shows them, rounded down so a count is never overstated: 940, 1.7k, 66k,
 * 1.2M, 34M.
 */
export function formatStars(stars: number): string {
  if (stars < 1_000) return String(stars);
  if (stars < 10_000) return `${Math.floor(stars / 100) / 10}k`;
  if (stars < 1_000_000) return `${Math.floor(stars / 1_000)}k`;
  if (stars < 10_000_000) return `${Math.floor(stars / 100_000) / 10}M`;
  return `${Math.floor(stars / 1_000_000)}M`;
}

/** "1 page", "14 pages". */
export function pageCountText(count: number): string {
  return count === 1 ? "1 page" : `${groupDigits(count)} pages`;
}

/** "1 wiki", "48 wikis". */
export function wikiCountText(count: number): string {
  return count === 1 ? "1 wiki" : `${groupDigits(count)} wikis`;
}

/** The two letters that stand for a repository's owner where an avatar would be. */
export function ownerInitials(fullName: string): string {
  return (fullName.split("/")[0] ?? "").slice(0, 2).toUpperCase();
}
