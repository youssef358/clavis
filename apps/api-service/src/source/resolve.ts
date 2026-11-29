import { lsRemoteHead, type RemoteHead } from "../clone/git.js";
import type { Db } from "../db/client.js";
import type { GithubClient } from "../github/client.js";
import { listInstallations } from "../github/installations.js";

/** The `repos` columns source resolution reads. `repos` is global: one row per GitHub repository. */
export interface RepoRow {
  id: string;
  /** GitHub's id, stable across renames: the repository's identity. */
  githubId: string;
  fullName: string;
  visibility: "public" | "private";
  defaultBranch: string;
}

/**
 * Where a repository's source can be read from right now.
 *  - public: an anonymous `git ls-remote` succeeded, so anyone can read it;
 *  - private: anonymous access failed, and one of the Organization's own
 *    installations can see this very repository (same GitHub id) and read it;
 *  - unavailable: neither — deleted, private with no covering installation, a
 *    grant that was revoked, or an App that was uninstalled. GitHub answers
 *    these identically, so neither can we.
 */
export type SourceResolution =
  | { kind: "public"; head: RemoteHead }
  | { kind: "private"; head: RemoteHead; installationId: string }
  | { kind: "unavailable" };

export interface SourceDeps {
  db: Db;
  github: GithubClient;
  /** Production: githubGitUrl. Tests map names to local fixtures. */
  gitUrlFor: (fullName: string) => string;
}

/**
 * No installation of the Organization can read the repository any more (a revoked grant, not a
 * transient error). Its message says which installations were asked and why each was passed over.
 * The pipeline's activities report it as the user-fixable failure `source_unavailable`
 * (toActivityFailure, src/generation/failures.ts).
 */
export class SourceUnavailableError extends Error {}

/**
 * A GitHub repository's HTTPS git URL: `gitUrlFor` in every process that reads GitHub, for
 * anonymous and token-carrying git calls alike.
 */
export function githubGitUrl(fullName: string): string {
  return `https://github.com/${fullName}.git`;
}

function ownerAndName(repo: RepoRow): { owner: string; name: string } {
  const [owner, name, ...rest] = repo.fullName.split("/");
  if (!owner || !name || rest.length > 0) {
    throw new Error(`repository ${repo.id} has a malformed full name: "${repo.fullName}"`);
  }
  return { owner, name };
}

/**
 * The Organization's own installations that can see this repository today,
 * `preferred` first. Which installation covers a repository can change at any
 * time — its owner edits the grants on github.com — so this is asked of GitHub
 * on every call, never remembered. `listInstallations` is RLS-scoped, so
 * another Organization's installation is never consulted, even when
 * `preferred` names one. An installation GitHub no longer knows (the App was
 * uninstalled) answers like one that cannot see the repository.
 *
 * GitHub answers for whatever repository holds the name today. A different
 * GitHub id means the repository was renamed and its old name reused: that is
 * another repository, which this entry must never read.
 *
 * Each installation passed over is noted in `passedOver`, for the failure's
 * diagnostics.
 */
async function* coveringInstallations(
  deps: SourceDeps,
  target: { orgId: string; repo: RepoRow; preferred: string | null },
  passedOver: string[] = [],
): AsyncGenerator<string> {
  const { owner, name } = ownerAndName(target.repo);
  const ids = (await listInstallations(deps.db, target.orgId)).map((i) => i.installationId);
  const ordered =
    target.preferred !== null && ids.includes(target.preferred)
      ? [target.preferred, ...ids.filter((id) => id !== target.preferred)]
      : ids;
  for (const installationId of ordered) {
    const meta = await deps.github.getRepoAsInstallation(installationId, owner, name);
    if (meta === null) {
      passedOver.push(`installation ${installationId} cannot see it`);
    } else if (meta.githubId !== target.repo.githubId) {
      passedOver.push(
        `installation ${installationId} sees another repository (GitHub id ${meta.githubId})`,
      );
    } else {
      yield installationId;
    }
  }
}

/**
 * Decides where the repository's source comes from, and reads its default
 * branch and HEAD commit from the git server.
 *
 * Public is tried first and anonymously: success proves anyone can read the
 * repository right now, whatever the stored visibility says. Only then are the
 * Organization's installations walked. A repository that fails anonymously but
 * that GitHub's API calls public is still resolved as private: only anonymous
 * success makes a revision public. The installation token is minted here and
 * never leaves this function.
 *
 * The anonymous path cannot check the GitHub id: if this repository was
 * renamed and another public repository took its old name, that one is read
 * instead. An accepted limitation: Refresh checks the GitHub id before it
 * starts a Generation; a chat start does not, so it inherits the limitation.
 */
export async function resolveSource(
  deps: SourceDeps,
  target: { orgId: string; repo: RepoRow },
): Promise<SourceResolution> {
  const url = deps.gitUrlFor(target.repo.fullName);
  const anonymous = await lsRemoteHead(url, null);
  if (anonymous !== null) return { kind: "public", head: anonymous };

  for await (const installationId of coveringInstallations(deps, { ...target, preferred: null })) {
    const token = await deps.github.mintInstallationToken(installationId);
    const head = await lsRemoteHead(url, token);
    if (head !== null) return { kind: "private", head, installationId };
  }
  return { kind: "unavailable" };
}

/**
 * A fresh installation token for cloning a private repository. The covering
 * installation is resolved again rather than trusted from an earlier
 * resolution, `preferred` (the one that resolution used) first. Throws
 * SourceUnavailableError when none of the Organization's installations sees
 * the repository any more: a revoked grant, not a transient error. Its message
 * says which installations were asked and why each was passed over.
 */
export async function mintTokenFor(
  deps: SourceDeps,
  target: { orgId: string; repo: RepoRow; preferred: string | null },
): Promise<string> {
  const passedOver: string[] = [];
  const covering = coveringInstallations(deps, target, passedOver);
  const first = await covering.next();
  await covering.return(undefined);
  if (first.done) {
    const asked = passedOver.length > 0 ? passedOver.join("; ") : "it has no installation";
    throw new SourceUnavailableError(
      `no installation of organization ${target.orgId} can read GitHub repository ` +
        `${target.repo.githubId} as ${target.repo.fullName}: ${asked}`,
    );
  }
  return deps.github.mintInstallationToken(first.value);
}
