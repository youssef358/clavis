import { workspaceRepoList } from "@clavis/shared";
import { notFound, permanentRedirect } from "next/navigation";
import { apiGet } from "@/lib/api/server";
import { movedAddress, withQuery } from "@/lib/moved-addresses";
import { requireMember } from "@/lib/organizations";
import { workspaceApiPath } from "@/lib/workspace";

/**
 * The addresses that named the Organization (/orgs/<orgId>/…), which now comes from the
 * session. Its member moves permanently to the page's new address, the query kept; signed out,
 * they sign in first and come back here. Another Organization's address, a repository outside
 * the Workspace and any path no page had are not found. A wiki's raw files never reach this
 * page: next.config.ts rewrites them to api-service first.
 */
export default async function MovedAddressPage({
  params,
  searchParams,
}: PageProps<"/orgs/[orgId]/[[...path]]">) {
  const { orgId, path = [] } = await params;
  const query = await searchParams;
  const old = `/orgs/${[orgId, ...path].map(encodeURIComponent).join("/")}`;
  const { organization } = await requireMember(withQuery(old, query));
  if (organization.id !== orgId) notFound();

  // A repository's old address names it by id: its new one by the name the Workspace stores.
  const list =
    path[0] === "repos"
      ? await apiGet(workspaceApiPath(orgId), workspaceRepoList, { session: true })
      : null;
  const moved = movedAddress(
    path,
    (repoId) => list?.repos.find((entry) => entry.repoId === repoId)?.fullName ?? null,
  );
  if (moved === null) notFound();
  permanentRedirect(withQuery(moved, query));
}
