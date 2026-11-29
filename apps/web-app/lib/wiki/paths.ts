import { repoPagePath } from "@/lib/workspace";

/**
 * Where a wiki is served: a public repository's, or one a member reads in their Workspace, whose
 * pages are named by the repository's name and whose API route and raw files by its ids.
 */
export type WikiBase =
  | { kind: "public"; owner: string; repo: string }
  | { kind: "org"; orgId: string; repoId: string; fullName: string };

/**
 * A wiki's pages: "/wiki/<owner>/<repo>" for a public one, "/repos/<owner>/<repo>/wiki" as a
 * member reads it. Each value is one percent-encoded segment, so a name holding "/", "?" or "#"
 * cannot add a segment, a query or a fragment. The names GitHub, Better Auth and the pipeline
 * produce (letters, digits, "-", "_", ".") come out unchanged.
 */
export function wikiBasePath(base: WikiBase): string {
  if (base.kind === "public") return `/wiki/${segment(base.owner)}/${segment(base.repo)}`;
  return memberWikiPath(base.fullName, null);
}

/**
 * A member's address of a wiki page, or of the wiki for `slug` null, by the repository's
 * "owner/name": where a member reads it in their Workspace, and where a public wiki sends a
 * member whose Workspace holds it. A member's wiki builds its own links with it too, so the two
 * never differ.
 */
export function memberWikiPath(fullName: string, slug: string | null): string {
  const wiki = `${repoPagePath(fullName)}/wiki`;
  return slug === null ? wiki : `${wiki}/${segment(slug)}`;
}

/** A page of the wiki: "<base>/<slug>". */
export function wikiPagePath(base: WikiBase, slug: string): string {
  return `${wikiBasePath(base)}/${segment(slug)}`;
}

/**
 * A raw file served beside the pages: "llms.txt", "llms-full.txt", "<slug>.md". A member's sit
 * at the ids' address, "/orgs/<orgId>/repos/<repoId>/wiki/<file>", which next.config.ts rewrites
 * to api-service with the reader's cookie: a rewrite is fixed at build time and cannot look a
 * name up.
 */
export function wikiFilePath(base: WikiBase, file: string): string {
  const files =
    base.kind === "public"
      ? wikiBasePath(base)
      : `/orgs/${segment(base.orgId)}/repos/${segment(base.repoId)}/wiki`;
  return `${files}/${segment(file)}`;
}

function segment(value: string): string {
  return encodeURIComponent(value);
}
