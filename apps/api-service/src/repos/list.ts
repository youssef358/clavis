import type { WorkspaceRepoName } from "@clavis/shared";
import { and, desc, eq, sql } from "drizzle-orm";
import { withOrgContext, type Db } from "../db/client.js";
import { repos, workspaceRepos } from "../db/schema.js";
import { isUuid } from "../db/uuid.js";

/** One repository in a Workspace, as the API lists it. */
export interface WorkspaceRepo {
  repoId: string;
  fullName: string;
  visibility: "public" | "private";
  defaultBranch: string;
  status: "active" | "broken";
}

/**
 * The repositories in an Organization's Workspace. workspace_repos is
 * RLS-scoped, so the org context alone keeps every other Organization's
 * entries out; `repos` is global and only joined in for its metadata.
 */
export async function listWorkspaceRepos(db: Db, orgId: string): Promise<WorkspaceRepo[]> {
  return withOrgContext(db, orgId, (tx) =>
    tx
      .select({
        repoId: workspaceRepos.repoId,
        fullName: repos.fullName,
        visibility: repos.visibility,
        defaultBranch: repos.defaultBranch,
        status: workspaceRepos.status,
      })
      .from(workspaceRepos)
      .innerJoin(repos, eq(repos.id, workspaceRepos.repoId)),
  );
}

/**
 * Whether the repository is in the Organization's Workspace, broken entries
 * included (a broken entry still serves its last wiki). A `repoId` that is not
 * a uuid is simply not there: it would otherwise reach the uuid column as a
 * Postgres error.
 */
export async function isInWorkspace(db: Db, orgId: string, repoId: string): Promise<boolean> {
  if (!isUuid(repoId)) return false;
  const rows = await withOrgContext(db, orgId, (tx) =>
    tx
      .select({ id: workspaceRepos.id })
      .from(workspaceRepos)
      .where(and(eq(workspaceRepos.orgId, orgId), eq(workspaceRepos.repoId, repoId)))
      .limit(1),
  );
  return rows.length > 0;
}

/**
 * The Workspace entry a page address names (`/repos/<owner>/<name>`). Names compare without
 * case, as GitHub's do, and whole: never a pattern, and a stored name is always exactly
 * `owner/name`, so an owner or name holding a "/" matches nothing. A name is not unique: a
 * renamed repository keeps its old name until a Refresh records the new one, and another may
 * take the old name meanwhile. Among the Workspace's entries with the name, the one added last
 * wins. Broken entries count: they still serve their last wiki. null when the Workspace holds
 * no such name.
 */
export async function findWorkspaceRepo(
  db: Db,
  orgId: string,
  owner: string,
  name: string,
): Promise<WorkspaceRepoName | null> {
  const wanted = `${owner}/${name}`;
  // Postgres refuses a NUL in text, and no stored name holds one.
  if (wanted.includes("\u0000")) return null;
  const [found] = await withOrgContext(db, orgId, (tx) =>
    tx
      .select({ repoId: workspaceRepos.repoId, fullName: repos.fullName })
      .from(workspaceRepos)
      .innerJoin(repos, eq(repos.id, workspaceRepos.repoId))
      .where(and(eq(workspaceRepos.orgId, orgId), sql`lower(${repos.fullName}) = lower(${wanted})`))
      .orderBy(desc(workspaceRepos.createdAt), desc(workspaceRepos.id))
      .limit(1),
  );
  return found ?? null;
}
