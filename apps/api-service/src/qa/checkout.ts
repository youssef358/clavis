import type { RepoCache } from "../clone/repo-cache.js";
import { loadWorkspaceRepo } from "../source/reconcile.js";
import { mintTokenFor, SourceUnavailableError, type SourceDeps } from "../source/resolve.js";

/** The commit a Chat Session is pinned to, and where its repository is cloned from. */
export interface PinnedCheckout {
  orgId: string;
  repoId: string;
  fullName: string;
  commitSha: string;
  /**
   * The pinned revision is the Organization's own, so the clone goes through a token of the
   * Organization's installation; a public revision's repository is cloned anonymously.
   */
  private: boolean;
}

/**
 * The checkout of a pinned commit in the shared repo cache, cloned on a miss. A public
 * revision's repository is cloned anonymously; a private one only through the Organization's own
 * installation, resolved again when the clone asks for a token, since which installation covers
 * a repository can change at any time: a repository that left the Workspace, or that no
 * installation reads any more, throws SourceUnavailableError. The token goes to git and nowhere
 * else. No signal: the clone outlives whoever asked for it, and everyone who asks for that commit
 * meanwhile shares it.
 */
export function ensurePinnedCheckout(
  deps: SourceDeps & { repoCache: Pick<RepoCache, "ensureCheckout"> },
  pinned: PinnedCheckout,
): Promise<string> {
  // Only what resolving a token needs reaches the source module: a caller's deps can also carry
  // MASTER_KEY and the Platform Key.
  const source: SourceDeps = { db: deps.db, github: deps.github, gitUrlFor: deps.gitUrlFor };
  return deps.repoCache.ensureCheckout({
    repoId: pinned.repoId,
    commitSha: pinned.commitSha,
    cloneUrl: deps.gitUrlFor(pinned.fullName),
    getToken: () => (pinned.private ? installationToken(source, pinned) : Promise.resolve(null)),
  });
}

async function installationToken(source: SourceDeps, pinned: PinnedCheckout): Promise<string> {
  const repo = await loadWorkspaceRepo(source.db, pinned.orgId, pinned.repoId);
  if (repo === null) {
    throw new SourceUnavailableError(
      `repository ${pinned.repoId} is no longer in organization ${pinned.orgId}'s workspace`,
    );
  }
  return mintTokenFor(source, { orgId: pinned.orgId, repo, preferred: null });
}
