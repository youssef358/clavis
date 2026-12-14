import type { RefreshSchedule, WorkspaceRepoName } from "@clavis/shared";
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
  refreshSchedule: RefreshSchedule;
}

/** The columns a repository's refresh schedule is read from: its own, and the entry's. */
export const scheduleColumns = {
  visibility: repos.visibility,
  publicDueAt: repos.refreshDueAt,
  publicCheckedAt: repos.lastCheckedAt,
  intervalHours: workspaceRepos.refreshIntervalHours,
  privateDueAt: workspaceRepos.refreshDueAt,
  privateCheckedAt: workspaceRepos.lastCheckedAt,
  pausedReason: workspaceRepos.refreshPausedReason,
  entryStatus: workspaceRepos.status,
};

type ScheduleRow = {
  [K in keyof typeof scheduleColumns]: (typeof scheduleColumns)[K]["_"]["data"] | null;
};

/**
 * A repository's refresh schedule as a member sees it: a public repository's
 * is the Platform's, the same in every Workspace; a private one's is this
 * Organization's, with no next check while its entry is broken: none runs
 * until a member's Refresh mends it.
 */
export function scheduleOf(row: ScheduleRow): RefreshSchedule {
  const iso = (date: Date | null) => date?.toISOString() ?? null;
  if (row.visibility === "public") {
    return {
      kind: "public",
      nextDueAt: iso(row.publicDueAt),
      lastCheckedAt: iso(row.publicCheckedAt),
    };
  }
  return {
    kind: "private",
    intervalHours: row.intervalHours,
    nextDueAt: row.entryStatus === "active" ? iso(row.privateDueAt) : null,
    lastCheckedAt: iso(row.privateCheckedAt),
    pausedReason: row.pausedReason,
  };
}

/**
 * The repositories in an Organization's Workspace. workspace_repos is
 * RLS-scoped, so the org context alone keeps every other Organization's
 * entries out; `repos` is global and only joined in for its metadata.
 */
export async function listWorkspaceRepos(db: Db, orgId: string): Promise<WorkspaceRepo[]> {
  const rows = await withOrgContext(db, orgId, (tx) =>
    tx
      .select({
        repoId: workspaceRepos.repoId,
        fullName: repos.fullName,
        defaultBranch: repos.defaultBranch,
        status: workspaceRepos.status,
        ...scheduleColumns,
      })
      .from(workspaceRepos)
      .innerJoin(repos, eq(repos.id, workspaceRepos.repoId)),
  );
  return rows.map((row) => ({
    repoId: row.repoId,
    fullName: row.fullName,
    visibility: row.visibility,
    defaultBranch: row.defaultBranch,
    status: row.status,
    refreshSchedule: scheduleOf(row),
  }));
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
