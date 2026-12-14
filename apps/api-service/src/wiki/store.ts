import { and, asc, eq, inArray, isNull, notInArray, sql, type SQL } from "drizzle-orm";
import { withOrgContext, type Db, type DbTx } from "../db/client.js";
import {
  repos,
  revisionArtifacts,
  wikiPages,
  wikiRevisions,
  workspaceRepos,
} from "../db/schema.js";
import type { KeySource } from "../llm/models.js";
import { SPEND_WINDOW_MS, type PublicBudget } from "../llm/spend.js";
import type { TokenUsage } from "../llm/usage.js";
import { normalizeCommitSha } from "./identity.js";
import type {
  ArtifactKind,
  Citation,
  ClaimRef,
  Outline,
  PageRecord,
  RevisionIdentity,
  RevisionRef,
} from "./types.js";

/**
 * How long a claim stays exclusive without renewal. Longer than any activity's
 * timeout, and the pipeline renews it as it goes, so only a run that has
 * stopped making progress loses it — and then another run can take the
 * revision over within the hour instead of waiting on it forever.
 */
export const CLAIM_LEASE_MS = 60 * 60 * 1000;

/**
 * The caller no longer holds the revision's claim: the revision was published
 * or failed, or another run took it over after this one's lease expired.
 * Retrying the same write cannot succeed, so the activity layer reports it as
 * non-retryable.
 */
export class ClaimLostError extends Error {
  override name = "ClaimLostError";
}

export type ClaimResult =
  | { kind: "claimed"; revisionId: string }
  | { kind: "published"; revisionId: string }
  | { kind: "busy"; revisionId: string };

function claimLost(ref: ClaimRef): ClaimLostError {
  return new ClaimLostError(`revision ${ref.revisionId} is no longer claimed by ${ref.claimant}`);
}

/** The end of a lease starting now, on the database's clock — the one every expiry check reads. */
function leaseEnd(leaseMs: number): SQL {
  return sql`now() + make_interval(secs => ${leaseMs / 1000}::double precision)`;
}

/** The window every spend limit sums over, as an interval to subtract from the database's now(). */
const SPEND_WINDOW: SQL = sql`make_interval(secs => ${SPEND_WINDOW_MS / 1000}::double precision)`;

/** The revision row while `ref.claimant` still holds it: claimed by it, and still generating. */
function heldBy(ref: ClaimRef): SQL | undefined {
  return and(
    eq(wikiRevisions.id, ref.revisionId),
    eq(wikiRevisions.claimedBy, ref.claimant),
    eq(wikiRevisions.status, "generating"),
  );
}

/** Whether the revision of this repository already ended as a publish does: published or quarantined. */
async function isPublished(tx: DbTx, revisionId: string, repoId: string): Promise<boolean> {
  const [row] = await tx
    .select({ status: wikiRevisions.status })
    .from(wikiRevisions)
    .where(and(eq(wikiRevisions.id, revisionId), eq(wikiRevisions.repoId, repoId)));
  return row?.status === "published" || row?.status === "quarantined";
}

/**
 * Proves the claim and holds it until the transaction ends. FOR SHARE lets
 * parallel page writes go ahead together, while publish, fail and a takeover —
 * which all update the row — wait for them. A write that loses that race reads
 * the row again once the lock is released and fails here, so no page or
 * artifact lands on a revision after it stops generating.
 */
async function holdClaim(tx: DbTx, ref: ClaimRef): Promise<void> {
  const held = await tx
    .select({ id: wikiRevisions.id })
    .from(wikiRevisions)
    .where(heldBy(ref))
    .for("share");
  if (held.length === 0) throw claimLost(ref);
}

/** Every store entry point normalises the SHA here, so no caller can split one commit in two. */
function normalized(identity: RevisionIdentity): RevisionIdentity {
  return { ...identity, commitSha: normalizeCommitSha(identity.commitSha) };
}

function sameIdentity(identity: RevisionIdentity): SQL | undefined {
  return and(
    eq(wikiRevisions.repoId, identity.repoId),
    eq(wikiRevisions.commitSha, identity.commitSha),
    eq(wikiRevisions.generatorVersion, identity.generatorVersion),
    // A public identity must say `org_id IS NULL`: public and private revisions
    // of one commit coexist, and only this picks the public one.
    identity.orgId === null ? isNull(wikiRevisions.orgId) : eq(wikiRevisions.orgId, identity.orgId),
  );
}

/** The published revision with exactly this identity — the revision cache. */
export async function findPublishedRevision(
  db: Db,
  identity: RevisionIdentity,
): Promise<string | null> {
  const key = normalized(identity);
  const rows = await withOrgContext(db, key.orgId, (tx) =>
    tx
      .select({ id: wikiRevisions.id })
      .from(wikiRevisions)
      .where(and(sameIdentity(key), eq(wikiRevisions.status, "published")))
      .limit(1),
  );
  return rows[0]?.id ?? null;
}

/**
 * Claims the revision for `identity` so that only `claimant` writes its pages
 * and publishes it.
 *
 * The identity's partial unique indexes cover every status, so a retry must
 * reuse the existing row, never insert another. One INSERT … ON CONFLICT DO
 * UPDATE decides it atomically: the update reaches the row only when it is
 * free to take — failed, generating under an expired lease or under no lease
 * at all, or already this claimant's (a retried preflight).
 * Otherwise the row is left as it is, and its status says why: published (a
 * cache hit) or generating under someone else's live lease (busy).
 *
 * A generating row without a lease has no claimant that could ever renew it:
 * it was written before the lease columns existed (status defaults to
 * generating, and the lease columns are nullable) or by an insert that went
 * around this function. Without the IS NULL test, `NULL < now()` would leave
 * it busy forever.
 *
 * Every claim starts the revision's content empty. A taken-over row still
 * holds the outline, pages and artifacts of an attempt whose outline may have
 * named other pages, and none of it may leak into this attempt. (A retried
 * preflight re-claims before anything was written, so it loses nothing.)
 *
 * Every claim also records `keySource`, whose key pays for this attempt's model
 * calls, so the usage it records is counted against that key's limits. A row
 * the claim does not take keeps the payer it had. A new public revision also
 * records `budget`, the daily cap its usage counts against; a taken-over one
 * keeps the budget it was created with, so usage already counted under one
 * cap never moves to the other.
 *
 * The spend limits sum a revision's usage at its creation time, over the
 * window of SPEND_WINDOW_MS that ends now. A claim that takes the row dates it
 * now, so what the new attempt records counts in the window it is spent in.
 * The usage already on the row is kept only when the new payer is the row's
 * and the row was created inside the window, where the limits still count it;
 * it then counts on with the new attempt's. Otherwise it starts afresh: a row
 * of another payer holds usage that is not this key's, and a row created
 * before the window holds usage the limits no longer count. So the row's usage
 * is that of every attempt since the last claim that started it afresh: the
 * first, one of another payer, or one a whole window or more after the claim
 * before it.
 *
 * A quarantined identity is refused with a plain Error, which the activity
 * layer leaves retryable. It is a public revision of a repository that turned
 * private; preflight restores it whenever it finds the repository public,
 * before it claims, so only a visibility flip racing this preflight gets here,
 * and the retried preflight reconciles the visibility again first.
 */
export async function claimRevision(
  db: Db,
  identity: RevisionIdentity,
  claimant: string,
  keySource: KeySource,
  budget: PublicBudget = "members",
  leaseMs: number = CLAIM_LEASE_MS,
): Promise<ClaimResult> {
  const key = normalized(identity);
  const isPublic = key.orgId === null;
  return withOrgContext(db, key.orgId, async (tx): Promise<ClaimResult> => {
    const claimed = await tx
      .insert(wikiRevisions)
      .values({
        repoId: key.repoId,
        orgId: key.orgId,
        commitSha: key.commitSha,
        generatorVersion: key.generatorVersion,
        status: "generating",
        keySource,
        scheduleBudget: isPublic && budget === "schedule",
        claimedBy: claimant,
        claimExpiresAt: leaseEnd(leaseMs),
      })
      .onConflictDoUpdate({
        // Postgres infers a partial unique index as the arbiter only when the
        // conflict target repeats the index's predicate.
        target: isPublic
          ? [wikiRevisions.repoId, wikiRevisions.commitSha, wikiRevisions.generatorVersion]
          : [
              wikiRevisions.orgId,
              wikiRevisions.repoId,
              wikiRevisions.commitSha,
              wikiRevisions.generatorVersion,
            ],
        targetWhere: isPublic ? sql`org_id IS NULL` : sql`org_id IS NOT NULL`,
        set: {
          status: "generating",
          keySource,
          claimedBy: claimant,
          claimExpiresAt: leaseEnd(leaseMs),
          createdAt: sql`now()`,
          failureReason: null,
          failedStep: null,
          finishedAt: null,
          modelUsed: null,
          outline: null,
          outlineReplies: null,
          // Every SET expression reads the row as it was, so this compares the old payer and
          // the old creation time.
          tokenUsage: sql`CASE WHEN ${wikiRevisions.keySource} = ${keySource}
              AND ${wikiRevisions.createdAt} > now() - ${SPEND_WINDOW}
            THEN ${wikiRevisions.tokenUsage} END`,
        },
        setWhere: sql`${wikiRevisions.status} = 'failed'
          OR (${wikiRevisions.status} = 'generating'
            AND (${wikiRevisions.claimExpiresAt} IS NULL
              OR ${wikiRevisions.claimExpiresAt} < now()
              OR ${wikiRevisions.claimedBy} = ${claimant}))`,
      })
      .returning({ id: wikiRevisions.id });

    const row = claimed[0];
    if (row) {
      await tx.delete(wikiPages).where(eq(wikiPages.revisionId, row.id));
      await tx.delete(revisionArtifacts).where(eq(revisionArtifacts.revisionId, row.id));
      return { kind: "claimed", revisionId: row.id };
    }

    // The update was skipped, but ON CONFLICT DO UPDATE still locked the row,
    // so the status read here is the one that refused the claim.
    const [existing] = await tx
      .select({ id: wikiRevisions.id, status: wikiRevisions.status })
      .from(wikiRevisions)
      .where(sameIdentity(key));
    if (!existing) {
      throw new Error(
        `revision of repository ${key.repoId} at ${key.commitSha} vanished mid-claim`,
      );
    }
    if (existing.status === "published") return { kind: "published", revisionId: existing.id };
    if (existing.status === "quarantined") {
      throw new Error(
        `revision ${existing.id} is quarantined; restore it before generating this identity again`,
      );
    }
    return { kind: "busy", revisionId: existing.id };
  });
}

/** Extends the lease. Throws ClaimLostError when `ref.claimant` no longer holds the claim. */
export async function renewClaim(
  db: Db,
  ref: ClaimRef,
  leaseMs: number = CLAIM_LEASE_MS,
): Promise<void> {
  const renewed = await withOrgContext(db, ref.orgId, (tx) =>
    tx
      .update(wikiRevisions)
      .set({ claimExpiresAt: leaseEnd(leaseMs) })
      .where(heldBy(ref))
      .returning({ id: wikiRevisions.id }),
  );
  if (renewed.length === 0) throw claimLost(ref);
}

/** Stores the outline every later step reads. Throws ClaimLostError without the claim. */
export async function saveOutline(db: Db, ref: ClaimRef, outline: Outline): Promise<void> {
  const saved = await withOrgContext(db, ref.orgId, (tx) =>
    tx
      .update(wikiRevisions)
      .set({ outline })
      .where(heldBy(ref))
      .returning({ id: wikiRevisions.id }),
  );
  if (saved.length === 0) throw claimLost(ref);
}

/**
 * Stores the outline step's raw replies, one per attempt, for diagnosis: why
 * an outline planned what it did, a failed one included. Replaces what an
 * earlier attempt of the step stored. Throws ClaimLostError without the claim.
 */
export async function saveOutlineReplies(db: Db, ref: ClaimRef, replies: string[]): Promise<void> {
  const saved = await withOrgContext(db, ref.orgId, (tx) =>
    tx
      .update(wikiRevisions)
      .set({ outlineReplies: replies })
      .where(heldBy(ref))
      .returning({ id: wikiRevisions.id }),
  );
  if (saved.length === 0) throw claimLost(ref);
}

/**
 * A revision's outline column as read: null until the outline step saves it.
 * Only saveOutline writes the column, always with an Outline.
 */
export function storedOutline(column: unknown): Outline | null {
  return column as Outline | null;
}

export async function loadOutline(db: Db, revision: RevisionRef): Promise<Outline> {
  const [row] = await withOrgContext(db, revision.orgId, (tx) =>
    tx
      .select({ outline: wikiRevisions.outline })
      .from(wikiRevisions)
      .where(eq(wikiRevisions.id, revision.revisionId)),
  );
  if (!row) throw new Error(`revision ${revision.revisionId} not found`);
  const outline = storedOutline(row.outline);
  if (outline === null) throw new Error(`revision ${revision.revisionId} has no outline yet`);
  return outline;
}

/**
 * Writes one page, replacing any earlier write of the same slug, so a retried
 * page activity is an idempotent upsert. Throws ClaimLostError without the
 * claim.
 */
export async function upsertPage(db: Db, ref: ClaimRef, page: PageRecord): Promise<void> {
  await withOrgContext(db, ref.orgId, async (tx) => {
    await holdClaim(tx, ref);
    const fields = {
      title: page.title,
      markdown: page.markdown,
      citations: page.citations,
      position: page.position,
    };
    await tx
      .insert(wikiPages)
      // org_id mirrors the revision's; the composite (revision_id, org_key) FK
      // rejects anything else.
      .values({ revisionId: ref.revisionId, orgId: ref.orgId, slug: page.slug, ...fields })
      .onConflictDoUpdate({ target: [wikiPages.revisionId, wikiPages.slug], set: fields });
  });
}

/** The revision's pages in outline order. */
export async function listPages(db: Db, revision: RevisionRef): Promise<PageRecord[]> {
  const rows = await withOrgContext(db, revision.orgId, (tx) =>
    tx
      .select({
        slug: wikiPages.slug,
        title: wikiPages.title,
        markdown: wikiPages.markdown,
        citations: wikiPages.citations,
        position: wikiPages.position,
      })
      .from(wikiPages)
      .where(eq(wikiPages.revisionId, revision.revisionId))
      .orderBy(asc(wikiPages.position), asc(wikiPages.slug)),
  );
  // Only upsertPage writes citations, always with a Citation[].
  return rows.map((row) => ({ ...row, citations: row.citations as Citation[] }));
}

/** Writes llms.txt or llms-full.txt, replacing an earlier write. Throws ClaimLostError without the claim. */
export async function putArtifact(
  db: Db,
  ref: ClaimRef,
  kind: ArtifactKind,
  content: string,
): Promise<void> {
  await withOrgContext(db, ref.orgId, async (tx) => {
    await holdClaim(tx, ref);
    await tx
      .insert(revisionArtifacts)
      .values({ revisionId: ref.revisionId, orgId: ref.orgId, kind, content })
      .onConflictDoUpdate({
        target: [revisionArtifacts.revisionId, revisionArtifacts.kind],
        set: { content },
      });
  });
}

export async function getArtifact(
  db: Db,
  revision: RevisionRef,
  kind: ArtifactKind,
): Promise<string | null> {
  const [row] = await withOrgContext(db, revision.orgId, (tx) =>
    tx
      .select({ content: revisionArtifacts.content })
      .from(revisionArtifacts)
      .where(
        and(
          eq(revisionArtifacts.revisionId, revision.revisionId),
          eq(revisionArtifacts.kind, kind),
        ),
      ),
  );
  return row?.content ?? null;
}

/**
 * A token count as the whole, non-negative number the running total adds.
 *
 * A fractional or negative count is rounded and clamped rather than refused:
 * usage is recorded after the model work is done and paid for, and refusing an
 * accounting value would fail the step, so Temporal would retry it and pay for
 * the model again. toTokenUsage already turns a missing or non-finite count
 * into 0, so only a programming error reaches the throw.
 */
function tokenCount(value: number): number {
  if (!Number.isFinite(value) || value > Number.MAX_SAFE_INTEGER) {
    throw new Error(`invalid token count: ${value}`);
  }
  return Math.max(0, Math.round(value));
}

/** `token_usage.<key> + amount`, treating a missing total (the first write) as zero. */
function usageSum(key: keyof TokenUsage, amount: number): SQL {
  return sql`COALESCE((${wikiRevisions.tokenUsage} ->> ${key}::text)::bigint, 0) + ${tokenCount(amount)}::bigint`;
}

/**
 * Adds one step's token usage to the revision's running total.
 *
 * Page activities run in parallel, so this is a single UPDATE that does the
 * arithmetic in the database: each concurrent update waits for the row lock
 * and then adds to the latest total, where a read-modify-write would lose
 * updates.
 *
 * Only a generating revision counts usage, so a published, failed or
 * quarantined revision is never changed. The call carries no claimant, so it
 * cannot tell two attempts apart: a run that lost its claim to a lease-expiry
 * takeover can still add its last usage to the new attempt's total. The spend
 * limits read that total at the row's creation time, which the takeover set to
 * its own claim, and against the payer the row records now. So those last
 * tokens count in the window they were spent in, whatever the takeover kept of
 * the earlier usage; when the takeover changed the payer, they count against
 * the new payer's key rather than the one that paid for them.
 */
export async function recordUsage(db: Db, revision: RevisionRef, usage: TokenUsage): Promise<void> {
  await withOrgContext(db, revision.orgId, (tx) =>
    tx
      .update(wikiRevisions)
      .set({
        tokenUsage: sql`jsonb_build_object(
          'inputTokens', ${usageSum("inputTokens", usage.inputTokens)},
          'outputTokens', ${usageSum("outputTokens", usage.outputTokens)},
          'totalTokens', ${usageSum("totalTokens", usage.totalTokens)},
          'cacheReadTokens', ${usageSum("cacheReadTokens", usage.cacheReadTokens)},
          'reasoningTokens', ${usageSum("reasoningTokens", usage.reasoningTokens)}
        )`,
      })
      .where(
        and(eq(wikiRevisions.id, revision.revisionId), eq(wikiRevisions.status, "generating")),
      ),
  );
}

/**
 * Publishes the revision and moves the repository's Published Revision to it,
 * all in one transaction, so readers see either the old wiki or the whole new
 * one.
 *
 * Throws ClaimLostError unless `ref.claimant` still holds the claim. Pages
 * whose slug is not in `keepSlugs` — a topic page the run dropped — are
 * deleted. A public revision moves `repos.published_revision_id`; a private
 * one moves only this Organization's `workspace_repos.published_revision_id`.
 *
 * A public revision whose repository turned private while it generated is
 * stored quarantined and moves no pointer: another Organization's preflight
 * already quarantined the repository's public revisions, and publishing this
 * one would put a now-private repository's wiki back in the shared table.
 * Nothing is returned in either case, so the caller cannot tell this from a
 * publish: the run still ends as a success although its wiki is never served.
 *
 * A revision that is already published (or stored quarantined) is left as it
 * is and counts as done: the publish activity can be retried after its
 * transaction committed — a worker crash, or a timeout before Temporal heard of
 * the result — and that retry must not report a published wiki as a failure.
 */
export async function publishRevision(
  db: Db,
  ref: ClaimRef & { repoId: string; keepSlugs: string[]; modelUsed: string },
): Promise<void> {
  await withOrgContext(db, ref.orgId, async (tx) => {
    const [published] = await tx
      .update(wikiRevisions)
      .set({
        status: "published",
        finishedAt: sql`now()`,
        modelUsed: ref.modelUsed,
        claimedBy: null,
        claimExpiresAt: null,
      })
      .where(heldBy(ref))
      .returning({ repoId: wikiRevisions.repoId });
    if (!published) {
      if (await isPublished(tx, ref.revisionId, ref.repoId)) return;
      throw claimLost(ref);
    }
    if (published.repoId !== ref.repoId) {
      throw new Error(`revision ${ref.revisionId} does not belong to repository ${ref.repoId}`);
    }

    await tx
      .delete(wikiPages)
      .where(
        and(eq(wikiPages.revisionId, ref.revisionId), notInArray(wikiPages.slug, ref.keepSlugs)),
      );

    if (ref.orgId === null) {
      // `repos` is global and RLS-free. The visibility condition and the
      // pointer move are one statement, so a concurrent flip to private either
      // lands first (no row updated: quarantine) or waits for this commit and
      // then quarantines this revision along with the others.
      // A public wiki with no scheduled check yet is due at once; that check dates the next one.
      const pointed = await tx
        .update(repos)
        .set({
          publishedRevisionId: ref.revisionId,
          refreshDueAt: sql`coalesce(${repos.refreshDueAt}, now())`,
        })
        .where(and(eq(repos.id, ref.repoId), eq(repos.visibility, "public")))
        .returning({ id: repos.id });
      if (pointed.length === 0) {
        await tx
          .update(wikiRevisions)
          .set({ status: "quarantined" })
          .where(eq(wikiRevisions.id, ref.revisionId));
      }
      return;
    }

    const pointed = await tx
      .update(workspaceRepos)
      .set({ publishedRevisionId: ref.revisionId })
      .where(and(eq(workspaceRepos.orgId, ref.orgId), eq(workspaceRepos.repoId, ref.repoId)))
      .returning({ id: workspaceRepos.id });
    if (pointed.length === 0) {
      throw new Error(`repository ${ref.repoId} is not in organization ${ref.orgId}'s workspace`);
    }
  });
}

/**
 * Records why the Generation failed, while `ref.claimant` still holds the
 * claim; otherwise a no-op, because the revision is someone else's now. The
 * Published Revision pointer is never touched: a failed Generation keeps the
 * last good wiki.
 *
 * The row keeps the failing step and the diagnostics: `failed_step` is the
 * step, and `failure_reason` is the human message followed by the
 * diagnostics (the failure's cause chain), joined with " — ". This is the one
 * place the two are joined; notifications carry the message alone.
 */
export async function failRevision(
  db: Db,
  ref: ClaimRef,
  failure: { step: string; message: string; detail: string | null },
): Promise<void> {
  const reason = failure.detail ? `${failure.message} — ${failure.detail}` : failure.message;
  await withOrgContext(db, ref.orgId, (tx) =>
    tx
      .update(wikiRevisions)
      .set({
        status: "failed",
        failedStep: failure.step,
        failureReason: reason,
        finishedAt: sql`now()`,
        claimedBy: null,
        claimExpiresAt: null,
      })
      .where(heldBy(ref)),
  );
}

/**
 * Cache hit: makes the Organization's view of the repository serve an
 * already-published revision. A public revision moves the shared
 * `repos.published_revision_id` (the repository's HEAD may have returned to
 * an older commit); a private one moves this Organization's workspace pointer.
 * Throws unless the revision is published, belongs to the repository, and is
 * public or this Organization's own. `orgId` null is the Platform's own
 * scheduled refresh, which links public revisions only.
 */
export async function linkPublishedRevision(
  db: Db,
  link: { orgId: string | null; repoId: string; revisionId: string; revisionOrgId: string | null },
): Promise<void> {
  const { orgId, repoId, revisionId, revisionOrgId } = link;
  if (revisionOrgId !== null && revisionOrgId !== orgId) {
    throw new Error(`organization ${orgId} cannot link another organization's revision`);
  }
  await withOrgContext(db, orgId, async (tx) => {
    const [revision] = await tx
      .select({ id: wikiRevisions.id })
      .from(wikiRevisions)
      .where(
        and(
          eq(wikiRevisions.id, revisionId),
          eq(wikiRevisions.repoId, repoId),
          eq(wikiRevisions.status, "published"),
          revisionOrgId === null
            ? isNull(wikiRevisions.orgId)
            : eq(wikiRevisions.orgId, revisionOrgId),
        ),
      );
    if (!revision) {
      throw new Error(`revision ${revisionId} is not a published revision of repository ${repoId}`);
    }

    if (revisionOrgId === null) {
      await tx.update(repos).set({ publishedRevisionId: revisionId }).where(eq(repos.id, repoId));
      return;
    }
    // A private revision is this Organization's own, checked above.
    const linked = await tx
      .update(workspaceRepos)
      .set({ publishedRevisionId: revisionId })
      .where(and(eq(workspaceRepos.orgId, revisionOrgId), eq(workspaceRepos.repoId, repoId)))
      .returning({ id: workspaceRepos.id });
    if (linked.length === 0) {
      throw new Error(`repository ${repoId} is not in organization ${orgId}'s workspace`);
    }
  });
}

/**
 * Hides a repository's public revisions because it turned private. Only
 * published public rows move; the pointer stays, so a restore brings the
 * same wiki back. Returns how many revisions were quarantined.
 */
export async function quarantinePublicRevisions(db: Db, repoId: string): Promise<number> {
  const rows = await withOrgContext(db, null, (tx) =>
    tx
      .update(wikiRevisions)
      .set({ status: "quarantined" })
      .where(
        and(
          eq(wikiRevisions.repoId, repoId),
          isNull(wikiRevisions.orgId),
          eq(wikiRevisions.status, "published"),
        ),
      )
      .returning({ id: wikiRevisions.id }),
  );
  return rows.length;
}

/** The repository is public again: its quarantined public revisions serve again. */
export async function restorePublicRevisions(db: Db, repoId: string): Promise<number> {
  const rows = await withOrgContext(db, null, (tx) =>
    tx
      .update(wikiRevisions)
      .set({ status: "published" })
      .where(
        and(
          eq(wikiRevisions.repoId, repoId),
          isNull(wikiRevisions.orgId),
          eq(wikiRevisions.status, "quarantined"),
        ),
      )
      .returning({ id: wikiRevisions.id }),
  );
  return rows.length;
}

/**
 * The revision a reader is served for each of several repositories: the one
 * function that decides it, for the pipeline's callers, every wiki route, the
 * Workspace list and the public listing; getServingRevision asks it about one
 * repository. listPublicWikis (src/wiki/public-listing.ts) reads its
 * candidates with a query that mirrors this rule for an anonymous reader
 * (`orgId: null`), so a change to the rule changes that query too.
 *
 * For an Organization, a public repository serves its shared public revision,
 * falling back to the Organization's own private one (generated while the
 * repository was private). A private repository serves only the
 * Organization's private revision, never the public one.
 *
 * `orgId: null` is an anonymous reader (a public wiki page, a search engine):
 * only the public revision of a public repository, read in the platform
 * context, where no Organization's rows are visible at all.
 *
 * Only a published revision is ever returned: a pointer to a quarantined,
 * failed or generating one counts as no pointer. A repository that serves
 * nothing, or does not exist, has no entry in the map. At most three queries,
 * whatever the number of repositories: the public pointers, the Workspace's
 * pointers, then the revisions they name.
 */
export async function getServingRevisions(
  db: Db,
  target: { orgId: string | null; repoIds: readonly string[] },
): Promise<Map<string, RevisionRef>> {
  const { orgId } = target;
  const repoIds = [...new Set(target.repoIds)];
  const served = new Map<string, RevisionRef>();
  if (repoIds.length === 0) return served;
  return withOrgContext(db, orgId, async (tx) => {
    const repoRows = await tx
      .select({
        repoId: repos.id,
        visibility: repos.visibility,
        publicPointer: repos.publishedRevisionId,
      })
      .from(repos)
      .where(inArray(repos.id, repoIds));
    // An anonymous reader has no Workspace, so no private candidate.
    const entries =
      orgId === null
        ? []
        : await tx
            .select({
              repoId: workspaceRepos.repoId,
              orgPointer: workspaceRepos.publishedRevisionId,
            })
            .from(workspaceRepos)
            .where(and(eq(workspaceRepos.orgId, orgId), inArray(workspaceRepos.repoId, repoIds)));
    const orgPointers = new Map(entries.map((entry) => [entry.repoId, entry.orgPointer]));

    // Each repository's candidates, in the order they are preferred: the public
    // revision first, then the Organization's own.
    const candidates = repoRows.map((repo) => {
      const refs: RevisionRef[] = [];
      if (repo.visibility === "public" && repo.publicPointer) {
        refs.push({ revisionId: repo.publicPointer, orgId: null });
      }
      const orgPointer = orgPointers.get(repo.repoId);
      if (orgId !== null && orgPointer) refs.push({ revisionId: orgPointer, orgId });
      return { repoId: repo.repoId, refs };
    });
    const named = [...new Set(candidates.flatMap(({ refs }) => refs.map((ref) => ref.revisionId)))];
    if (named.length === 0) return served;

    const published = new Map(
      (
        await tx
          .select({
            id: wikiRevisions.id,
            repoId: wikiRevisions.repoId,
            orgId: wikiRevisions.orgId,
          })
          .from(wikiRevisions)
          .where(and(inArray(wikiRevisions.id, named), eq(wikiRevisions.status, "published")))
      ).map((revision) => [revision.id, revision]),
    );
    for (const { repoId, refs } of candidates) {
      // A candidate counts only as a published revision of this repository,
      // public for the public pointer and this Organization's for its own.
      const winner = refs.find((ref) => {
        const revision = published.get(ref.revisionId);
        return revision?.repoId === repoId && revision.orgId === ref.orgId;
      });
      if (winner) served.set(repoId, winner);
    }
    return served;
  });
}

/** The revision a reader is served for one repository, or null: getServingRevisions for one. */
export async function getServingRevision(
  db: Db,
  target: { orgId: string | null; repoId: string },
): Promise<RevisionRef | null> {
  const served = await getServingRevisions(db, { orgId: target.orgId, repoIds: [target.repoId] });
  return served.get(target.repoId) ?? null;
}
