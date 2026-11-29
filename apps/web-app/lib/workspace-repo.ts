import "server-only";
import { workspaceRepoName, type WorkspaceRepoName } from "@clavis/shared";
import { notFound, permanentRedirect } from "next/navigation";
import { cache } from "react";
import { apiGet } from "@/lib/api/server";
import { requireMember, type OrganizationContext } from "@/lib/organizations";
import { isPathSegment } from "@/lib/wiki/route";
import { workspaceRepoApiPath } from "@/lib/workspace";

/**
 * The entry of the Organization's Workspace that `owner`/`repo` names, or null when it holds no
 * repository by that name (or the name cannot be one: "." and ".." would climb out of the API's
 * path). api-service compares names without case and, among entries sharing a name, answers the
 * one added last. Memoised per request, so a layout and its page ask once.
 */
export const getWorkspaceRepo = cache(
  async (orgId: string, owner: string, repo: string): Promise<WorkspaceRepoName | null> => {
    if (!isPathSegment(owner) || !isPathSegment(repo)) return null;
    return apiGet(workspaceRepoApiPath(orgId, owner, repo), workspaceRepoName, {
      session: true,
    });
  },
);

/** Whether the address's `owner`/`repo` spells the entry's name as the Workspace stores it. */
export function isStoredSpelling(
  found: WorkspaceRepoName,
  params: { owner: string; repo: string },
): boolean {
  return found.fullName === `${params.owner}/${params.repo}`;
}

/** What every page of a Workspace repository knows: the member, and the repository. */
export interface WorkspaceRepoContext extends OrganizationContext {
  repo: WorkspaceRepoName;
}

/**
 * For every page under /repos/[owner]/[repo]: the member (or a redirect to sign in, back to this
 * page) and the Workspace entry its address names. `pathOf` builds the page's own address from a
 * repository's "owner/name": with the name as asked for sign-in's way back, with the stored name
 * for the move. A name the Workspace does not hold is not found; one spelt in another case moves
 * permanently to the stored spelling, so each page has one address.
 */
export async function requireWorkspaceRepo(
  params: { owner: string; repo: string },
  pathOf: (fullName: string) => string,
): Promise<WorkspaceRepoContext> {
  const context = await requireMember(pathOf(`${params.owner}/${params.repo}`));
  const found = await getWorkspaceRepo(context.organization.id, params.owner, params.repo);
  if (!found) notFound();
  if (!isStoredSpelling(found, params)) permanentRedirect(pathOf(found.fullName));
  return { ...context, repo: found };
}
