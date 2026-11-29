import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client.js";
import { GROUNDING_MAX_CHARS, loadGrounding, loadPinnedRevision } from "../src/qa/grounding.js";
import { quarantinePublicRevisions } from "../src/wiki/store.js";
import type { Outline } from "../src/wiki/types.js";
import { resetTestDb, seedOrganizations, setupTestDb } from "./helpers/test-db.js";
import {
  WIKI_SHA,
  insertRepo,
  planned,
  publishWiki,
  storedPage,
  type WikiFixture,
} from "./helpers/wiki-fixture.js";

const ORG_A = "org_grounding_a";
/** Another tenant: it sees public revisions, never ORG_A's private ones. */
const ORG_B = "org_grounding_b";

/** Positions follow the outline, so "zeta" comes before "alpha": the order is not by slug. */
const OUTLINE: Outline = {
  pages: [
    planned("overview", "overview"),
    planned("architecture", "architecture"),
    planned("zeta", "topic"),
    planned("alpha", "topic"),
  ],
};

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

function uniqueName(): string {
  return `acme/grounding-${randomUUID().slice(0, 8)}`;
}

/** A public repository in both Workspaces; its shared public revision, published. */
async function publicWiki(wiki: Partial<WikiFixture> = {}) {
  const fullName = uniqueName();
  const repoId = await insertRepo(db, { fullName, visibility: "public", orgs: [ORG_A, ORG_B] });
  const revisionId = await publishWiki(db, { repoId, orgId: null, ...wiki });
  return { fullName, repoId, revisionId };
}

describe("loadPinnedRevision", () => {
  it("reads a public revision, with its repository's name, in any Organization's context", async () => {
    const { fullName, repoId, revisionId } = await publicWiki();

    expect(await loadPinnedRevision(db, { orgId: ORG_A, revisionId })).toEqual({
      revisionId,
      orgId: null,
      repoId,
      fullName,
      commitSha: WIKI_SHA,
      status: "published",
    });
    expect(await loadPinnedRevision(db, { orgId: ORG_B, revisionId })).toMatchObject({
      revisionId,
    });
  });

  it("reads an Organization's private revision in its own context only", async () => {
    const repoId = await insertRepo(db, {
      fullName: uniqueName(),
      visibility: "private",
      orgs: [ORG_A, ORG_B],
    });
    const revisionId = await publishWiki(db, { repoId, orgId: ORG_A });

    expect(await loadPinnedRevision(db, { orgId: ORG_A, revisionId })).toMatchObject({
      revisionId,
      orgId: ORG_A,
      status: "published",
    });
    expect(await loadPinnedRevision(db, { orgId: ORG_B, revisionId })).toBeNull();
  });

  it("returns a quarantined revision with its status, for the answerer to refuse", async () => {
    const { repoId, revisionId } = await publicWiki();
    await quarantinePublicRevisions(db, repoId);

    expect(await loadPinnedRevision(db, { orgId: ORG_A, revisionId })).toMatchObject({
      revisionId,
      status: "quarantined",
    });
  });

  it("is null for a revision that does not exist", async () => {
    expect(await loadPinnedRevision(db, { orgId: ORG_A, revisionId: randomUUID() })).toBeNull();
  });
});

describe("loadGrounding", () => {
  it("gives llms.txt, the Overview page and every page's slug and title in position order", async () => {
    const llmsTxt = "# acme/lib\n\n- [Overview](overview.md): what lib is for\n";
    const { revisionId } = await publicWiki({ outline: OUTLINE, llmsTxt });

    expect(await loadGrounding(db, { orgId: ORG_A }, { revisionId, orgId: null })).toEqual({
      llmsTxt,
      overview: { title: "Title of overview", markdown: "# overview\n\nBody of overview.\n" },
      pages: [
        { slug: "overview", title: "Title of overview" },
        { slug: "architecture", title: "Title of architecture" },
        { slug: "zeta", title: "Title of zeta" },
        { slug: "alpha", title: "Title of alpha" },
      ],
    });
  });

  it("cuts llms.txt and the Overview at their caps and says so", async () => {
    const llmsTxt = "l".repeat(GROUNDING_MAX_CHARS.llmsTxt + 500);
    // 12 characters of heading, then exactly the cap: 12 characters over it.
    const overview = `# Overview\n\n${"o".repeat(GROUNDING_MAX_CHARS.overview)}`;
    const { revisionId } = await publicWiki({
      llmsTxt,
      pages: [storedPage("overview", 0, overview), storedPage("architecture", 1)],
    });

    const grounding = await loadGrounding(db, { orgId: ORG_A }, { revisionId, orgId: null });
    expect(grounding.llmsTxt).toBe(
      `${"l".repeat(12_000)}\n\n[cut at 12000 characters: 500 more not shown]`,
    );
    expect(grounding.overview?.markdown).toBe(
      `${overview.slice(0, 16_000)}\n\n[cut at 16000 characters: 12 more not shown]`,
    );
  });

  it("has no Overview when the revision has no overview page", async () => {
    const { revisionId } = await publicWiki({
      outline: { pages: [planned("architecture", "architecture")] },
    });

    const grounding = await loadGrounding(db, { orgId: ORG_A }, { revisionId, orgId: null });
    expect(grounding.overview).toBeNull();
    expect(grounding.pages).toEqual([{ slug: "architecture", title: "Title of architecture" }]);
  });

  it("reads nothing of another Organization's private revision", async () => {
    const repoId = await insertRepo(db, {
      fullName: uniqueName(),
      visibility: "private",
      orgs: [ORG_A, ORG_B],
    });
    const revisionId = await publishWiki(db, { repoId, orgId: ORG_A, llmsTxt: "secret map\n" });

    expect(await loadGrounding(db, { orgId: ORG_B }, { revisionId, orgId: ORG_A })).toEqual({
      llmsTxt: "",
      overview: null,
      pages: [],
    });
    expect((await loadGrounding(db, { orgId: ORG_A }, { revisionId, orgId: ORG_A })).llmsTxt).toBe(
      "secret map\n",
    );
  });
});
