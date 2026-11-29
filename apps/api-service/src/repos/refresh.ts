import { and, eq } from "drizzle-orm";
import { withOrgContext } from "../db/client.js";
import { repos, workspaceRepos } from "../db/schema.js";
import { isUuid } from "../db/uuid.js";
import { parseRepoRef } from "../github/repo-ref.js";
import { lookupRepo, recordRepoMetadata, type AddRepoDeps } from "./add-repo.js";

export type RefreshRepoResult =
  | { ok: true; repoId: string }
  | { ok: false; reason: "not_in_workspace" }
  | { ok: false; reason: "replaced" }
  | { ok: false; reason: "too_large"; sizeKb: number; limitKb: number };

/**
 * Checks a Refresh before it starts a Generation. A Refresh needs exactly what
 * an add needs (`AddRepoDeps`) and re-runs the add's lookup on the stored name.
 *
 * Three answers stop it:
 *  - the repository is not in this Organization's Workspace;
 *  - the name now belongs to a different GitHub repository (github_id differs:
 *    renamed away, and the name reused). Generating would document a stranger's
 *    code under this entry;
 *  - the repository grew past the size Guardrail.
 *
 * When neither the user nor the Organization's installations can see the
 * repository any more, the Refresh still goes ahead. Preflight is where a
 * revoked grant, a deletion or a public→private flip is recorded — the entry
 * marked broken, public revisions quarantined, checkouts purged — and the user
 * is told why in a notification. Refusing here would skip all of that and
 * keep a now-private repository's public wiki published: a leak the refresh
 * path must close, not preserve.
 */
export async function refreshRepo(
  deps: AddRepoDeps,
  orgId: string,
  repoId: string,
): Promise<RefreshRepoResult> {
  // Anything else would reach the uuid column as a Postgres error, not as "no
  // such entry".
  if (!isUuid(repoId)) return { ok: false, reason: "not_in_workspace" };

  const [stored] = await withOrgContext(deps.db, orgId, (tx) =>
    tx
      .select({ githubId: repos.githubId, fullName: repos.fullName })
      .from(workspaceRepos)
      .innerJoin(repos, eq(repos.id, workspaceRepos.repoId))
      .where(and(eq(workspaceRepos.orgId, orgId), eq(workspaceRepos.repoId, repoId)))
      .limit(1),
  );
  if (!stored) return { ok: false, reason: "not_in_workspace" };

  const ref = parseRepoRef(stored.fullName);
  if (!ref) throw new Error(`repos.full_name ${JSON.stringify(stored.fullName)} is not owner/name`);

  const found = await lookupRepo(deps, orgId, ref);
  if (!found.ok) return { ok: true, repoId };

  if (found.meta.githubId !== stored.githubId) return { ok: false, reason: "replaced" };

  // A rename is followed by GitHub's redirect from the old name; record it.
  await recordRepoMetadata(deps.db, repoId, found.meta);

  if (found.meta.sizeKb > deps.maxRepoSizeKb) {
    return {
      ok: false,
      reason: "too_large",
      sizeKb: found.meta.sizeKb,
      limitKb: deps.maxRepoSizeKb,
    };
  }
  return { ok: true, repoId };
}
