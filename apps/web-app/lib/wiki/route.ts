import { isWikiSlug, type WikiPageResponse } from "@clavis/shared";
import type { Metadata } from "next";
import { publicWikiBase } from "@/lib/workspace";
import { type WikiBase, wikiBasePath, wikiPagePath } from "./paths";

/** What a wiki URL names: a wiki, and one of its pages, or null for the first page of its TOC. */
export interface WikiRoute {
  base: WikiBase;
  slug: string | null;
}

/** "." and "..": a URL parser removes them, so in an api-service path they would climb out. */
const DOT_SEGMENT = /^\.{1,2}$/;

/** Whether `value` can be one segment of an api-service path: not empty, "." or "..". */
export function isPathSegment(value: string): boolean {
  return value !== "" && !DOT_SEGMENT.test(value);
}

/**
 * The optional catch-all `[[...slug]]`: no segment is the wiki's base URL (null), one segment
 * is a page slug as the pipeline writes them (WIKI_SLUG, at most 60 characters). Anything else,
 * a second segment, an uppercase or dotted name, is undefined: no page can have that URL.
 */
export function wikiPageSlug(segments: readonly string[] | undefined): string | null | undefined {
  if (segments === undefined || segments.length === 0) return null;
  if (segments.length > 1) return undefined;
  const [slug = ""] = segments;
  return isWikiSlug(slug) ? slug : undefined;
}

/** `/wiki/[owner]/[repo]/[[...slug]]`'s params, or null when the URL cannot name a page. */
export function resolvePublicWikiRoute(params: {
  owner: string;
  repo: string;
  slug?: string[];
}): WikiRoute | null {
  const slug = wikiPageSlug(params.slug);
  if (slug === undefined || !isPathSegment(params.owner) || !isPathSegment(params.repo)) {
    return null;
  }
  return { base: { kind: "public", owner: params.owner, repo: params.repo }, slug };
}

/** The URL of a route: the wiki's base, or the page's own path. */
export function wikiRoutePath(route: WikiRoute): string {
  return route.slug === null ? wikiBasePath(route.base) : wikiPagePath(route.base, route.slug);
}

/**
 * Public wikis are looked up without case, as GitHub's names are: the same route under the
 * repository's own spelling of `fullName` when the URL's differs, else null. A member's pages
 * are moved to the stored spelling by requireWorkspaceRepo, so an org route has nothing to
 * correct here.
 */
export function canonicalWikiRoute(route: WikiRoute, fullName: string): WikiRoute | null {
  if (route.base.kind !== "public") return null;
  const base = publicWikiBase(fullName);
  if (base === null) return null;
  if (base.owner === route.base.owner && base.repo === route.base.repo) return null;
  return { base, slug: route.slug };
}

/** "<page title> · <owner>/<repo>", described by the page's summary in the outline. */
export function wikiPageMetadata({ wiki, page }: WikiPageResponse): Metadata {
  const summary = wiki.pages.find((entry) => entry.slug === page.slug)?.summary;
  return {
    title: `${page.title} · ${wiki.repo.fullName}`,
    ...(summary ? { description: summary } : {}),
  };
}
