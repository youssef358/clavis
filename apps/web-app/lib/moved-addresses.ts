import { membersPath, organizationSettingsPath } from "@/lib/members";
import { isPathSegment } from "@/lib/wiki/route";
import { repoPagePath, settingsPath, workspacePath } from "@/lib/workspace";

// The addresses that named the Organization by its id (/orgs/<orgId>/…), and where each page
// now lives, for the member of that Organization. Pure, so the page that redirects stays thin.

/** The sections a repository's old address could hold, each with one optional segment below. */
const REPO_SECTIONS = new Set(["wiki", "chat"]);

/**
 * Where `/orgs/<orgId>/<path…>` now lives: the Workspace, Settings and its two sections, or a
 * repository's page, its wiki and a wiki page, its chat address and a chat, the repository named
 * by `fullNameOf` (its stored name, or null outside the Workspace). null for any path no page
 * ever had, for a repository the Workspace does not hold, and for a "." or ".." where an id or a
 * page's name goes: a URL parser would collapse it.
 */
export function movedAddress(
  path: readonly string[],
  fullNameOf: (repoId: string) => string | null,
): string | null {
  const [first, ...rest] = path;
  if (first === undefined) return workspacePath();
  if (first === "settings") {
    if (rest.length === 0) return settingsPath();
    if (rest.length > 1) return null;
    if (rest[0] === "members") return membersPath();
    return rest[0] === "organization" ? organizationSettingsPath() : null;
  }
  const [repoId, section, item, ...extra] = rest;
  if (first !== "repos" || repoId === undefined || extra.length > 0) return null;
  if (!isPathSegment(repoId) || (item !== undefined && !isPathSegment(item))) return null;
  const fullName = fullNameOf(repoId);
  if (fullName === null) return null;
  const page = repoPagePath(fullName);
  if (section === undefined) return page;
  if (!REPO_SECTIONS.has(section)) return null;
  return item === undefined
    ? `${page}/${section}`
    : `${page}/${section}/${encodeURIComponent(item)}`;
}

/** `path` with every value of `query` after it, in order; `path` alone for none. */
export function withQuery(
  path: string,
  query: Record<string, string | string[] | undefined>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    for (const each of value === undefined ? [] : [value].flat()) search.append(key, each);
  }
  const text = search.toString();
  return text === "" ? path : `${path}?${text}`;
}
