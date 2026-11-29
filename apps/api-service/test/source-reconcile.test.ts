import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { withOrgContext, type Db } from "../src/db/client.js";
import { repos, wikiRevisions, workspaceRepos } from "../src/db/schema.js";
import type { GithubClient } from "../src/github/client.js";
import {
  loadWorkspaceRepo,
  reconcileVisibility,
  type ReconcileDeps,
} from "../src/source/reconcile.js";
import { claimRevision, publishRevision } from "../src/wiki/store.js";
import { resetTestDb, seedOrganizations, seedUser, setupTestDb } from "./helpers/test-db.js";

const ORG_A = "org_reconcile_a";
const ORG_B = "org_reconcile_b";
const USER = "user_reconcile";
const HEAD_SHA = "c".repeat(40);

let db: Db;
let closeDb: () => Promise<void>;
let lastGithubId = 6_000;

/** What the repository looked like at each purge, in order. */
const purges: Array<{ repoId: string } & Snapshot> = [];

interface Snapshot {
  visibility: string | undefined;
  defaultBranch: string | undefined;
  /** The statuses of the repository's public revisions. */
  publicRevisions: string[];
}

/** Reconciliation reads nothing from GitHub and runs no git: those belong to resolution. */
const unreachable = (): Promise<never> =>
  Promise.reject(new Error("reconciliation must not call GitHub"));
const github: GithubClient = {
  getRepo: unreachable,
  getRepoAsInstallation: unreachable,
  getUserByLogin: unreachable,
  getInstallationAccount: unreachable,
  mintInstallationToken: unreachable,
};

function deps(): ReconcileDeps {
  return {
    db,
    github,
    gitUrlFor: () => {
      throw new Error("reconciliation must not run git");
    },
    repoCache: {
      // Records what the database held when the purge ran, to pin its place in the order.
      purgeRepo: async (repoId) => {
        purges.push({ repoId, ...(await snapshot(repoId)) });
      },
    },
  };
}

/** The repository row (global, RLS-free) and its public revisions, read in the platform context. */
async function snapshot(repoId: string): Promise<Snapshot> {
  const [row] = await db
    .select({ visibility: repos.visibility, defaultBranch: repos.defaultBranch })
    .from(repos)
    .where(eq(repos.id, repoId));
  const revisions = await withOrgContext(db, null, (tx) =>
    tx
      .select({ status: wikiRevisions.status })
      .from(wikiRevisions)
      .where(eq(wikiRevisions.repoId, repoId)),
  );
  return {
    visibility: row?.visibility,
    defaultBranch: row?.defaultBranch,
    publicRevisions: revisions.map((revision) => revision.status),
  };
}

async function entryStatus(orgId: string, repoId: string): Promise<string | undefined> {
  const [row] = await withOrgContext(db, orgId, (tx) =>
    tx
      .select({ status: workspaceRepos.status })
      .from(workspaceRepos)
      .where(and(eq(workspaceRepos.orgId, orgId), eq(workspaceRepos.repoId, repoId))),
  );
  return row?.status;
}

/**
 * A public repository in ORG_A's Workspace, its default branch stored as "master", with a
 * published public wiki, as an earlier Generation left it.
 */
async function publishedPublicRepo(): Promise<string> {
  lastGithubId += 1;
  const [row] = await db
    .insert(repos)
    .values({
      githubId: String(lastGithubId),
      fullName: `acme/reconcile-${lastGithubId}`,
      visibility: "public",
      defaultBranch: "master",
    })
    .returning({ id: repos.id });
  const repoId = row!.id;
  await withOrgContext(db, ORG_A, (tx) =>
    tx.insert(workspaceRepos).values({ orgId: ORG_A, repoId, addedBy: USER }),
  );
  const claim = await claimRevision(
    db,
    { repoId, orgId: null, commitSha: HEAD_SHA, generatorVersion: "test+openrouter:model" },
    "test/claimant",
    "platform",
  );
  if (claim.kind !== "claimed") throw new Error(`expected a claim, got ${claim.kind}`);
  await publishRevision(db, {
    revisionId: claim.revisionId,
    orgId: null,
    claimant: "test/claimant",
    repoId,
    keepSlugs: [],
    modelUsed: "model",
  });
  return repoId;
}

beforeAll(async () => {
  ({ db, close: closeDb } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG_A, ORG_B]);
  await seedUser(USER, [ORG_A]);
});

afterAll(async () => {
  await closeDb?.();
});

beforeEach(() => {
  purges.length = 0;
});

describe("loadWorkspaceRepo", () => {
  it("reads the repository through the Organization's Workspace entry, and nothing without one", async () => {
    const repoId = await publishedPublicRepo();

    expect(await loadWorkspaceRepo(db, ORG_A, repoId)).toEqual({
      id: repoId,
      githubId: String(lastGithubId),
      fullName: `acme/reconcile-${lastGithubId}`,
      visibility: "public",
      defaultBranch: "master",
    });
    expect(await loadWorkspaceRepo(db, ORG_B, repoId)).toBeNull();
    expect(await loadWorkspaceRepo(db, ORG_A, randomUUID())).toBeNull();
  });
});

describe("reconcileVisibility", () => {
  const head = { defaultBranch: "main", headSha: HEAD_SHA };

  it("makes a repository that reads anonymously public again: wiki restored, entry working, nothing purged", async () => {
    const repoId = await publishedPublicRepo();
    // An earlier check found it unavailable.
    await reconcileVisibility(deps(), { orgId: ORG_A, repoId }, "public", { kind: "unavailable" });
    purges.length = 0;

    await reconcileVisibility(deps(), { orgId: ORG_A, repoId }, "private", {
      kind: "public",
      head,
    });

    expect(await snapshot(repoId)).toEqual({
      visibility: "public",
      defaultBranch: "main",
      publicRevisions: ["published"],
    });
    expect(await entryStatus(ORG_A, repoId)).toBe("active");
    expect(purges).toEqual([]);
  });

  it("purges straight after the visibility write, then quarantines, as the repository turns private", async () => {
    const repoId = await publishedPublicRepo();

    await reconcileVisibility(deps(), { orgId: ORG_A, repoId }, "public", {
      kind: "private",
      head,
      installationId: "inst-a",
    });

    // Already private when the purge ran, and its wiki not yet quarantined: a quarantine that
    // fails and is retried cannot skip the purge.
    expect(purges).toEqual([
      { repoId, visibility: "private", defaultBranch: "main", publicRevisions: ["published"] },
    ]);
    expect(await snapshot(repoId)).toEqual({
      visibility: "private",
      defaultBranch: "main",
      publicRevisions: ["quarantined"],
    });
    expect(await entryStatus(ORG_A, repoId)).toBe("active");
  });

  it("completes a quarantine a crash left undone, without purging a repository already private", async () => {
    const repoId = await publishedPublicRepo();
    // A crash right after the visibility write: the wiki is still published.
    await db.update(repos).set({ visibility: "private" }).where(eq(repos.id, repoId));

    await reconcileVisibility(deps(), { orgId: ORG_A, repoId }, "private", {
      kind: "private",
      head,
      installationId: "inst-a",
    });

    expect((await snapshot(repoId)).publicRevisions).toEqual(["quarantined"]);
    // Its checkouts may be in use by this and other runs.
    expect(purges).toEqual([]);
  });

  it("treats unavailable as a flip: entry broken, wiki quarantined, checkouts purged every time", async () => {
    const repoId = await publishedPublicRepo();

    await reconcileVisibility(deps(), { orgId: ORG_A, repoId }, "public", { kind: "unavailable" });
    await reconcileVisibility(deps(), { orgId: ORG_A, repoId }, "private", {
      kind: "unavailable",
    });

    // No head was read, so the default branch stays as stored.
    expect(await snapshot(repoId)).toEqual({
      visibility: "private",
      defaultBranch: "master",
      publicRevisions: ["quarantined"],
    });
    expect(await entryStatus(ORG_A, repoId)).toBe("broken");
    expect(purges.map((purge) => purge.repoId)).toEqual([repoId, repoId]);
  });
});
