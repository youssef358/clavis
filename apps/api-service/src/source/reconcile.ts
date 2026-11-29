import { and, eq } from "drizzle-orm";
import type { RepoCache } from "../clone/repo-cache.js";
import { withOrgContext, type Db } from "../db/client.js";
import { repos, workspaceRepos } from "../db/schema.js";
import { quarantinePublicRevisions, restorePublicRevisions } from "../wiki/store.js";
import type { RepoRow, SourceDeps, SourceResolution } from "./resolve.js";

export interface ReconcileDeps extends SourceDeps {
  repoCache: Pick<RepoCache, "purgeRepo">;
}

/** The repository, read through this Organization's Workspace entry; null without one. */
export async function loadWorkspaceRepo(
  db: Db,
  orgId: string,
  repoId: string,
): Promise<RepoRow | null> {
  const rows = await withOrgContext(db, orgId, (tx) =>
    tx
      .select({
        id: repos.id,
        githubId: repos.githubId,
        fullName: repos.fullName,
        visibility: repos.visibility,
        defaultBranch: repos.defaultBranch,
      })
      .from(workspaceRepos)
      .innerJoin(repos, eq(repos.id, workspaceRepos.repoId))
      .where(and(eq(workspaceRepos.orgId, orgId), eq(workspaceRepos.repoId, repoId)))
      .limit(1),
  );
  return rows[0] ?? null;
}

/**
 * Writes down what source resolution saw: the repository's visibility and
 * default branch (on the global `repos` row, which only this reconciliation
 * updates once the row exists) and whether this Organization's Workspace entry
 * works.
 */
async function recordSource(
  db: Db,
  target: { orgId: string; repoId: string },
  seen: { visibility: "public" | "private"; defaultBranch: string | null; working: boolean },
): Promise<void> {
  await withOrgContext(db, target.orgId, async (tx) => {
    await tx
      .update(repos)
      .set({
        visibility: seen.visibility,
        ...(seen.defaultBranch === null ? {} : { defaultBranch: seen.defaultBranch }),
      })
      .where(eq(repos.id, target.repoId));
    await tx
      .update(workspaceRepos)
      .set({ status: seen.working ? "active" : "broken" })
      .where(and(eq(workspaceRepos.orgId, target.orgId), eq(workspaceRepos.repoId, target.repoId)));
  });
}

/**
 * Whether reconciling `source` against `stored`, the visibility the row held
 * before, would restore the repository's quarantined public revisions: it was
 * stored private and now reads publicly. The anonymous read cannot tell whether
 * it is still the same repository (another public one may have taken its name),
 * so only a path that compares GitHub ids first, a Refresh, may let preflight
 * restore them.
 */
export function restoresPublicWiki(
  stored: "public" | "private",
  source: SourceResolution,
): boolean {
  return stored === "private" && source.kind === "public";
}

/**
 * Reconciles visibility with what resolution just proved, every time rather
 * than only on a change: the visibility write, the quarantine and the restore
 * are idempotent, so a preflight or a chat start that crashed half-way is
 * completed by the next one instead of leaving the repository public with its
 * revisions quarantined.
 *
 * Unavailable counts as a flip to private: a repository that can no longer be
 * cloned does not keep its last good public wiki. The visibility is written
 * first: serving and publishRevision both go by it, so from then on no public
 * revision is served, and one that another run publishes concurrently is
 * quarantined by publishRevision's own visibility check.
 *
 * The cache is purged when access is lost (unavailable), so a revoked grant
 * leaves no source on disk, and when the repository has just turned private:
 * `stored`, the visibility the row held before this call reconciled it, was
 * public and the source now resolves private. A repository that was already
 * private is never purged here: that would throw away, on every call, the
 * checkouts this and other runs are reading or about to reuse. Once the
 * visibility is written, a retry reads private and no longer sees the edge, so
 * the purge comes straight after that write, before the quarantine: a
 * quarantine that fails and is retried does not skip it.
 */
export async function reconcileVisibility(
  deps: ReconcileDeps,
  target: { orgId: string; repoId: string },
  stored: "public" | "private",
  source: SourceResolution,
): Promise<void> {
  await recordSource(deps.db, target, {
    visibility: source.kind === "public" ? "public" : "private",
    defaultBranch: source.kind === "unavailable" ? null : source.head.defaultBranch,
    working: source.kind !== "unavailable",
  });
  if (source.kind === "public") {
    await restorePublicRevisions(deps.db, target.repoId);
    return;
  }
  if (source.kind === "unavailable" || stored === "public") {
    await deps.repoCache.purgeRepo(target.repoId);
  }
  await quarantinePublicRevisions(deps.db, target.repoId);
}
