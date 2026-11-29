import { randomUUID } from "node:crypto";
import { format } from "node:util";
import { wikiPageResponse, wikiView, type Citation } from "@clavis/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { withOrgContext, type Db } from "../src/db/client.js";
import { repos, wikiRevisions } from "../src/db/schema.js";
import { findPublicRepo, loadWikiFile, loadWikiPage, loadWikiView } from "../src/wiki/serving.js";
import { claimRevision, failRevision, quarantinePublicRevisions } from "../src/wiki/store.js";
import { resetTestDb, seedOrganizations, setupTestDb } from "./helpers/test-db.js";
import {
  WIKI_SHA,
  WIKI_VERSION,
  insertRepo,
  planned,
  publishWiki,
  storedPage,
} from "./helpers/wiki-fixture.js";

const ORG_A = "org_serving_a";
const ORG_B = "org_serving_b";
const OTHER_SHA = "89e6c98d92887913cadf06b2adb97f26cde4849b";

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

/** A name no other test uses, so lookups by name never meet another test's rows. */
function uniqueName(prefix = "acme"): string {
  return `${prefix}/lib-${randomUUID().slice(0, 8)}`;
}

/** A public repository in both Workspaces with a published public wiki. */
async function publicWiki(fullName = uniqueName()) {
  const repoId = await insertRepo(db, { fullName, visibility: "public", orgs: [ORG_A, ORG_B] });
  const revisionId = await publishWiki(db, { repoId, orgId: null });
  return { repoId, revisionId, fullName };
}

/** Points the shared public pointer at a revision, as a stale or hand-made pointer would. */
async function pointPublicAt(repoId: string, revisionId: string): Promise<void> {
  await db.update(repos).set({ publishedRevisionId: revisionId }).where(eq(repos.id, repoId));
}

describe("loadWikiView", () => {
  it("serves an Organization its own private wiki, and another Organization nothing", async () => {
    const repoId = await insertRepo(db, {
      fullName: uniqueName(),
      visibility: "private",
      orgs: [ORG_A, ORG_B],
    });
    const revisionId = await publishWiki(db, { repoId, orgId: ORG_A });

    const view = await loadWikiView(db, { orgId: ORG_A, repoId });
    expect(view?.revision).toMatchObject({ revisionId, commitSha: WIKI_SHA, scope: "org" });
    expect(wikiView.parse(view)).toEqual(view);
    expect(await loadWikiView(db, { orgId: ORG_B, repoId })).toBeNull();
    expect(await loadWikiView(db, { orgId: null, repoId })).toBeNull();
  });

  it("serves an anonymous reader a public repository's public wiki", async () => {
    const { repoId, revisionId, fullName } = await publicWiki();
    const [published] = await withOrgContext(db, null, (tx) =>
      tx
        .select({ finishedAt: wikiRevisions.finishedAt })
        .from(wikiRevisions)
        .where(eq(wikiRevisions.id, revisionId)),
    );

    const view = await loadWikiView(db, { orgId: null, repoId });
    expect(view).toEqual({
      repo: { repoId, fullName },
      revision: {
        revisionId,
        commitSha: WIKI_SHA,
        // When publishRevision finished it, as JSON.stringify writes a Date.
        publishedAt: published!.finishedAt!.toISOString(),
        scope: "public",
      },
      pages: [
        {
          slug: "overview",
          title: "Title of overview",
          summary: "What overview covers.",
          kind: "overview",
          position: 0,
        },
        {
          slug: "architecture",
          title: "Title of architecture",
          summary: "What architecture covers.",
          kind: "architecture",
          position: 1,
        },
      ],
    });
    expect(wikiView.parse(view)).toEqual(view);
    // An Organization is served the same shared revision.
    expect((await loadWikiView(db, { orgId: ORG_A, repoId }))?.revision).toEqual(view?.revision);
  });

  it("never serves an anonymous reader a private repository's wiki, even through a stale public pointer", async () => {
    const { repoId } = await publicWiki();
    // The repository turned private, and nothing quarantined its public
    // revision yet: the pointer still names a published public revision.
    await db.update(repos).set({ visibility: "private" }).where(eq(repos.id, repoId));

    expect(await loadWikiView(db, { orgId: null, repoId })).toBeNull();
    expect(await loadWikiView(db, { orgId: ORG_A, repoId })).toBeNull();
  });

  it("never serves an anonymous reader an Organization's private revision of a public repository", async () => {
    // Generated while the repository was private; it is public now but has no
    // public revision yet. The Organization still sees its own.
    const repoId = await insertRepo(db, {
      fullName: uniqueName(),
      visibility: "private",
      orgs: [ORG_A],
    });
    await publishWiki(db, { repoId, orgId: ORG_A });
    await db.update(repos).set({ visibility: "public" }).where(eq(repos.id, repoId));

    expect(await loadWikiView(db, { orgId: null, repoId })).toBeNull();
    expect((await loadWikiView(db, { orgId: ORG_A, repoId }))?.revision.scope).toBe("org");
  });

  it("never serves a quarantined, failed or generating revision", async () => {
    const quarantined = await publicWiki();
    await quarantinePublicRevisions(db, quarantined.repoId);

    const failed = await insertRepo(db, { fullName: uniqueName(), visibility: "public" });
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
    await pointPublicAt(failed, failedClaim.revisionId);

    const generating = await insertRepo(db, { fullName: uniqueName(), visibility: "public" });
    const generatingClaim = await claimRevision(
      db,
      { repoId: generating, orgId: null, commitSha: WIKI_SHA, generatorVersion: WIKI_VERSION },
      "run-generating",
      "platform",
    );
    await pointPublicAt(generating, generatingClaim.revisionId);

    for (const repoId of [quarantined.repoId, failed, generating]) {
      expect(await loadWikiView(db, { orgId: null, repoId })).toBeNull();
      expect(await loadWikiView(db, { orgId: ORG_A, repoId })).toBeNull();
    }
  });

  it("lists the table of contents in position order, with the outline's summaries and kinds", async () => {
    const repoId = await insertRepo(db, { fullName: uniqueName(), visibility: "public" });
    await publishWiki(db, {
      repoId,
      orgId: null,
      outline: {
        pages: [
          planned("overview", "overview", "What it is."),
          planned("architecture", "architecture", "How it fits."),
          planned("request-routing", "topic", "How a request finds its handler."),
          // Planned, then dropped by the run: no page was stored.
          planned("dropped-topic", "topic"),
          planned("storage", "topic", "Where data lives."),
        ],
      },
      // Written out of order; one page is in no outline entry.
      pages: [
        storedPage("storage", 3),
        storedPage("overview", 0),
        storedPage("unplanned", 4),
        storedPage("request-routing", 2),
        storedPage("architecture", 1),
      ],
    });

    const view = await loadWikiView(db, { orgId: null, repoId });
    expect(view?.pages).toEqual([
      {
        slug: "overview",
        title: "Title of overview",
        summary: "What it is.",
        kind: "overview",
        position: 0,
      },
      {
        slug: "architecture",
        title: "Title of architecture",
        summary: "How it fits.",
        kind: "architecture",
        position: 1,
      },
      {
        slug: "request-routing",
        title: "Title of request-routing",
        summary: "How a request finds its handler.",
        kind: "topic",
        position: 2,
      },
      {
        slug: "storage",
        title: "Title of storage",
        summary: "Where data lives.",
        kind: "topic",
        position: 3,
      },
      { slug: "unplanned", title: "Title of unplanned", summary: "", kind: "topic", position: 4 },
    ]);
  });

  it("serves nothing for a repository that does not exist", async () => {
    expect(await loadWikiView(db, { orgId: null, repoId: randomUUID() })).toBeNull();
    expect(await loadWikiView(db, { orgId: ORG_A, repoId: randomUUID() })).toBeNull();
  });
});

describe("findPublicRepo", () => {
  it("finds a public wiki whatever the case of the name, and returns the canonical spelling", async () => {
    const fullName = `Acme-${randomUUID().slice(0, 8)}/Widgets.JS`;
    const { repoId } = await publicWiki(fullName);
    const [owner, name] = fullName.split("/") as [string, string];

    for (const [o, n] of [
      [owner, name],
      [owner.toLowerCase(), name.toLowerCase()],
      [owner.toUpperCase(), name.toUpperCase()],
    ] as const) {
      expect(await findPublicRepo(db, o, n)).toEqual({ repoId, fullName });
    }
  });

  it("finds nothing for a private repository, one with no wiki, or an unknown name", async () => {
    const privateRepo = uniqueName();
    const repoId = await insertRepo(db, {
      fullName: privateRepo,
      visibility: "private",
      orgs: [ORG_A],
    });
    await publishWiki(db, { repoId, orgId: ORG_A });
    const noWiki = uniqueName();
    await insertRepo(db, { fullName: noWiki, visibility: "public", orgs: [ORG_A] });

    for (const fullName of [privateRepo, noWiki, uniqueName()]) {
      const [owner, name] = fullName.split("/") as [string, string];
      expect(await findPublicRepo(db, owner, name)).toBeNull();
    }
  });

  it("takes exactly one owner and one name, never a path", async () => {
    const { fullName } = await publicWiki();
    const [owner, name] = fullName.split("/") as [string, string];
    expect(await findPublicRepo(db, "", name)).toBeNull();
    expect(await findPublicRepo(db, owner, "")).toBeNull();
    expect(await findPublicRepo(db, `${owner}/${name}`, "x")).toBeNull();
    // A LIKE pattern would match this; the lookup compares whole names.
    expect(await findPublicRepo(db, owner, "%")).toBeNull();
  });

  it("among rows sharing a name after a rename, picks the newest one that serves", async () => {
    // GitHub moved the old repository to a new name; a new repository took the
    // old name. Until a Refresh records the rename, both rows say the old name.
    const fullName = uniqueName();
    const [owner, name] = fullName.split("/") as [string, string];
    const older = await insertRepo(db, {
      fullName,
      visibility: "public",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    await publishWiki(db, { repoId: older, orgId: null });
    const newer = await insertRepo(db, {
      fullName: fullName.toUpperCase(),
      visibility: "public",
      createdAt: new Date("2026-06-01T00:00:00.000Z"),
    });

    // The newer row has no wiki yet: the name still shows the older one's.
    expect(await findPublicRepo(db, owner, name)).toEqual({ repoId: older, fullName });

    await publishWiki(db, { repoId: newer, orgId: null, commitSha: OTHER_SHA });
    expect(await findPublicRepo(db, owner, name)).toEqual({
      repoId: newer,
      fullName: fullName.toUpperCase(),
    });

    // A newest row that is private serves no anonymous reader: skipped.
    const newest = await insertRepo(db, {
      fullName,
      visibility: "private",
      orgs: [ORG_A],
      createdAt: new Date("2026-09-01T00:00:00.000Z"),
    });
    await publishWiki(db, { repoId: newest, orgId: ORG_A });
    expect((await findPublicRepo(db, owner, name))?.repoId).toBe(newer);
  });
});

describe("loadWikiPage", () => {
  it("serves one page, its markdown and Citations, with the wiki's table of contents", async () => {
    const repoId = await insertRepo(db, { fullName: uniqueName(), visibility: "public" });
    const markdown = "# Architecture\r\n\r\nSee [the overview](./overview). Café ✓\n";
    await publishWiki(db, {
      repoId,
      orgId: null,
      pages: [storedPage("overview", 0), storedPage("architecture", 1, markdown)],
    });

    const found = await loadWikiPage(db, { orgId: null, repoId }, "architecture");
    expect(found?.page).toEqual({
      slug: "architecture",
      title: "Title of architecture",
      markdown,
      citations: [{ path: "src/index.ts", startLine: 1, endLine: 5 }],
      position: 1,
    });
    expect(found?.wiki).toEqual(await loadWikiView(db, { orgId: null, repoId }));
    expect(wikiPageResponse.parse(found)).toEqual(found);
  });

  it("leaves out a stored Citation that does not parse, and says which page holds it", async () => {
    const repoId = await insertRepo(db, { fullName: uniqueName(), visibility: "public" });
    const good = { path: "src/index.ts", startLine: 1, endLine: 5 };
    // upsertPage stores the column as it is given: untyped jsonb.
    const stored = [
      good,
      { path: "src/secret-name.ts", startLine: 9, endLine: 3 },
      { startLine: 1, endLine: 2 },
      { path: "src/index.ts", startLine: "1", endLine: 2 },
      { ...good, note: "extra" },
      "src/index.ts:1-5",
      null,
    ] as unknown as Citation[];
    const revisionId = await publishWiki(db, {
      repoId,
      orgId: null,
      pages: [storedPage("overview", 0), { ...storedPage("architecture", 1), citations: stored }],
    });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const found = await loadWikiPage(db, { orgId: null, repoId }, "architecture");
      expect(found?.page.citations).toEqual([good]);
      // The web-app parses the response strictly: the page still passes.
      expect(wikiPageResponse.parse(found)).toEqual(found);

      expect(warn).toHaveBeenCalledTimes(1);
      const text = format(...(warn.mock.calls[0] as unknown[]));
      expect(text).toContain(revisionId);
      expect(text).toContain("architecture");
      expect(text).not.toContain("secret-name");

      // A page whose Citations are fine says nothing.
      expect((await loadWikiPage(db, { orgId: null, repoId }, "overview"))?.page.citations).toEqual(
        [good],
      );
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("serves no Citation from a column that is not a list", async () => {
    const repoId = await insertRepo(db, { fullName: uniqueName(), visibility: "public" });
    const page = {
      ...storedPage("overview", 0),
      citations: { path: "x" } as unknown as Citation[],
    };
    await publishWiki(db, { repoId, orgId: null, pages: [page, storedPage("architecture", 1)] });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const found = await loadWikiPage(db, { orgId: null, repoId }, "overview");
      expect(found?.page.citations).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("serves no dropped page, no unknown slug and nothing that is not a slug", async () => {
    const repoId = await insertRepo(db, { fullName: uniqueName(), visibility: "public" });
    await publishWiki(db, {
      repoId,
      orgId: null,
      outline: {
        pages: [
          planned("overview", "overview"),
          planned("architecture", "architecture"),
          planned("dropped-topic", "topic"),
        ],
      },
      pages: [storedPage("overview", 0), storedPage("architecture", 1)],
    });

    for (const slug of [
      "dropped-topic",
      "missing",
      "Overview",
      "../overview",
      "a".repeat(61),
      "",
    ]) {
      expect(await loadWikiPage(db, { orgId: null, repoId }, slug), slug).toBeNull();
    }
  });

  it("serves another Organization none of a private wiki's pages", async () => {
    const repoId = await insertRepo(db, {
      fullName: uniqueName(),
      visibility: "private",
      orgs: [ORG_A, ORG_B],
    });
    await publishWiki(db, { repoId, orgId: ORG_A });

    expect((await loadWikiPage(db, { orgId: ORG_A, repoId }, "overview"))?.page.slug).toBe(
      "overview",
    );
    expect(await loadWikiPage(db, { orgId: ORG_B, repoId }, "overview")).toBeNull();
    expect(await loadWikiPage(db, { orgId: null, repoId }, "overview")).toBeNull();
  });
});

describe("loadWikiFile", () => {
  it("serves both artifacts and each page's markdown exactly as stored", async () => {
    const repoId = await insertRepo(db, { fullName: uniqueName(), visibility: "public" });
    const llmsTxt = "# acme/widgets\n\n> What it is.\n\n## Pages\n\n- [Overview](./overview.md)\n";
    const llmsFullTxt = "# acme/widgets\n\n<!-- page: overview -->\n# Overview\n";
    const overview = "# Overview\r\n\r\nTabs\tand trailing spaces  \nnaïve ✓";
    await publishWiki(db, {
      repoId,
      orgId: null,
      pages: [storedPage("overview", 0, overview), storedPage("architecture", 1)],
      llmsTxt,
      llmsFullTxt,
    });
    const target = { orgId: null, repoId };

    expect(await loadWikiFile(db, target, { kind: "artifact", artifact: "llms_txt" })).toBe(
      llmsTxt,
    );
    expect(await loadWikiFile(db, target, { kind: "artifact", artifact: "llms_full_txt" })).toBe(
      llmsFullTxt,
    );
    expect(await loadWikiFile(db, target, { kind: "page", slug: "overview" })).toBe(overview);
    expect(await loadWikiFile(db, target, { kind: "page", slug: "missing" })).toBeNull();
    expect(await loadWikiFile(db, target, { kind: "page", slug: "Overview" })).toBeNull();
  });

  it("serves no file of a wiki the reader is not served", async () => {
    const repoId = await insertRepo(db, {
      fullName: uniqueName(),
      visibility: "private",
      orgs: [ORG_A, ORG_B],
    });
    await publishWiki(db, { repoId, orgId: ORG_A });
    const llms = { kind: "artifact", artifact: "llms_txt" } as const;
    const page = { kind: "page", slug: "overview" } as const;

    expect(await loadWikiFile(db, { orgId: ORG_A, repoId }, llms)).toBe("# llms.txt\n");
    for (const orgId of [ORG_B, null]) {
      expect(await loadWikiFile(db, { orgId, repoId }, llms)).toBeNull();
      expect(await loadWikiFile(db, { orgId, repoId }, page)).toBeNull();
    }
  });
});
