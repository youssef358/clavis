import "server-only";
import { type WikiPageResponse, wikiPageResponse, type WikiView, wikiView } from "@clavis/shared";
import { cache } from "react";
import { apiGet } from "@/lib/api/server";
import type { WikiBase } from "./paths";
import type { WikiRoute } from "./route";

/**
 * api-service's wiki routes: "/api/public/wiki/<owner>/<repo>" for a public wiki, and
 * "/api/orgs/<orgId>/repos/<repoId>/wiki" for a member's, named by the ids where the member's
 * pages are named by the repository's name. Each segment is percent-encoded.
 */
function wikiApiPath({ base }: WikiRoute): string {
  const segment = encodeURIComponent;
  return base.kind === "public"
    ? `/api/public/wiki/${segment(base.owner)}/${segment(base.repo)}`
    : `/api/orgs/${segment(base.orgId)}/repos/${segment(base.repoId)}/wiki`;
}

// Memoised per request by path, so a page and its generateMetadata share each call. Never
// cached across requests (apiGet sends no-store): api-service alone decides what is served, so
// a wiki whose repository turned private, or a revision quarantined or replaced by a Refresh, is
// gone on the next request rather than when a cache entry expires.
const getWikiView = cache((path: string, session: boolean) => apiGet(path, wikiView, { session }));
const getWikiPage = cache((path: string, session: boolean) =>
  apiGet(path, wikiPageResponse, { session }),
);

/**
 * The page a wiki route names, with the wiki around it, or null when nothing is served there
 * (no wiki, no such page, a repository outside the Workspace: api-service's 404s). The base
 * URL shows the first page of the table of contents. An org route forwards the reader's cookie;
 * a public one carries none.
 */
export async function loadWikiPage(route: WikiRoute): Promise<WikiPageResponse | null> {
  const path = wikiApiPath(route);
  const session = route.base.kind === "org";
  let slug = route.slug;
  if (slug === null) {
    const view = await getWikiView(path, session);
    slug = view?.pages[0]?.slug ?? null;
    if (slug === null) return null;
  }
  return getWikiPage(`${path}/pages/${encodeURIComponent(slug)}`, session);
}

/** The wiki at `base`, with its table of contents, or null when nothing is served there. */
export async function loadWikiView(base: WikiBase): Promise<WikiView | null> {
  return getWikiView(wikiApiPath({ base, slug: null }), base.kind === "org");
}
