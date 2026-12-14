import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { withOrgContext, type Db } from "../src/db/client.js";
import { repos, wikiPages, wikiRevisions, workspaceRepos } from "../src/db/schema.js";
import {
  CLAIM_LEASE_MS,
  ClaimLostError,
  claimRevision,
  failRevision,
  findPublishedRevision,
  getArtifact,
  getServingRevision,
  linkPublishedRevision,
  listPages,
  loadOutline,
  publishRevision,
  putArtifact,
  quarantinePublicRevisions,
  recordUsage,
  renewClaim,
  restorePublicRevisions,
  saveOutline,
  saveOutlineReplies,
  upsertPage,
} from "../src/wiki/store.js";
import type { PlatformPrice } from "../src/config.js";
import type { KeySource } from "../src/llm/models.js";
import { orgPrivateWikiSpentMicros, publicWikiSpentMicros } from "../src/llm/spend.js";
import type { TokenUsage } from "../src/llm/usage.js";
import type { ClaimRef, Outline, PageRecord, RevisionIdentity } from "../src/wiki/types.js";
import { resetTestDb, seedOrganizations, setupTestDb } from "./helpers/test-db.js";

const ORG_A = "org_store_a";
const ORG_B = "org_store_b";
const SHA = "3f786850e387550fdab836ed7e6dc881de23001b";
const OTHER_SHA = "89e6c98d92887913cadf06b2adb97f26cde4849b";
const VERSION = "2026-10-10.1+openrouter:test/model";
const MODEL = "test/model";
const LEASE_SECONDS = CLAIM_LEASE_MS / 1000;
/** The price the spend sums read revisions at. */
const PRICE: PlatformPrice = { inputUsdPerMtok: 0.22, outputUsdPerMtok: 0.88 };

/** One step's usage: `inputTokens` in, `outputTokens` out. */
function usageOf(inputTokens: number, outputTokens: number): TokenUsage {
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    cacheReadTokens: 0,
    reasoningTokens: 0,
  };
}

let db: Db;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG_A, ORG_B]);
});

afterAll(async () => {
  await close();
});

/** A fresh repository per test, in the given Organizations' Workspaces, so tests never share rows. */
async function newRepo(
  visibility: "public" | "private",
  orgs: string[] = [ORG_A, ORG_B],
): Promise<string> {
  // repos is global and RLS-free: seeded without an org context, as add-repo does.
  const [row] = await db
    .insert(repos)
    .values({
      githubId: randomUUID(),
      fullName: `acme/${randomUUID()}`,
      visibility,
      defaultBranch: "main",
    })
    .returning({ id: repos.id });
  const repoId = row!.id;
  for (const orgId of orgs) {
    await withOrgContext(db, orgId, (tx) =>
      tx.insert(workspaceRepos).values({ orgId, repoId, addedBy: "user_store" }),
    );
  }
  return repoId;
}

function identity(repoId: string, orgId: string | null, commitSha = SHA): RevisionIdentity {
  return { repoId, orgId, commitSha, generatorVersion: VERSION };
}

function page(slug: string, position: number, markdown = `# ${slug}\n\nBody.`): PageRecord {
  return {
    slug,
    title: slug,
    markdown,
    citations: [{ path: "src/index.ts", startLine: 1, endLine: 5 }],
    position,
  };
}

const OUTLINE: Outline = {
  pages: [
    {
      slug: "overview",
      title: "Overview",
      summary: "What it is.",
      kind: "overview",
      candidateFiles: [],
    },
    {
      slug: "architecture",
      title: "Architecture",
      summary: "How it fits.",
      kind: "architecture",
      candidateFiles: ["src/index.ts"],
    },
  ],
};

/** Whose key pays when a test does not say: Clavis's for a public revision, the Organization's otherwise. */
function payerOf(id: RevisionIdentity): KeySource {
  return id.orgId === null ? "platform" : "org";
}

/** Claims `id` for `claimant` and returns the proof every claim-checked write takes. */
async function claim(
  id: RevisionIdentity,
  claimant: string,
  keySource: KeySource = payerOf(id),
): Promise<ClaimRef> {
  const result = await claimRevision(db, id, claimant, keySource);
  expect(result.kind).toBe("claimed");
  return { revisionId: result.revisionId, orgId: id.orgId, claimant };
}

/** Claims, writes the two mandatory pages, and publishes. */
async function publishNew(id: RevisionIdentity, claimant: string): Promise<ClaimRef> {
  const ref = await claim(id, claimant);
  await upsertPage(db, ref, page("overview", 0));
  await upsertPage(db, ref, page("architecture", 1));
  await publishRevision(db, {
    ...ref,
    repoId: id.repoId,
    keepSlugs: ["overview", "architecture"],
    modelUsed: MODEL,
  });
  return ref;
}

async function revisionRow(revisionId: string, orgId: string | null) {
  const [row] = await withOrgContext(db, orgId, (tx) =>
    tx.select().from(wikiRevisions).where(eq(wikiRevisions.id, revisionId)),
  );
  return row!;
}

/**
 * Seconds until a public revision's lease ends, by the database's clock: the
 * one every claim is set and checked on. The test runner's clock can drift
 * from it (a Docker VM after the host slept), so leases are never compared
 * with Date.now().
 */
async function leaseSecondsLeft(revisionId: string): Promise<number> {
  const [row] = await withOrgContext(db, null, (tx) =>
    tx
      .select({
        left: sql`extract(epoch from ${wikiRevisions.claimExpiresAt} - now())`.mapWith(Number),
      })
      .from(wikiRevisions)
      .where(eq(wikiRevisions.id, revisionId)),
  );
  return row!.left;
}

/** How long ago the revision was created, in seconds, by the database's clock. */
async function revisionAgeSeconds(revisionId: string, orgId: string | null): Promise<number> {
  const [row] = await withOrgContext(db, orgId, (tx) =>
    tx
      .select({ age: sql`extract(epoch from now() - ${wikiRevisions.createdAt})`.mapWith(Number) })
      .from(wikiRevisions)
      .where(eq(wikiRevisions.id, revisionId)),
  );
  return row!.age;
}

/** Dates the revision's creation `hours` before now, by the database's clock. */
async function createdHoursAgo(ref: ClaimRef, hours: number): Promise<void> {
  await withOrgContext(db, ref.orgId, (tx) =>
    tx
      .update(wikiRevisions)
      .set({ createdAt: sql`now() - make_interval(hours => ${hours}::int)` })
      .where(eq(wikiRevisions.id, ref.revisionId)),
  );
}

/** Leaves an attempt as a takeover finds it: failed, or generating under a lease that expired. */
async function abandon(ref: ClaimRef, how: "failed" | "lease expired"): Promise<void> {
  if (how === "failed") {
    await failRevision(db, ref, { step: "generatePage", message: "boom", detail: null });
    return;
  }
  await withOrgContext(db, ref.orgId, (tx) =>
    tx
      .update(wikiRevisions)
      .set({ claimExpiresAt: sql`now() - interval '1 minute'` })
      .where(eq(wikiRevisions.id, ref.revisionId)),
  );
}

/**
 * Resolves once another session of this database waits for a lock while
 * running a FOR SHARE read, so the race test knows its page write is blocked
 * instead of guessing with a sleep. It polls on a pool connection of its own
 * while the test's transaction stays open. Every session here is the same
 * database user, so pg_stat_activity shows their waits and their statements.
 */
async function untilAShareReadWaits(): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const [row] = await db.execute<{ waiting: number }>(sql`
      SELECT count(*)::int AS waiting
      FROM pg_stat_activity
      WHERE datname = current_database()
        AND pid <> pg_backend_pid()
        AND wait_event_type = 'Lock'
        AND query ILIKE '%for share%'
    `);
    if ((row?.waiting ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("no FOR SHARE read waited for a lock within 10 s");
}

async function publicPointer(repoId: string): Promise<string | null> {
  const [row] = await db
    .select({ pointer: repos.publishedRevisionId })
    .from(repos)
    .where(eq(repos.id, repoId));
  return row!.pointer;
}

async function workspacePointer(orgId: string, repoId: string): Promise<string | null> {
  const [row] = await withOrgContext(db, orgId, (tx) =>
    tx
      .select({ pointer: workspaceRepos.publishedRevisionId })
      .from(workspaceRepos)
      .where(and(eq(workspaceRepos.orgId, orgId), eq(workspaceRepos.repoId, repoId))),
  );
  return row!.pointer;
}

describe("claimRevision", () => {
  it("claims a fresh identity as a generating row under a full lease", async () => {
    const id = identity(await newRepo("public"), null);
    const ref = await claim(id, "run-1");

    const row = await revisionRow(ref.revisionId, null);
    expect(row).toMatchObject({ status: "generating", claimedBy: "run-1", orgId: null });
    const left = await leaseSecondsLeft(ref.revisionId);
    expect(left).toBeGreaterThan(LEASE_SECONDS - 60);
    expect(left).toBeLessThanOrEqual(LEASE_SECONDS);
  });

  it("stores the commit SHA normalised to 40 lowercase hex", async () => {
    const repoId = await newRepo("public");
    const ref = await claim(identity(repoId, null, `  ${SHA.toUpperCase()}\n`), "run-1");

    expect((await revisionRow(ref.revisionId, null)).commitSha).toBe(SHA);
    await expect(
      claimRevision(db, identity(repoId, null, SHA), "run-1", "platform"),
    ).resolves.toEqual({
      kind: "claimed",
      revisionId: ref.revisionId,
    });
  });

  it("answers busy to a second claimant while the lease is live", async () => {
    const id = identity(await newRepo("public"), null);
    const ref = await claim(id, "run-1");

    await expect(claimRevision(db, id, "run-2", payerOf(id))).resolves.toEqual({
      kind: "busy",
      revisionId: ref.revisionId,
    });
    expect((await revisionRow(ref.revisionId, null)).claimedBy).toBe("run-1");
  });

  it("lets the same claimant claim again, as a retried preflight does", async () => {
    const id = identity(await newRepo("public"), null);
    const first = await claim(id, "run-1");
    const again = await claim(id, "run-1");
    expect(again.revisionId).toBe(first.revisionId);
  });

  it("takes over a generating row whose lease expired", async () => {
    const id = identity(await newRepo("public"), null);
    const stale = await claim(id, "run-1");
    await withOrgContext(db, null, (tx) =>
      tx
        .update(wikiRevisions)
        .set({ claimExpiresAt: sql`now() - interval '1 minute'` })
        .where(eq(wikiRevisions.id, stale.revisionId)),
    );

    const fresh = await claim(id, "run-2");
    expect(fresh.revisionId).toBe(stale.revisionId);
    expect((await revisionRow(fresh.revisionId, null)).claimedBy).toBe("run-2");
    await expect(upsertPage(db, stale, page("overview", 0))).rejects.toBeInstanceOf(ClaimLostError);
  });

  it("takes over a generating row that has no lease at all", async () => {
    const id = identity(await newRepo("public"), null);
    // As a row written before the lease columns existed: status defaults to
    // generating, and claimed_by and claim_expires_at are NULL.
    const [unleased] = await withOrgContext(db, null, (tx) =>
      tx
        .insert(wikiRevisions)
        .values({
          repoId: id.repoId,
          orgId: null,
          commitSha: id.commitSha,
          generatorVersion: id.generatorVersion,
        })
        .returning({ id: wikiRevisions.id }),
    );

    const ref = await claim(id, "run-1");
    expect(ref.revisionId).toBe(unleased!.id);
    expect((await revisionRow(ref.revisionId, null)).claimedBy).toBe("run-1");
  });

  it("takes over a failed row with its content empty and, for the same payer, its usage kept", async () => {
    const id = identity(await newRepo("public"), null);
    const first = await claim(id, "run-1");
    await saveOutline(db, first, OUTLINE);
    await saveOutlineReplies(db, first, ['{"pages":[]}']);
    await upsertPage(db, first, page("old-topic", 2));
    await putArtifact(db, first, "llms_txt", "# old");
    await recordUsage(db, first, {
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      cacheReadTokens: 0,
      reasoningTokens: 0,
    });
    await failRevision(db, first, { step: "generatePage", message: "boom", detail: null });

    const second = await claim(id, "run-2");
    expect(second.revisionId).toBe(first.revisionId);
    expect(await listPages(db, second)).toEqual([]);
    expect(await getArtifact(db, second, "llms_txt")).toBeNull();
    expect(await revisionRow(second.revisionId, null)).toMatchObject({
      status: "generating",
      claimedBy: "run-2",
      outline: null,
      outlineReplies: null,
      // The failed attempt's tokens were spent on the same key: they still count against it.
      tokenUsage: {
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        cacheReadTokens: 0,
        reasoningTokens: 0,
      },
      failedStep: null,
      failureReason: null,
      finishedAt: null,
    });
  });

  it("keeps a failed attempt's spend in the limits when the same payer takes the revision over", async () => {
    const id = identity(await newRepo("private"), ORG_A);
    const first = await claim(id, "run-1", "platform");
    await recordUsage(db, first, usageOf(1_000_000, 100_000));
    await failRevision(db, first, { step: "generatePage", message: "boom", detail: null });
    const spentBefore = await orgPrivateWikiSpentMicros(db, ORG_A, PRICE);

    await claim(id, "run-2", "platform");

    expect(await orgPrivateWikiSpentMicros(db, ORG_A, PRICE)).toBe(spentBefore);
    expect((await revisionRow(first.revisionId, ORG_A)).tokenUsage).toMatchObject({
      inputTokens: 1_000_000,
      outputTokens: 100_000,
    });
  });

  describe.each(["failed", "lease expired"] as const)(
    "a same-payer takeover of an attempt whose claim %s",
    (how) => {
      it("keeps the usage of a row created inside the spend window, and dates the row now", async () => {
        const id = identity(await newRepo("public"), null);
        const first = await claim(id, "run-1");
        await recordUsage(db, first, usageOf(1_000_000, 100_000));
        await createdHoursAgo(first, 23);
        await abandon(first, how);
        const spentBefore = await publicWikiSpentMicros(db, PRICE, "members");

        await claim(id, "run-2");

        expect(await revisionAgeSeconds(first.revisionId, null)).toBeLessThan(60);
        expect((await revisionRow(first.revisionId, null)).tokenUsage).toMatchObject({
          inputTokens: 1_000_000,
          outputTokens: 100_000,
        });
        // In the window before the takeover and after it: the earlier attempt counts once.
        expect(await publicWikiSpentMicros(db, PRICE, "members")).toBe(spentBefore);
      });

      it("drops the usage of a row created before the spend window: only the new attempt's counts", async () => {
        const id = identity(await newRepo("public"), null);
        const first = await claim(id, "run-1");
        await recordUsage(db, first, usageOf(1_000_000, 100_000));
        await createdHoursAgo(first, 25);
        await abandon(first, how);
        // 25 hours old, so already out of the window: the sums below differ by the new
        // attempt's spend alone, exactly, whatever else the window holds.
        const spentBefore = await publicWikiSpentMicros(db, PRICE, "members");

        const second = await claim(id, "run-2");

        expect(await revisionAgeSeconds(second.revisionId, null)).toBeLessThan(60);
        expect((await revisionRow(second.revisionId, null)).tokenUsage).toBeNull();
        expect(await publicWikiSpentMicros(db, PRICE, "members")).toBe(spentBefore);
        // 100,000 in and 10,000 out are 30,800 whole micro-dollars.
        await recordUsage(db, second, usageOf(100_000, 10_000));
        expect((await publicWikiSpentMicros(db, PRICE, "members")) - spentBefore).toBe(30_800);
      });
    },
  );

  it("answers published for an identity that already published", async () => {
    const id = identity(await newRepo("public"), null);
    const ref = await publishNew(id, "run-1");

    await expect(claimRevision(db, id, "run-2", payerOf(id))).resolves.toEqual({
      kind: "published",
      revisionId: ref.revisionId,
    });
    expect(await findPublishedRevision(db, id)).toBe(ref.revisionId);
  });

  it("refuses to claim a quarantined identity", async () => {
    const id = identity(await newRepo("public"), null);
    await publishNew(id, "run-1");
    expect(await quarantinePublicRevisions(db, id.repoId)).toBe(1);

    await expect(claimRevision(db, id, "run-2", payerOf(id))).rejects.toThrow(/quarantined/);
  });

  it("keeps a public and a private revision of the same commit apart", async () => {
    const repoId = await newRepo("public");
    const publicRef = await claim(identity(repoId, null), "run-public");
    const privateRef = await claim(identity(repoId, ORG_A), "run-private");

    expect(privateRef.revisionId).not.toBe(publicRef.revisionId);
    expect((await revisionRow(privateRef.revisionId, ORG_A)).orgId).toBe(ORG_A);

    await publishRevision(db, { ...privateRef, repoId, keepSlugs: [], modelUsed: MODEL });
    expect(await findPublishedRevision(db, identity(repoId, ORG_A))).toBe(privateRef.revisionId);
    expect(await findPublishedRevision(db, identity(repoId, null))).toBeNull();
    expect(await findPublishedRevision(db, identity(repoId, ORG_B))).toBeNull();

    // Each identity conflicts only with itself: the public one is still busy,
    // org A's is published, and org B's is a row of its own.
    await expect(claimRevision(db, identity(repoId, null), "run-x", "platform")).resolves.toEqual({
      kind: "busy",
      revisionId: publicRef.revisionId,
    });
    await expect(claimRevision(db, identity(repoId, ORG_A), "run-x", "org")).resolves.toEqual({
      kind: "published",
      revisionId: privateRef.revisionId,
    });
    const orgB = await claim(identity(repoId, ORG_B), "run-x");
    expect([publicRef.revisionId, privateRef.revisionId]).not.toContain(orgB.revisionId);
  });

  it("records whose key pays for the claimed revision", async () => {
    const repoId = await newRepo("public");
    const publicRef = await claim(identity(repoId, null), "run-public", "platform");
    const onClavis = await claim(identity(repoId, ORG_A), "run-a", "platform");
    const onOwnKey = await claim(identity(repoId, ORG_B), "run-b", "org");

    expect((await revisionRow(publicRef.revisionId, null)).keySource).toBe("platform");
    expect((await revisionRow(onClavis.revisionId, ORG_A)).keySource).toBe("platform");
    expect((await revisionRow(onOwnKey.revisionId, ORG_B)).keySource).toBe("org");
  });

  it("records the payer of the claim that takes a revision over, starting its usage afresh", async () => {
    const id = identity(await newRepo("private"), ORG_A);
    const first = await claim(id, "run-1", "platform");
    await recordUsage(db, first, usageOf(1_000_000, 100_000));
    await failRevision(db, first, { step: "generatePage", message: "boom", detail: null });

    // The Organization saved its own key for the same model: the next run pays with it, and
    // the usage on the row is now its key's alone.
    const second = await claim(id, "run-2", "org");

    expect(second.revisionId).toBe(first.revisionId);
    expect(await revisionRow(second.revisionId, ORG_A)).toMatchObject({
      keySource: "org",
      tokenUsage: null,
    });
  });

  it("records which public budget pays for a new public revision; a private one has none", async () => {
    const repoId = await newRepo("public");
    const members = await claim(identity(repoId, null), "run-members");
    const scheduledId = identity(repoId, null, OTHER_SHA);
    const scheduled = await claimRevision(db, scheduledId, "run-schedule", "platform", "schedule");
    const privateRef = await claim(identity(repoId, ORG_A), "run-a", "platform");

    expect((await revisionRow(members.revisionId, null)).scheduleBudget).toBe(false);
    expect((await revisionRow(scheduled.revisionId, null)).scheduleBudget).toBe(true);
    expect((await revisionRow(privateRef.revisionId, ORG_A)).scheduleBudget).toBe(false);
  });

  it("keeps the budget a public revision had when another claim takes it over", async () => {
    const id = identity(await newRepo("public"), null);
    const first = await claimRevision(db, id, "run-1", "platform", "schedule");
    const ref = { revisionId: first.revisionId, orgId: null, claimant: "run-1" };
    await failRevision(db, ref, { step: "generatePage", message: "boom", detail: null });

    const second = await claimRevision(db, id, "run-2", "platform", "members");

    expect(second).toEqual({ kind: "claimed", revisionId: first.revisionId });
    expect((await revisionRow(first.revisionId, null)).scheduleBudget).toBe(true);
  });

  it("leaves the payer of a revision it does not claim", async () => {
    const published = identity(await newRepo("private"), ORG_A);
    const publishedRef = await publishNew(published, "run-1");
    const generating = identity(await newRepo("private"), ORG_A);
    const generatingRef = await claim(generating, "run-1", "platform");

    expect((await claimRevision(db, published, "run-2", "platform")).kind).toBe("published");
    expect((await claimRevision(db, generating, "run-2", "org")).kind).toBe("busy");

    expect((await revisionRow(publishedRef.revisionId, ORG_A)).keySource).toBe("org");
    expect((await revisionRow(generatingRef.revisionId, ORG_A)).keySource).toBe("platform");
  });
});

describe("claim-checked writes", () => {
  it("renewClaim extends the claimant's lease and refuses anyone else", async () => {
    const id = identity(await newRepo("public"), null);
    const ref = await claim(id, "run-1");
    await withOrgContext(db, null, (tx) =>
      tx
        .update(wikiRevisions)
        .set({ claimExpiresAt: sql`now() + interval '1 minute'` })
        .where(eq(wikiRevisions.id, ref.revisionId)),
    );

    await renewClaim(db, ref);
    expect(await leaseSecondsLeft(ref.revisionId)).toBeGreaterThan(LEASE_SECONDS - 60);
    await expect(renewClaim(db, { ...ref, claimant: "run-2" })).rejects.toBeInstanceOf(
      ClaimLostError,
    );
  });

  it("saves and loads the outline, and refuses a non-claimant", async () => {
    const id = identity(await newRepo("public"), null);
    const ref = await claim(id, "run-1");

    await saveOutline(db, ref, OUTLINE);
    expect(await loadOutline(db, ref)).toEqual(OUTLINE);
    await expect(
      saveOutline(db, { ...ref, claimant: "run-2" }, { pages: [] }),
    ).rejects.toBeInstanceOf(ClaimLostError);
    expect(await loadOutline(db, ref)).toEqual(OUTLINE);
  });

  it("keeps the outline step's replies for diagnosis, replacing an earlier attempt's, under the claim", async () => {
    const ref = await claim(identity(await newRepo("public"), null), "run-1");

    await saveOutlineReplies(db, ref, ["first try"]);
    await saveOutlineReplies(db, ref, ['{"pages":[]}', "second, longer reply"]);
    expect((await revisionRow(ref.revisionId, null)).outlineReplies).toEqual([
      '{"pages":[]}',
      "second, longer reply",
    ]);
    await expect(
      saveOutlineReplies(db, { ...ref, claimant: "run-2" }, ["stolen"]),
    ).rejects.toBeInstanceOf(ClaimLostError);
  });

  it("refuses to load an outline that was never saved", async () => {
    const ref = await claim(identity(await newRepo("public"), null), "run-1");

    await expect(loadOutline(db, ref)).rejects.toThrow(/has no outline yet/);
  });

  it("upserts a page idempotently per slug and lists pages by position", async () => {
    const id = identity(await newRepo("public"), null);
    const ref = await claim(id, "run-1");

    await upsertPage(db, ref, page("topic", 2, "# Topic\n\nFirst."));
    await upsertPage(db, ref, page("topic", 2, "# Topic\n\nRetried."));
    await upsertPage(db, ref, page("overview", 0));

    const pages = await listPages(db, ref);
    expect(pages.map((p) => p.slug)).toEqual(["overview", "topic"]);
    expect(pages[1]).toEqual(page("topic", 2, "# Topic\n\nRetried."));
  });

  it("refuses a non-claimant's page and writes nothing", async () => {
    const id = identity(await newRepo("public"), null);
    const ref = await claim(id, "run-1");

    await expect(
      upsertPage(db, { ...ref, claimant: "run-2" }, page("overview", 0)),
    ).rejects.toBeInstanceOf(ClaimLostError);
    expect(await listPages(db, ref)).toEqual([]);
  });

  it("writes artifacts per kind, replaces them, and refuses a non-claimant", async () => {
    const id = identity(await newRepo("public"), null);
    const ref = await claim(id, "run-1");

    await putArtifact(db, ref, "llms_txt", "# v1");
    await putArtifact(db, ref, "llms_txt", "# v2");
    await putArtifact(db, ref, "llms_full_txt", "full");
    expect(await getArtifact(db, ref, "llms_txt")).toBe("# v2");
    expect(await getArtifact(db, ref, "llms_full_txt")).toBe("full");
    await expect(
      putArtifact(db, { ...ref, claimant: "run-2" }, "llms_txt", "# stolen"),
    ).rejects.toBeInstanceOf(ClaimLostError);
    expect(await getArtifact(db, ref, "llms_txt")).toBe("# v2");
  });

  it("makes a page write that races a publish wait for it, then refuses it", async () => {
    const repoId = await newRepo("public");
    const ref = await claim(identity(repoId, null), "run-1");
    // Started from outside the transaction below: the page write is a separate caller.
    const writeLatePage = () =>
      upsertPage(db, ref, page("late", 3)).then(
        () => "written",
        (error: unknown) => error,
      );

    let outcome: Promise<unknown> = Promise.resolve("not started");
    await withOrgContext(db, null, async (tx) => {
      // Stands in for publishRevision mid-transaction: the claim has ended but
      // the change is not committed yet, so the page write must wait for it.
      await tx
        .update(wikiRevisions)
        .set({ status: "published", claimedBy: null })
        .where(eq(wikiRevisions.id, ref.revisionId));
      outcome = writeLatePage();
      // Without FOR SHARE the write would read the old row, write, and never
      // wait, and this would time out.
      await untilAShareReadWaits();
    });

    expect(await outcome).toBeInstanceOf(ClaimLostError);
    expect(await listPages(db, ref)).toEqual([]);
  });

  it("gives a private revision's pages its org, so another org reads none of them", async () => {
    const id = identity(await newRepo("private"), ORG_A);
    const ref = await claim(id, "run-1");
    await upsertPage(db, ref, page("overview", 0));
    await putArtifact(db, ref, "llms_txt", "# private");

    const [stored] = await withOrgContext(db, ORG_A, (tx) =>
      tx
        .select({ orgId: wikiPages.orgId })
        .from(wikiPages)
        .where(eq(wikiPages.revisionId, ref.revisionId)),
    );
    expect(stored!.orgId).toBe(ORG_A);
    expect(await listPages(db, { revisionId: ref.revisionId, orgId: ORG_B })).toEqual([]);
    expect(
      await getArtifact(db, { revisionId: ref.revisionId, orgId: ORG_B }, "llms_txt"),
    ).toBeNull();
  });
});

describe("recordUsage", () => {
  it("sums five parallel calls exactly", async () => {
    const id = identity(await newRepo("public"), null);
    const ref = await claim(id, "run-1");

    await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        recordUsage(db, ref, {
          inputTokens: n * 100,
          outputTokens: n * 10,
          totalTokens: n * 110,
          cacheReadTokens: n,
          reasoningTokens: 2 * n,
        }),
      ),
    );

    expect((await revisionRow(ref.revisionId, null)).tokenUsage).toEqual({
      inputTokens: 1500,
      outputTokens: 150,
      totalTokens: 1650,
      cacheReadTokens: 15,
      reasoningTokens: 30,
    });
  });

  it("leaves a finished revision's usage alone", async () => {
    const ref = await publishNew(identity(await newRepo("public"), null), "run-1");

    await recordUsage(db, ref, {
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
      cacheReadTokens: 0,
      reasoningTokens: 0,
    });
    expect((await revisionRow(ref.revisionId, null)).tokenUsage).toBeNull();
  });

  it("rounds a fractional count, counts a negative one as zero, and rejects a non-finite one", async () => {
    const ref = await claim(identity(await newRepo("public"), null), "run-1");
    const usage = {
      inputTokens: 10.6,
      outputTokens: -3,
      totalTokens: 7.6,
      cacheReadTokens: 0,
      reasoningTokens: 0.4,
    };

    await recordUsage(db, ref, usage);
    expect((await revisionRow(ref.revisionId, null)).tokenUsage).toEqual({
      inputTokens: 11,
      outputTokens: 0,
      totalTokens: 8,
      cacheReadTokens: 0,
      reasoningTokens: 0,
    });
    await expect(recordUsage(db, ref, { ...usage, inputTokens: Number.NaN })).rejects.toThrow(
      /invalid token count/,
    );
  });
});

describe("publishRevision", () => {
  it("makes a public wiki that has no scheduled check yet due now, and keeps one it has", async () => {
    const dueOf = async (repoId: string) =>
      (await db.select({ due: repos.refreshDueAt }).from(repos).where(eq(repos.id, repoId)))[0]!
        .due;
    const unscheduled = await newRepo("public");
    const scheduled = await newRepo("public");
    const later = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    await db.update(repos).set({ refreshDueAt: later }).where(eq(repos.id, scheduled));
    const privateRepo = await newRepo("private");

    await publishNew(identity(unscheduled, null), "run-1");
    await publishNew(identity(scheduled, null), "run-1");
    await publishNew(identity(privateRepo, ORG_A), "run-1");

    expect((await dueOf(unscheduled))!.getTime()).toBeLessThanOrEqual(Date.now());
    expect(await dueOf(scheduled)).toEqual(later);
    expect(await dueOf(privateRepo)).toBeNull();
  });

  it("publishes a public revision: repos pointer moved, unkept pages pruned, claim cleared", async () => {
    const repoId = await newRepo("public");
    const ref = await claim(identity(repoId, null), "run-1");
    await upsertPage(db, ref, page("overview", 0));
    await upsertPage(db, ref, page("architecture", 1));
    await upsertPage(db, ref, page("dropped-topic", 2));

    await publishRevision(db, {
      ...ref,
      repoId,
      keepSlugs: ["overview", "architecture"],
      modelUsed: MODEL,
    });

    expect(await publicPointer(repoId)).toBe(ref.revisionId);
    expect(await workspacePointer(ORG_A, repoId)).toBeNull();
    expect((await listPages(db, ref)).map((p) => p.slug)).toEqual(["overview", "architecture"]);
    const row = await revisionRow(ref.revisionId, null);
    expect(row).toMatchObject({
      status: "published",
      modelUsed: MODEL,
      claimedBy: null,
      claimExpiresAt: null,
    });
    expect(row.finishedAt).toBeInstanceOf(Date);
  });

  it("publishes a private revision into that org's workspace row only", async () => {
    const repoId = await newRepo("private");
    const ref = await claim(identity(repoId, ORG_A), "run-1");
    await upsertPage(db, ref, page("overview", 0));

    await publishRevision(db, { ...ref, repoId, keepSlugs: ["overview"], modelUsed: MODEL });

    expect(await workspacePointer(ORG_A, repoId)).toBe(ref.revisionId);
    expect(await workspacePointer(ORG_B, repoId)).toBeNull();
    expect(await publicPointer(repoId)).toBeNull();
  });

  it("treats a publish retried after it committed as done, and changes nothing", async () => {
    // The worker can crash, or the activity time out, after the publish commits but before
    // Temporal hears of it. The retry must not turn a published wiki into a failed run.
    const publicRepo = await newRepo("public");
    const privateRepo = await newRepo("private");
    for (const [repoId, orgId] of [
      [publicRepo, null],
      [privateRepo, ORG_A],
    ] as const) {
      const ref = await publishNew(identity(repoId, orgId), "run-1");

      await publishRevision(db, { ...ref, repoId, keepSlugs: [], modelUsed: "other/model" });

      expect((await listPages(db, ref)).map((p) => p.slug)).toEqual(["overview", "architecture"]);
      expect(await revisionRow(ref.revisionId, orgId)).toMatchObject({
        status: "published",
        modelUsed: MODEL,
      });
    }
    expect(await publicPointer(publicRepo)).not.toBeNull();
    expect(await workspacePointer(ORG_A, privateRepo)).not.toBeNull();
  });

  it("throws ClaimLostError when another run holds the claim or failed the revision", async () => {
    const repoId = await newRepo("public");
    const ref = await claim(identity(repoId, null), "run-1");
    await upsertPage(db, ref, page("overview", 0));

    await expect(
      publishRevision(db, {
        ...ref,
        claimant: "run-2",
        repoId,
        keepSlugs: ["overview"],
        modelUsed: MODEL,
      }),
    ).rejects.toBeInstanceOf(ClaimLostError);

    await failRevision(db, ref, { step: "generatePage", message: "x", detail: null });
    await expect(
      publishRevision(db, { ...ref, repoId, keepSlugs: ["overview"], modelUsed: MODEL }),
    ).rejects.toBeInstanceOf(ClaimLostError);
    expect((await revisionRow(ref.revisionId, null)).status).toBe("failed");
    expect(await publicPointer(repoId)).toBeNull();
  });

  it("refuses a page written after publish", async () => {
    const repoId = await newRepo("public");
    const ref = await publishNew(identity(repoId, null), "run-1");

    await expect(upsertPage(db, ref, page("late", 3))).rejects.toBeInstanceOf(ClaimLostError);
  });

  it("stores a public revision quarantined when its repository turned private meanwhile", async () => {
    const repoId = await newRepo("public");
    const ref = await claim(identity(repoId, null), "run-1");
    await db.update(repos).set({ visibility: "private" }).where(eq(repos.id, repoId));

    await publishRevision(db, { ...ref, repoId, keepSlugs: [], modelUsed: MODEL });

    expect((await revisionRow(ref.revisionId, null)).status).toBe("quarantined");
    expect(await publicPointer(repoId)).toBeNull();
    expect(await findPublishedRevision(db, identity(repoId, null))).toBeNull();
  });

  it("refuses to point another repository at the revision", async () => {
    const repoId = await newRepo("public");
    const otherRepoId = await newRepo("public");
    const ref = await claim(identity(repoId, null), "run-1");

    await expect(
      publishRevision(db, { ...ref, repoId: otherRepoId, keepSlugs: [], modelUsed: MODEL }),
    ).rejects.toThrow(/does not belong/);
    expect((await revisionRow(ref.revisionId, null)).status).toBe("generating");
    expect(await publicPointer(otherRepoId)).toBeNull();
  });

  it("refuses a private publish once the repository left the org's workspace", async () => {
    const repoId = await newRepo("private");
    const ref = await claim(identity(repoId, ORG_A), "run-1");
    await withOrgContext(db, ORG_A, (tx) =>
      tx.delete(workspaceRepos).where(eq(workspaceRepos.repoId, repoId)),
    );

    await expect(
      publishRevision(db, { ...ref, repoId, keepSlugs: [], modelUsed: MODEL }),
    ).rejects.toThrow(/is not in organization/);
    expect((await revisionRow(ref.revisionId, ORG_A)).status).toBe("generating");
  });
});

describe("failRevision", () => {
  it("is a no-op for a non-claimant", async () => {
    const id = identity(await newRepo("public"), null);
    const ref = await claim(id, "run-1");

    await failRevision(
      db,
      { ...ref, claimant: "run-2" },
      { step: "planOutline", message: "x", detail: null },
    );
    expect(await revisionRow(ref.revisionId, null)).toMatchObject({
      status: "generating",
      claimedBy: "run-1",
      failedStep: null,
    });
  });

  it("records the step, the message and its diagnostics, and keeps the last good revision", async () => {
    const repoId = await newRepo("public");
    const good = await publishNew(identity(repoId, null), "run-1");
    const next = await claim(identity(repoId, null, OTHER_SHA), "run-2");

    await failRevision(db, next, {
      step: "generatePage",
      message: "Generation failed during generatePage.",
      detail: "connect ECONNREFUSED 127.0.0.1:5432",
    });

    const failed = await revisionRow(next.revisionId, null);
    expect(failed).toMatchObject({
      status: "failed",
      failedStep: "generatePage",
      failureReason: "Generation failed during generatePage. — connect ECONNREFUSED 127.0.0.1:5432",
      claimedBy: null,
      claimExpiresAt: null,
    });
    expect(failed.finishedAt).toBeInstanceOf(Date);
    expect(await publicPointer(repoId)).toBe(good.revisionId);
    expect(await getServingRevision(db, { orgId: ORG_A, repoId })).toEqual({
      revisionId: good.revisionId,
      orgId: null,
    });
  });

  it("stores the message alone when the failure has no diagnostics", async () => {
    const ref = await claim(identity(await newRepo("private"), ORG_A), "run-1");

    await failRevision(db, ref, {
      step: "planOutline",
      message: "The model provider rejected this organization's API key.",
      detail: null,
    });

    expect(await revisionRow(ref.revisionId, ORG_A)).toMatchObject({
      status: "failed",
      failedStep: "planOutline",
      failureReason: "The model provider rejected this organization's API key.",
    });
  });
});

describe("linkPublishedRevision", () => {
  it("points the shared repos row at a public revision on a cache hit", async () => {
    const repoId = await newRepo("public");
    const older = await publishNew(identity(repoId, null), "run-1");
    const newer = await publishNew(identity(repoId, null, OTHER_SHA), "run-2");
    expect(await publicPointer(repoId)).toBe(newer.revisionId);

    await linkPublishedRevision(db, {
      orgId: ORG_B,
      repoId,
      revisionId: older.revisionId,
      revisionOrgId: null,
    });
    expect(await publicPointer(repoId)).toBe(older.revisionId);
  });

  it("points only this org's workspace row at its private revision", async () => {
    const repoId = await newRepo("private");
    const ref = await publishNew(identity(repoId, ORG_A), "run-1");
    await withOrgContext(db, ORG_A, (tx) =>
      tx
        .update(workspaceRepos)
        .set({ publishedRevisionId: null })
        .where(eq(workspaceRepos.repoId, repoId)),
    );

    await linkPublishedRevision(db, {
      orgId: ORG_A,
      repoId,
      revisionId: ref.revisionId,
      revisionOrgId: ORG_A,
    });
    expect(await workspacePointer(ORG_A, repoId)).toBe(ref.revisionId);
    expect(await workspacePointer(ORG_B, repoId)).toBeNull();
  });

  it("refuses a revision that is not published, or another org's", async () => {
    const repoId = await newRepo("private");
    const generating = await claim(identity(repoId, ORG_A), "run-1");

    await expect(
      linkPublishedRevision(db, {
        orgId: ORG_A,
        repoId,
        revisionId: generating.revisionId,
        revisionOrgId: ORG_A,
      }),
    ).rejects.toThrow(/not a published revision/);
    await expect(
      linkPublishedRevision(db, {
        orgId: ORG_B,
        repoId,
        revisionId: generating.revisionId,
        revisionOrgId: ORG_A,
      }),
    ).rejects.toThrow(/another organization/);
  });

  it("refuses a published revision of another repository", async () => {
    const repoId = await newRepo("public");
    const otherRepoId = await newRepo("public");
    const ref = await publishNew(identity(repoId, null), "run-1");

    await expect(
      linkPublishedRevision(db, {
        orgId: ORG_A,
        repoId: otherRepoId,
        revisionId: ref.revisionId,
        revisionOrgId: null,
      }),
    ).rejects.toThrow(/not a published revision of repository/);
    expect(await publicPointer(otherRepoId)).toBeNull();
  });
});

describe("quarantine", () => {
  it("quarantines and restores only the public published revisions of that repository", async () => {
    const repoId = await newRepo("public");
    const otherRepoId = await newRepo("public");
    const publicRef = await publishNew(identity(repoId, null), "run-1");
    const privateRef = await publishNew(identity(repoId, ORG_A, OTHER_SHA), "run-2");
    const generating = await claim(identity(repoId, null, OTHER_SHA), "run-3");
    const otherRepo = await publishNew(identity(otherRepoId, null), "run-4");

    expect(await quarantinePublicRevisions(db, repoId)).toBe(1);
    expect((await revisionRow(publicRef.revisionId, null)).status).toBe("quarantined");
    expect((await revisionRow(privateRef.revisionId, ORG_A)).status).toBe("published");
    expect((await revisionRow(generating.revisionId, null)).status).toBe("generating");
    expect((await revisionRow(otherRepo.revisionId, null)).status).toBe("published");
    expect(await publicPointer(repoId)).toBe(publicRef.revisionId);

    expect(await restorePublicRevisions(db, repoId)).toBe(1);
    expect((await revisionRow(publicRef.revisionId, null)).status).toBe("published");
    expect(await restorePublicRevisions(db, repoId)).toBe(0);
  });
});

describe("getServingRevision", () => {
  it("serves the public revision of a public repository over the org's private one", async () => {
    const repoId = await newRepo("public");
    const publicRef = await publishNew(identity(repoId, null), "run-1");
    await publishNew(identity(repoId, ORG_A), "run-2");

    expect(await getServingRevision(db, { orgId: ORG_A, repoId })).toEqual({
      revisionId: publicRef.revisionId,
      orgId: null,
    });
  });

  it("serves a public repository's public revision without a workspace entry", async () => {
    const repoId = await newRepo("public", [ORG_A]);
    const publicRef = await publishNew(identity(repoId, null), "run-1");

    expect(await getServingRevision(db, { orgId: ORG_B, repoId })).toEqual({
      revisionId: publicRef.revisionId,
      orgId: null,
    });
  });

  it("falls back to the org's private revision when a public repository has no public one", async () => {
    const repoId = await newRepo("private");
    const privateRef = await publishNew(identity(repoId, ORG_A), "run-1");
    await db.update(repos).set({ visibility: "public" }).where(eq(repos.id, repoId));

    expect(await getServingRevision(db, { orgId: ORG_A, repoId })).toEqual({
      revisionId: privateRef.revisionId,
      orgId: ORG_A,
    });
    expect(await getServingRevision(db, { orgId: ORG_B, repoId })).toBeNull();
  });

  it("serves a private repository's private revision only, never the public one", async () => {
    const repoId = await newRepo("public");
    await publishNew(identity(repoId, null), "run-1");
    await db.update(repos).set({ visibility: "private" }).where(eq(repos.id, repoId));

    expect(await getServingRevision(db, { orgId: ORG_A, repoId })).toBeNull();

    const privateRef = await publishNew(identity(repoId, ORG_A, OTHER_SHA), "run-2");
    expect(await getServingRevision(db, { orgId: ORG_A, repoId })).toEqual({
      revisionId: privateRef.revisionId,
      orgId: ORG_A,
    });
    expect(await getServingRevision(db, { orgId: ORG_B, repoId })).toBeNull();
  });

  it("never serves a quarantined revision", async () => {
    const repoId = await newRepo("public");
    await publishNew(identity(repoId, null), "run-1");
    await quarantinePublicRevisions(db, repoId);

    expect(await getServingRevision(db, { orgId: ORG_A, repoId })).toBeNull();
  });

  it("serves nothing for a repository that has no published revision", async () => {
    const repoId = await newRepo("public");
    await claim(identity(repoId, null), "run-1");

    expect(await getServingRevision(db, { orgId: ORG_A, repoId })).toBeNull();
  });

  it("serves an anonymous reader a public repository's public revision, with no workspace at all", async () => {
    const repoId = await newRepo("public", []);
    const publicRef = await publishNew(identity(repoId, null), "run-1");

    expect(await getServingRevision(db, { orgId: null, repoId })).toEqual({
      revisionId: publicRef.revisionId,
      orgId: null,
    });
  });

  it("never serves an anonymous reader an Organization's private revision", async () => {
    // A public repository whose only revision was generated while it was private.
    const repoId = await newRepo("private");
    await publishNew(identity(repoId, ORG_A), "run-1");
    await db.update(repos).set({ visibility: "public" }).where(eq(repos.id, repoId));

    expect(await getServingRevision(db, { orgId: null, repoId })).toBeNull();
  });

  it("never serves an anonymous reader the public revision of a repository that turned private", async () => {
    // Not quarantined yet: the pointer still names a published public revision.
    const repoId = await newRepo("public");
    await publishNew(identity(repoId, null), "run-1");
    await db.update(repos).set({ visibility: "private" }).where(eq(repos.id, repoId));

    expect(await getServingRevision(db, { orgId: null, repoId })).toBeNull();
  });

  it("never serves an anonymous reader a quarantined, failed or generating revision", async () => {
    const quarantined = await newRepo("public");
    await publishNew(identity(quarantined, null), "run-1");
    await quarantinePublicRevisions(db, quarantined);

    const failed = await newRepo("public");
    const failedRef = await claim(identity(failed, null), "run-2");
    await failRevision(db, failedRef, { step: "outline", message: "Failed.", detail: null });

    const generating = await newRepo("public");
    const generatingRef = await claim(identity(generating, null), "run-3");

    // A pointer can only name a published revision through publishRevision;
    // point at the others by hand to prove the status alone keeps them out.
    for (const [repoId, revisionId] of [
      [failed, failedRef.revisionId],
      [generating, generatingRef.revisionId],
    ] as const) {
      await db.update(repos).set({ publishedRevisionId: revisionId }).where(eq(repos.id, repoId));
    }

    for (const repoId of [quarantined, failed, generating]) {
      expect(await getServingRevision(db, { orgId: null, repoId })).toBeNull();
    }
  });

  it("serves nothing for a repository that does not exist", async () => {
    expect(await getServingRevision(db, { orgId: null, repoId: randomUUID() })).toBeNull();
    expect(await getServingRevision(db, { orgId: ORG_A, repoId: randomUUID() })).toBeNull();
  });
});
