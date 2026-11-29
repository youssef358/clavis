import { repoPagePath, workspacePath } from "@/lib/workspace";

// The breadcrumbs of a member's pages: where a page sits in the Workspace, from
// the Workspace down. Importable by Server and Client Components alike: nothing here reads.

/** One step of a page's breadcrumbs. The last step is the page itself, which has no link. */
export interface TrailEntry {
  label: string;
  href?: string;
}

/** The Workspace, first in every trail. */
export function workspaceTrail(): TrailEntry[] {
  return [{ label: "Workspace", href: workspacePath() }];
}

/** The Workspace, then a repository of it: the trail above a repository's own pages. */
export function repoTrail(fullName: string): TrailEntry[] {
  return [...workspaceTrail(), { label: fullName, href: repoPagePath(fullName) }];
}
