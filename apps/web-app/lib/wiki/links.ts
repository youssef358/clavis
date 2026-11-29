import { WIKI_SLUG } from "@clavis/shared";
import { type WikiBase, wikiPagePath } from "./paths";

/** What a link in a generated page becomes: an href this site chose, or plain text. */
export type ResolvedLink =
  { kind: "internal"; href: string } | { kind: "external"; href: string } | { kind: "text" };

/** How a link out of the wiki renders: no ranking credit, no opener, no referrer. */
export const EXTERNAL_LINK_REL = "nofollow ugc noopener noreferrer";

const TEXT: ResolvedLink = { kind: "text" };

/** "./<slug>" with an optional "#fragment": how pages link to each other. */
const PAGE_LINK = /^\.\/([^/?#]+)(#.*)?$/;

/** An absolute http(s) URL, slashes included: "https:host" is relative to a same-scheme page. */
const WEB_URL = /^https?:\/\//i;

/**
 * The renderer's link rules. A generated page is untrusted text (anything in a repository
 * can steer what the page agent writes), so only three shapes ever become an href:
 *
 * - "./<slug>" (and "./<slug>#fragment") naming a page of this wiki: its page route.
 *   The pipeline normalises page links to that form (sanitizeInternalLinks), so any
 *   other spelling, a file of the repository or a page the outline dropped is text.
 * - "#fragment": the same page (GFM footnotes link this way).
 * - an absolute http: or https: URL, as the WHATWG URL parser reads it, the same parser
 *   the browser follows; the caller renders it with rel="nofollow ugc noopener noreferrer".
 *
 * Everything else, javascript:, data:, mailto:, protocol-relative "//host" and
 * site-relative paths included, renders as its text.
 */
export function resolveWikiLink(
  href: string,
  base: WikiBase,
  slugs: ReadonlySet<string>,
): ResolvedLink {
  if (href.startsWith("#")) return { kind: "internal", href };

  const page = PAGE_LINK.exec(href);
  if (page !== null) {
    const [, slug = "", fragment = ""] = page;
    // The slug becomes a path segment, so its shape is checked even when the caller's
    // set came from parsed API data, which already holds only WIKI_SLUG values.
    if (!WIKI_SLUG.test(slug) || !slugs.has(slug)) return TEXT;
    return { kind: "internal", href: `${wikiPagePath(base, slug)}${fragment}` };
  }

  if (!WEB_URL.test(href)) return TEXT;
  try {
    // Rendered as parsed, so the href in the page is exactly the URL that was checked.
    return { kind: "external", href: new URL(href).href };
  } catch {
    return TEXT;
  }
}
