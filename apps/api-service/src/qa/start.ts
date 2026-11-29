import { eq } from "drizzle-orm";
import { EmptyRemoteError } from "../clone/git.js";
import type { RepoCache } from "../clone/repo-cache.js";
import { withOrgContext, type Db } from "../db/client.js";
import { wikiRevisions } from "../db/schema.js";
import { isUuid } from "../db/uuid.js";
import { redactForLog } from "../llm/redact.js";
import {
  loadWorkspaceRepo,
  reconcileVisibility,
  restoresPublicWiki,
  type ReconcileDeps,
} from "../source/reconcile.js";
import { resolveSource, type RepoRow, type SourceResolution } from "../source/resolve.js";
import { getServingRevision } from "../wiki/store.js";
import type { RevisionRef } from "../wiki/types.js";
import { ensurePinnedCheckout } from "./checkout.js";
import { createChatSession, type ChatTarget, type StoredSession } from "./sessions.js";

export interface ChatStartDeps extends ReconcileDeps {
  /** Purged on a flip to private, as preflight purges it, and warmed with the pinned commit. */
  repoCache: RepoCache;
}

export type ChatStartResult =
  | { kind: "started"; session: StoredSession }
  | { kind: "not_in_workspace" }
  | { kind: "no_wiki" }
  | { kind: "refresh_required" };

/** The commit a revision was generated from, read in the Organization's context. */
async function pinnedCommit(db: Db, orgId: string, revision: RevisionRef): Promise<string> {
  // A public revision's row is visible in any Organization's context too.
  const rows = await withOrgContext(db, orgId, (tx) =>
    tx
      .select({ commitSha: wikiRevisions.commitSha })
      .from(wikiRevisions)
      .where(eq(wikiRevisions.id, revision.revisionId))
      .limit(1),
  );
  const row = rows[0];
  if (!row) throw new Error(`revision ${revision.revisionId} is not visible to ${orgId}`);
  return row.commitSha;
}

/**
 * Starts cloning the pinned commit into the shared repo cache and does not
 * wait for it, so the session's first question usually finds the checkout
 * ready. The clone gets no signal: it outlives the request, and an answer that
 * needs the checkout meanwhile joins the same clone (ensurePinnedCheckout: a
 * private revision's clone uses a fresh installation token, minted only on a
 * cache miss; a public one clones anonymously). A failure is logged once,
 * redacted, and never thrown: each answer asks for the checkout again, and
 * answers from the wiki alone when it cannot have it.
 */
function prewarm(
  deps: ChatStartDeps,
  pinned: { orgId: string; repo: RepoRow; revision: RevisionRef; commitSha: string },
): void {
  const { orgId, repo, revision, commitSha } = pinned;
  ensurePinnedCheckout(deps, {
    orgId,
    repoId: repo.id,
    fullName: repo.fullName,
    commitSha,
    private: revision.orgId !== null,
  }).catch((error: unknown) => {
    console.error(
      `chat: the checkout of repository ${repo.id} at ${commitSha} could not be prepared:`,
      redactForLog(error),
    );
  });
}

/**
 * Starts a Chat Session for a member on a repository of the Organization's
 * Workspace, pinned to the Wiki Revision the repository serves now.
 *
 * In order: the Workspace entry; the source, resolved as preflight resolves it
 * (an empty repository has no wiki: `no_wiki`, with nothing reconciled); a
 * repository stored private that now reads publicly is `refresh_required`,
 * with nothing written: reconciling would restore its quarantined public wiki,
 * and only a Refresh checks first that it is still the same repository; the
 * visibility reconciled exactly as preflight does it (the visibility written,
 * public revisions quarantined or restored, the cache purged on a flip to
 * private or a lost grant, an unreadable entry marked broken), so a session
 * never pins a public wiki of a repository that has turned private; the served
 * revision, which getServingRevision alone decides, else `no_wiki`. Who pays for
 * the answers is decided by each answer: a private revision is answered on the
 * Organization's LLM Configuration when it has one, on Clavis's key otherwise.
 * Then the session is stored and, unless the source is unavailable, the pinned
 * commit's checkout started in the background.
 *
 * An unavailable source still starts a session on the Organization's private
 * revision, when it has one: a broken Workspace entry does not hide it, and
 * each answer then says it could read the wiki only.
 *
 * Throws when the visibility check cannot complete (git or GitHub
 * unreachable): the route answers 503 rather than pin a wiki whose repository
 * may have turned private.
 */
export async function startChatSession(
  deps: ChatStartDeps,
  target: ChatTarget,
): Promise<ChatStartResult> {
  const { db } = deps;
  const { orgId, repoId } = target;
  // A repository id that is not a uuid names no Workspace entry; Postgres would refuse the cast.
  if (!isUuid(repoId)) return { kind: "not_in_workspace" };
  const repo = await loadWorkspaceRepo(db, orgId, repoId);
  if (repo === null) return { kind: "not_in_workspace" };

  let source: SourceResolution;
  try {
    source = await resolveSource(deps, { orgId, repo });
  } catch (error) {
    // Nobody has pushed a commit yet, so no wiki can have been generated.
    if (error instanceof EmptyRemoteError) return { kind: "no_wiki" };
    throw error;
  }
  // repo.visibility is still what the row held before this start reconciled it.
  if (restoresPublicWiki(repo.visibility, source)) return { kind: "refresh_required" };
  await reconcileVisibility(deps, { orgId, repoId }, repo.visibility, source);

  const revision = await getServingRevision(db, { orgId, repoId });
  if (revision === null) return { kind: "no_wiki" };

  const commitSha = source.kind === "unavailable" ? null : await pinnedCommit(db, orgId, revision);
  const session = await createChatSession(db, { ...target, revisionId: revision.revisionId });
  if (commitSha !== null) prewarm(deps, { orgId, repo, revision, commitSha });
  return { kind: "started", session };
}
