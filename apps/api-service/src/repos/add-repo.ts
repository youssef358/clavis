import { and, eq } from "drizzle-orm";
import { withOrgContext, type Db } from "../db/client.js";
import { repos, workspaceRepos } from "../db/schema.js";
import type { GithubClient, GithubRepoMetadata } from "../github/client.js";
import { parseRepoRef, type RepoRef } from "../github/repo-ref.js";
import { listInstallations, type InstallationRecord } from "../github/installations.js";
import { readPublicly, type PublicReadAccess } from "../github/public-reads.js";
import { getServingRevision } from "../wiki/store.js";

export type LookupRepoResult =
  | { ok: true; meta: GithubRepoMetadata }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "installation_required" };

export type AddRepoFailure =
  | { ok: false; reason: "invalid_ref" }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "installation_required" }
  | { ok: false; reason: "too_large"; sizeKb: number; limitKb: number }
  | { ok: false; reason: "no_public_wiki" };

export type AddRepoResult =
  { ok: true; created: boolean; repoId: string; repo: GithubRepoMetadata } | AddRepoFailure;

export interface LookupRepoDeps {
  db: Db;
  github: GithubClient;
  /** The credentials a public repository's metadata may be read with (readPublicly). */
  publicReads: PublicReadAccess;
}

export interface AddRepoDeps extends LookupRepoDeps {
  maxRepoSizeKb: number;
}

/** The first of the organization's own installations that can see the repo. */
async function findThroughInstallations(
  github: GithubClient,
  installations: InstallationRecord[],
  { owner, repo }: RepoRef,
): Promise<GithubRepoMetadata | null> {
  for (const { installationId } of installations) {
    const meta = await github.getRepoAsInstallation(installationId, owner, repo);
    if (meta) return meta;
  }
  return null;
}

/**
 * Finds a repository the way this Organization may reach it: publicly, then
 * through the Organization's own installations. Adding a repository and Refresh
 * both call it, so both see exactly the same repositories.
 */
export async function lookupRepo(
  deps: LookupRepoDeps,
  orgId: string,
  ref: RepoRef,
): Promise<LookupRepoResult> {
  // listInstallations is RLS-scoped, so another org's installation is never
  // consulted.
  const installations = await listInstallations(deps.db, orgId);
  const meta = await readPublicly(
    deps.publicReads,
    installations.map(({ installationId }) => installationId),
    (reader) => deps.github.getRepo(reader, ref.owner, ref.repo),
  );
  // Only a public answer is taken here. The installation that read it may have
  // been granted a private repository, Clavis's own installation among them,
  // and no Organization reaches a private repository but through its own.
  if (meta && meta.visibility === "public") return { ok: true, meta };

  // Anything private, and anything the public read cannot see, must be visible
  // to one of this organization's own installations: the same access cloning
  // will need. Without an installation, GitHub's 404 cannot tell "private" from
  // "does not exist". Private is the likelier reason, so ask for an
  // installation; the HTTP message also tells the caller to check the name.
  if (installations.length === 0) return { ok: false, reason: "installation_required" };
  const found = await findThroughInstallations(deps.github, installations, ref);
  return found ? { ok: true, meta: found } : { ok: false, reason: "not_found" };
}

/**
 * The columns of a `repos` row that GitHub's answer refreshes at every add and Refresh.
 *
 * GitHub's description, language and stars are recorded only when GitHub says the repository
 * is public, and are null otherwise. Only the public listing reads them, and it lists public
 * repositories only; the row's own visibility can still say public for a repository that has
 * just turned private, until preflight records the change, and the listing must not show that
 * repository's private words meanwhile. The next add or Refresh that finds it public again
 * records them again.
 */
function metadataColumns(meta: GithubRepoMetadata) {
  const isPublic = meta.visibility === "public";
  return {
    fullName: meta.fullName,
    defaultBranch: meta.defaultBranch,
    description: isPublic ? meta.description : null,
    language: isPublic ? meta.language : null,
    stars: isPublic ? meta.stars : null,
  };
}

/**
 * Brings an existing `repos` row up to date with GitHub: its name, default
 * branch, description, language and stars. github_id stays the identity, so a
 * rename updates the row instead of duplicating it. The description, language
 * and stars are written as null when GitHub says the repository is not public
 * (see metadataColumns), so the public listing never shows a private
 * repository's words.
 *
 * Visibility is deliberately not written here: once the row exists, preflight
 * is its only writer, and it re-checks visibility on every run. Preflight
 * decides visibility the way serving needs it, by an anonymous git ls-remote
 * rather than by what the user's token or an installation can see. It writes
 * the column in the same step as the quarantine, restore or purge that the
 * value implies; a write from here would change the column without them.
 */
export async function recordRepoMetadata(
  db: Db,
  repoId: string,
  meta: GithubRepoMetadata,
): Promise<void> {
  await db.update(repos).set(metadataColumns(meta)).where(eq(repos.id, repoId));
}

export interface AddRepoOptions {
  /**
   * For an add that starts no Generation: adds only a public repository whose public wiki is
   * served now, and creates no `repos` row. An entry already in the Workspace keeps its status.
   */
  servedPublicWikiOnly?: boolean;
}

/**
 * The add without a Generation, once the usual checks passed. GitHub must call the repository
 * public, and an anonymous reader must be served a revision of it: a repository Clavis has no
 * row for has no wiki, so nothing is written until both hold. The row's metadata is brought up
 * to date as any add does it. An entry already in the Workspace keeps its status: only a
 * Generation re-checks a broken one.
 */
async function linkServedPublicWiki(
  db: Db,
  orgId: string,
  userId: string,
  meta: GithubRepoMetadata,
): Promise<AddRepoResult> {
  const refused = { ok: false, reason: "no_public_wiki" } as const;
  if (meta.visibility !== "public") return refused;
  const [known] = await db
    .select({ id: repos.id })
    .from(repos)
    .where(eq(repos.githubId, meta.githubId))
    .limit(1);
  if (!known) return refused;
  if (!(await getServingRevision(db, { orgId: null, repoId: known.id }))) return refused;

  await recordRepoMetadata(db, known.id, meta);
  const linked = await withOrgContext(db, orgId, (tx) =>
    tx
      .insert(workspaceRepos)
      .values({ orgId, repoId: known.id, addedBy: userId })
      .onConflictDoNothing({ target: [workspaceRepos.orgId, workspaceRepos.repoId] })
      .returning({ id: workspaceRepos.id }),
  );
  return { ok: true, created: linked.length > 0, repoId: known.id, repo: meta };
}

/**
 * Adds a repository to an Organization's Workspace.
 *
 * Public repositories need no GitHub App installation — a public clone needs no
 * token — so an org can get a wiki immediately. Private repositories come in
 * only through the organization's own installation, because nothing else can
 * see them or, later, clone them. With `servedPublicWikiOnly`, it adds only a public repository
 * whose public wiki is served (linkServedPublicWiki), for an add that starts no Generation.
 */
export async function addRepoToWorkspace(
  deps: AddRepoDeps,
  orgId: string,
  userId: string,
  ref: string,
  options: AddRepoOptions = {},
): Promise<AddRepoResult> {
  const parsed = parseRepoRef(ref);
  if (!parsed) return { ok: false, reason: "invalid_ref" };

  const found = await lookupRepo(deps, orgId, parsed);
  if (!found.ok) return found;
  const meta = found.meta;

  if (meta.sizeKb > deps.maxRepoSizeKb) {
    return { ok: false, reason: "too_large", sizeKb: meta.sizeKb, limitKb: deps.maxRepoSizeKb };
  }
  if (options.servedPublicWikiOnly) return linkServedPublicWiki(deps.db, orgId, userId, meta);

  // `repos` is global and RLS-free: one row per GitHub repository, shared by
  // every org that adds it. Only the workspace link is org-scoped.
  const existing = await deps.db
    .select({ id: repos.id })
    .from(repos)
    .where(eq(repos.githubId, meta.githubId))
    .limit(1);

  let repoId = existing[0]?.id;
  if (repoId) {
    await recordRepoMetadata(deps.db, repoId, meta);
  } else {
    const inserted = await deps.db
      .insert(repos)
      .values({ githubId: meta.githubId, visibility: meta.visibility, ...metadataColumns(meta) })
      .returning({ id: repos.id });
    repoId = inserted[0]!.id;
  }

  const created = await withOrgContext(deps.db, orgId, async (tx) => {
    const linked = await tx
      .insert(workspaceRepos)
      .values({ orgId, repoId, addedBy: userId })
      .onConflictDoNothing({ target: [workspaceRepos.orgId, workspaceRepos.repoId] })
      .returning({ id: workspaceRepos.id });
    if (linked.length > 0) return true;

    // Already in the Workspace. Re-adding is how a user says "I fixed it" after
    // preflight marked the entry broken (a revoked grant, a deleted repo), so
    // the entry is active again; the Generation this add starts re-checks that.
    await tx
      .update(workspaceRepos)
      .set({ status: "active" })
      .where(and(eq(workspaceRepos.orgId, orgId), eq(workspaceRepos.repoId, repoId)));
    return false;
  });

  return { ok: true, created, repoId, repo: meta };
}
