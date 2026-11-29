import { publicWikiList } from "@clavis/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withOrgContext, type Db } from "../src/db/client.js";
import { InvalidCursorError } from "../src/db/cursor.js";
import { repos, wikiRevisions } from "../src/db/schema.js";
import { listPublicWikis, searchWords } from "../src/wiki/public-listing.js";
import { findPublicRepo, loadWikiView } from "../src/wiki/serving.js";
import { claimRevision, failRevision, quarantinePublicRevisions } from "../src/wiki/store.js";
import { resetTestDb, seedOrganizations, setupTestDb } from "./helpers/test-db.js";
import {
  WIKI_SHA,
  WIKI_VERSION,
  insertRepo,
  planned,
  publishWiki,
} from "./helpers/wiki-fixture.js";

const ORG_A = "org_listing_a";
const ORG_B = "org_listing_b";

let db: Db;
let close: () => Promise<void>;

beforeAll(() => {
  ({ db, close } = setupTestDb());
});

// The listing reads every public wiki in the database, so each test starts from none.
beforeEach(async () => {
  await resetTestDb();
  await seedOrganizations([ORG_A, ORG_B]);
});

afterAll(async () => {
  await close();
});

type About = { description?: string | null; language?: string | null; stars?: number | null };

/** A public repository in both Workspaces, with a published public wiki of `pages` pages. */
async function publicWiki(fullName: string, about: About = {}, pages = 2) {
  const repoId = await insertRepo(db, { fullName, visibility: "public", orgs: [ORG_A, ORG_B] });
  if (Object.keys(about).length > 0) {
    await db.update(repos).set(about).where(eq(repos.id, repoId));
  }
  const outline = {
    pages: Array.from({ length: pages }, (_, index) =>
      planned(index === 0 ? "overview" : `topic-${index}`, index === 0 ? "overview" : "topic"),
    ),
  };
  const revisionId = await publishWiki(db, { repoId, orgId: null, outline });
  return { repoId, revisionId };
}

/** When a revision was published, as publishRevision stamped it. */
async function finishedAt(revisionId: string): Promise<Date> {
  const [row] = await withOrgContext(db, null, (tx) =>
    tx
      .select({ finishedAt: wikiRevisions.finishedAt })
      .from(wikiRevisions)
      .where(eq(wikiRevisions.id, revisionId)),
  );
  return row!.finishedAt!;
}

/** Moves a public revision's publish time, as a wiki published at another moment would have. */
async function publishedOn(revisionId: string, at: Date): Promise<void> {
  await withOrgContext(db, null, (tx) =>
    tx.update(wikiRevisions).set({ finishedAt: at }).where(eq(wikiRevisions.id, revisionId)),
  );
}

async function names(query?: string): Promise<string[]> {
  return (await listPublicWikis(db, { query })).wikis.map((wiki) => wiki.fullName);
}

describe("searchWords", () => {
  it("splits on white space and keeps each word once", () => {
    expect(searchWords("  web   framework\tweb ")).toEqual(["web", "framework"]);
    expect(searchWords(" \n ")).toEqual([]);
  });
});

describe("listPublicWikis", () => {
  it("lists a published public wiki with GitHub's words, its page count and its publish time", async () => {
    const { revisionId } = await publicWiki(
      "sindresorhus/is",
      { description: "Type check values", language: "TypeScript", stars: 1_700 },
      14,
    );

    const list = await listPublicWikis(db);

    expect(list).toEqual({
      wikis: [
        {
          fullName: "sindresorhus/is",
          description: "Type check values",
          language: "TypeScript",
          stars: 1_700,
          pageCount: 14,
          publishedAt: (await finishedAt(revisionId)).toISOString(),
        },
      ],
      total: 1,
      nextCursor: null,
    });
    expect(publicWikiList.parse(list)).toEqual(list);
  });

  it("shows nulls for a repository that no add or Refresh has described", async () => {
    await publicWiki("acme/undescribed");

    expect((await listPublicWikis(db)).wikis[0]).toMatchObject({
      description: null,
      language: null,
      stars: null,
    });
  });

  it("leaves out every wiki an anonymous reader is not served", async () => {
    await publicWiki("acme/listed");

    const quarantined = await publicWiki("acme/quarantined");
    await quarantinePublicRevisions(db, quarantined.repoId);

    const failed = await insertRepo(db, { fullName: "acme/failed", visibility: "public" });
    const failedClaim = await claimRevision(
      db,
      { repoId: failed, orgId: null, commitSha: WIKI_SHA, generatorVersion: WIKI_VERSION },
      "run-failed",
      "platform",
    );
    await failRevision(
      db,
      { revisionId: failedClaim.revisionId, orgId: null, claimant: "run-failed" },
      { step: "outline", message: "Generation failed during the outline step.", detail: null },
    );
    await db
      .update(repos)
      .set({ publishedRevisionId: failedClaim.revisionId })
      .where(eq(repos.id, failed));

    const generating = await insertRepo(db, { fullName: "acme/generating", visibility: "public" });
    const generatingClaim = await claimRevision(
      db,
      { repoId: generating, orgId: null, commitSha: WIKI_SHA, generatorVersion: WIKI_VERSION },
      "run-generating",
      "platform",
    );
    await db
      .update(repos)
      .set({ publishedRevisionId: generatingClaim.revisionId })
      .where(eq(repos.id, generating));

    // A private repository's own wiki, in ORG_A's Workspace.
    const secret = await insertRepo(db, {
      fullName: "acme/secret",
      visibility: "private",
      orgs: [ORG_A],
    });
    await publishWiki(db, { repoId: secret, orgId: ORG_A });

    // A public wiki whose repository is stored private now (it turned private).
    const turned = await publicWiki("acme/turned-private");
    await db.update(repos).set({ visibility: "private" }).where(eq(repos.id, turned.repoId));

    expect(await names()).toEqual(["acme/listed"]);
    expect((await listPublicWikis(db)).total).toBe(1);
  });

  it("lists a name once, as the repository its public wiki address opens", async () => {
    // A repository renamed away keeps its old name until a Refresh; a new one took the name.
    const old = await insertRepo(db, {
      fullName: "acme/reused",
      visibility: "public",
      createdAt: new Date("2026-01-01T00:00:00Z"),
    });
    await db.update(repos).set({ description: "The old one." }).where(eq(repos.id, old));
    await publishWiki(db, { repoId: old, orgId: null });
    await publicWiki("ACME/Reused", { description: "The new one." });

    const list = await listPublicWikis(db);

    expect(list.wikis).toHaveLength(1);
    expect(list.wikis[0]).toMatchObject({ fullName: "ACME/Reused", description: "The new one." });
    expect(list.total).toBe(1);
    const opened = await findPublicRepo(db, "acme", "reused");
    expect(opened?.fullName).toBe("ACME/Reused");
    expect((await loadWikiView(db, { orgId: null, repoId: opened!.repoId }))?.pages).toHaveLength(
      list.wikis[0]!.pageCount,
    );
  });

  it("lists the served row of a name when the newest row of that name is not served", async () => {
    const old = await insertRepo(db, {
      fullName: "acme/reused",
      visibility: "public",
      createdAt: new Date("2026-01-01T00:00:00Z"),
    });
    await db.update(repos).set({ description: "The old one." }).where(eq(repos.id, old));
    await publishWiki(db, { repoId: old, orgId: null });
    const newer = await publicWiki("ACME/Reused");
    await quarantinePublicRevisions(db, newer.repoId);

    const list = await listPublicWikis(db);

    expect(list.wikis).toHaveLength(1);
    expect(list.wikis[0]).toMatchObject({ fullName: "acme/reused", description: "The old one." });
    const opened = await findPublicRepo(db, "acme", "reused");
    expect(opened?.repoId).toBe(old);
  });

  it("searches the row it lists, not an older row of the same name", async () => {
    const old = await insertRepo(db, {
      fullName: "acme/reused",
      visibility: "public",
      createdAt: new Date("2026-01-01T00:00:00Z"),
    });
    await db.update(repos).set({ description: "Matches flask." }).where(eq(repos.id, old));
    await publishWiki(db, { repoId: old, orgId: null });
    await publicWiki("ACME/Reused", { description: "Something else." });

    expect(await names("flask")).toEqual([]);
    expect(await names()).toEqual(["ACME/Reused"]);
  });

  it("caps a page at 30 wikis, whatever the limit asked", async () => {
    for (let n = 1; n <= 31; n++) await publicWiki(`acme/w-${n}`);

    for (const options of [{}, { limit: 500 }]) {
      const list = await listPublicWikis(db, options);
      expect(list.wikis).toHaveLength(30);
      expect(list.total).toBe(31);
      expect(list.nextCursor).not.toBeNull();
    }
  });

  it("falls back to the revision's creation time when it has no finish time", async () => {
    const { revisionId } = await publicWiki("acme/unfinished");
    await withOrgContext(db, null, (tx) =>
      tx.update(wikiRevisions).set({ finishedAt: null }).where(eq(wikiRevisions.id, revisionId)),
    );
    const [row] = await withOrgContext(db, null, (tx) =>
      tx
        .select({ createdAt: wikiRevisions.createdAt })
        .from(wikiRevisions)
        .where(eq(wikiRevisions.id, revisionId)),
    );

    expect((await listPublicWikis(db)).wikis[0]!.publishedAt).toBe(row!.createdAt.toISOString());
  });

  it("leaves out a repository whose public pointer names another repository's revision", async () => {
    const one = await publicWiki("acme/one");
    const two = await insertRepo(db, { fullName: "acme/two", visibility: "public" });
    await db.update(repos).set({ publishedRevisionId: one.revisionId }).where(eq(repos.id, two));

    expect(await names()).toEqual(["acme/one"]);
    expect((await listPublicWikis(db)).total).toBe(1);
  });

  it("matches every word in the name or the description, ignoring case", async () => {
    await publicWiki("pallets/flask", {
      description: "The Python micro framework for building web applications.",
    });
    await publicWiki("expressjs/express", {
      description: "Fast, unopinionated, minimalist web framework for node.",
    });
    await publicWiki("psf/requests", { description: "A simple, yet elegant, HTTP library." });
    await publicWiki("acme/no_words");
    await publicWiki("acme/oxw");

    expect(await names("FLASK")).toEqual(["pallets/flask"]);
    expect((await names("web framework")).sort()).toEqual(["expressjs/express", "pallets/flask"]);
    expect(await names("python Framework")).toEqual(["pallets/flask"]);
    expect(await names("http psf")).toEqual(["psf/requests"]);
    expect(await names("node flask")).toEqual([]);
    expect((await listPublicWikis(db, { query: "web framework" })).total).toBe(2);
    expect(await names("   ")).toHaveLength(5);
    // The words are text, never a pattern.
    expect(await names("%")).toEqual([]);
    expect(await names("o_w")).toEqual(["acme/no_words"]);
  });

  it("pages newest first with the cursor, each wiki once", async () => {
    const day = (n: number) => new Date(Date.UTC(2026, 10, n, 12));
    for (const [index, name] of ["a", "b", "c", "d", "e"].entries()) {
      const { revisionId } = await publicWiki(`acme/${name}`);
      await publishedOn(revisionId, day(10 + index));
    }

    const first = await listPublicWikis(db, { limit: 2 });
    const second = await listPublicWikis(db, { limit: 2, cursor: first.nextCursor });
    const third = await listPublicWikis(db, { limit: 2, cursor: second.nextCursor });

    expect([first, second, third].map((page) => page.wikis.map((wiki) => wiki.fullName))).toEqual([
      ["acme/e", "acme/d"],
      ["acme/c", "acme/b"],
      ["acme/a"],
    ]);
    expect([first, second, third].map((page) => page.total)).toEqual([5, 5, 5]);
    expect(third.nextCursor).toBeNull();
    expect(first.wikis[0]!.publishedAt).toBe(day(14).toISOString());
  });

  it("orders wikis published in the same microsecond by repository id, and pages them", async () => {
    const at = new Date("2026-11-20T09:00:00.123Z");
    const ids: string[] = [];
    for (const name of ["x", "y", "z"]) {
      const { repoId, revisionId } = await publicWiki(`acme/${name}`);
      await publishedOn(revisionId, at);
      ids.push(repoId);
    }
    const byId = new Map(ids.map((id, index) => [id, `acme/${["x", "y", "z"][index]}`]));
    const expected = [...ids]
      .sort()
      .reverse()
      .map((id) => byId.get(id));

    const first = await listPublicWikis(db, { limit: 2 });
    const rest = await listPublicWikis(db, { limit: 2, cursor: first.nextCursor });

    expect([...first.wikis, ...rest.wikis].map((wiki) => wiki.fullName)).toEqual(expected);
  });

  it("keeps a search across pages", async () => {
    for (const name of ["flask-a", "flask-b", "flask-c", "django"])
      await publicWiki(`acme/${name}`);

    const first = await listPublicWikis(db, { query: "flask", limit: 2 });
    const rest = await listPublicWikis(db, { query: "flask", limit: 2, cursor: first.nextCursor });

    expect([...first.wikis, ...rest.wikis].map((wiki) => wiki.fullName).sort()).toEqual([
      "acme/flask-a",
      "acme/flask-b",
      "acme/flask-c",
    ]);
    expect(rest.nextCursor).toBeNull();
  });

  it("refuses a cursor it did not issue, and a limit that is not a page", async () => {
    const forged = (text: string) => Buffer.from(text, "utf8").toString("base64url");
    for (const cursor of [
      "not-a-cursor",
      forged("2026-02-31T00:00:00.000000Z|8a1f0c52-5d0e-4a8e-9a4c-2f1f8f7f6b11"),
      forged("2026-11-20T09:00:00.000000Z|not-a-uuid"),
      forged("0000-01-01T00:00:00.000000Z|00000000-0000-0000-0000-000000000000"),
    ]) {
      await expect(listPublicWikis(db, { cursor })).rejects.toBeInstanceOf(InvalidCursorError);
    }
    await expect(listPublicWikis(db, { limit: 0 })).rejects.toBeInstanceOf(RangeError);
    await publicWiki("acme/one");
    expect((await listPublicWikis(db, { limit: 500 })).wikis).toHaveLength(1);
  });

  it("names no Organization", async () => {
    await publicWiki("acme/shared", { description: "In two Workspaces." });

    const list = await listPublicWikis(db);

    expect(Object.keys(list.wikis[0]!).sort()).toEqual([
      "description",
      "fullName",
      "language",
      "pageCount",
      "publishedAt",
      "stars",
    ]);
    expect(JSON.stringify(list)).not.toMatch(/org_listing/);
  });
});
