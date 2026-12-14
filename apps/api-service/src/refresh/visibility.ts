import { and, eq, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { EmptyRemoteError, GitCommandError, lsRemoteHead, type RemoteHead } from "../clone/git.js";
import { withOrgContext } from "../db/client.js";
import { repos } from "../db/schema.js";
import type { ReconcileDeps } from "../source/reconcile.js";
import { quarantinePublicRevisions } from "../wiki/store.js";

export type VisibilityDeps = Pick<ReconcileDeps, "db" | "gitUrlFor" | "repoCache">;

/**
 * What an anonymous read of a public wiki's repository found: still public,
 * with its head; refused, so its wiki was quarantined; or nothing either way,
 * because git failed for another reason (network, timeout, no commits).
 */
export type VisibilityCheck =
  { kind: "public"; head: RemoteHead } | { kind: "quarantined" } | { kind: "unreachable" };

/**
 * The public wikis whose repository was not read anonymously in the last
 * `intervalMs`, or never: every public repository with a published wiki.
 * After days offline they are all due, so the first tick reads them all.
 */
export async function dueForVisibility(
  db: VisibilityDeps["db"],
  now: Date,
  intervalMs: number,
): Promise<string[]> {
  const since = new Date(now.getTime() - intervalMs);
  const rows = await withOrgContext(db, null, (tx) =>
    tx
      .select({ id: repos.id })
      .from(repos)
      .where(
        and(
          eq(repos.visibility, "public"),
          isNotNull(repos.publishedRevisionId),
          or(isNull(repos.visibilityCheckedAt), lt(repos.visibilityCheckedAt, since)),
        ),
      )
      .orderBy(sql`${repos.visibilityCheckedAt} ASC NULLS FIRST`, repos.id),
  );
  return rows.map((row) => row.id);
}

/**
 * Reads the repository anonymously, as anyone on the internet would. A
 * refusal means it turned private or is gone: its visibility is written
 * private first, so nothing serves its public wiki from then on, its checkout
 * is purged, and its public revisions are quarantined. The same effects as a
 * preflight that sees the flip, without any Organization's Workspace entry,
 * which only that Organization's own runs update.
 *
 * Never restores a wiki: an anonymous read cannot tell whether a public
 * repository under the name is still the same one. A member's Refresh, which
 * compares GitHub ids first, does. A network error changes nothing.
 */
export async function checkVisibility(
  deps: VisibilityDeps,
  repoId: string,
): Promise<VisibilityCheck> {
  const { db } = deps;
  const [repo] = await withOrgContext(db, null, (tx) =>
    tx.select({ fullName: repos.fullName }).from(repos).where(eq(repos.id, repoId)),
  );
  if (repo === undefined) return { kind: "unreachable" };

  let head: RemoteHead | null;
  try {
    head = await lsRemoteHead(deps.gitUrlFor(repo.fullName), null);
  } catch (error) {
    if (error instanceof GitCommandError || error instanceof EmptyRemoteError) {
      return { kind: "unreachable" };
    }
    throw error;
  }

  if (head !== null) {
    await withOrgContext(db, null, (tx) =>
      tx
        .update(repos)
        .set({ visibilityCheckedAt: sql`now()` })
        .where(eq(repos.id, repoId)),
    );
    return { kind: "public", head };
  }

  await withOrgContext(db, null, (tx) =>
    tx
      .update(repos)
      .set({ visibility: "private", visibilityCheckedAt: sql`now()` })
      .where(eq(repos.id, repoId)),
  );
  await deps.repoCache.purgeRepo(repoId);
  await quarantinePublicRevisions(db, repoId);
  return { kind: "quarantined" };
}
