import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { withOrgContext, type Db } from "../src/db/client.js";
import { repos, wikiRevisions } from "../src/db/schema.js";
import {
  checkVisibility,
  dueForVisibility,
  type VisibilityDeps,
} from "../src/refresh/visibility.js";
import { createRepoWithHistory } from "./helpers/git-fixture.js";
import { startGitHttpServer, type GitHttpServer } from "./helpers/git-http-server.js";
import { resetTestDb, setupTestDb } from "./helpers/test-db.js";

const DAY = 24 * 60 * 60 * 1000;

let db: Db;
let close: () => Promise<void>;
let gitServer: GitHttpServer;
const fixtureDirs: string[] = [];
/** Where each repository's git URL points, by full name. */
const remotes = new Map<string, string>();
const purged: string[] = [];

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  // Nobody may read: every repository it serves answers 401, as GitHub does for a private one.
  gitServer = await startGitHttpServer(() => false);
  vi.stubEnv("no_proxy", "127.0.0.1");
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await gitServer.close();
  for (const dir of fixtureDirs) rmSync(dir, { recursive: true, force: true });
  await close();
});

function deps(): VisibilityDeps {
  return {
    db,
    gitUrlFor: (fullName) => remotes.get(fullName) ?? "bogus://example.test/missing.git",
    repoCache: {
      purgeRepo: (repoId: string) => {
        purged.push(repoId);
        return Promise.resolve();
      },
    },
  };
}

/** A public repository with a published public wiki, readable at `url`. */
async function publicWiki(
  url: (fullName: string, dir: string) => string,
  checkedAt: Date | null = null,
  visibility: "public" | "private" = "public",
): Promise<{ repoId: string; revisionId: string; sha: string }> {
  const fixture = createRepoWithHistory([{ "README.md": "# hello\n" }]);
  fixtureDirs.push(fixture.dir);
  const fullName = `visibility/${randomUUID()}`;
  remotes.set(fullName, url(fullName, fixture.dir));
  const [repo] = await db
    .insert(repos)
    .values({
      githubId: randomUUID(),
      fullName,
      visibility,
      defaultBranch: "main",
      visibilityCheckedAt: checkedAt,
    })
    .returning({ id: repos.id });
  const [revision] = await withOrgContext(db, null, (tx) =>
    tx
      .insert(wikiRevisions)
      .values({
        repoId: repo!.id,
        orgId: null,
        commitSha: fixture.shas[0]!,
        generatorVersion: "visibility",
        status: "published",
        keySource: "platform",
      })
      .returning({ id: wikiRevisions.id }),
  );
  await db.update(repos).set({ publishedRevisionId: revision!.id }).where(eq(repos.id, repo!.id));
  return { repoId: repo!.id, revisionId: revision!.id, sha: fixture.shas[0]! };
}

const readable = (_fullName: string, dir: string) => pathToFileURL(dir).toString();
const refused = (fullName: string, dir: string) => gitServer.serve(fullName, dir);
const broken = () => "bogus://example.test/o/r.git";

async function repoOf(repoId: string) {
  const [row] = await db.select().from(repos).where(eq(repos.id, repoId));
  return row!;
}

async function statusOf(revisionId: string) {
  const [row] = await withOrgContext(db, null, (tx) =>
    tx
      .select({ status: wikiRevisions.status })
      .from(wikiRevisions)
      .where(eq(wikiRevisions.id, revisionId)),
  );
  return row!.status;
}

describe("checkVisibility", () => {
  it("finds a readable repository public, with its head, and only dates the check", async () => {
    const wiki = await publicWiki(readable);

    const check = await checkVisibility(deps(), wiki.repoId);

    expect(check).toEqual({ kind: "public", head: { defaultBranch: "main", headSha: wiki.sha } });
    expect(await repoOf(wiki.repoId)).toMatchObject({ visibility: "public" });
    expect((await repoOf(wiki.repoId)).visibilityCheckedAt).toBeInstanceOf(Date);
    expect(await statusOf(wiki.revisionId)).toBe("published");
    expect(purged).not.toContain(wiki.repoId);
  });

  it("quarantines the wiki of a repository that refuses an anonymous read, and purges it", async () => {
    const wiki = await publicWiki(refused);

    expect(await checkVisibility(deps(), wiki.repoId)).toEqual({ kind: "quarantined" });

    expect(await repoOf(wiki.repoId)).toMatchObject({ visibility: "private" });
    expect((await repoOf(wiki.repoId)).visibilityCheckedAt).toBeInstanceOf(Date);
    expect(await statusOf(wiki.revisionId)).toBe("quarantined");
    expect(purged).toContain(wiki.repoId);
  });

  it("changes nothing when git fails for another reason", async () => {
    const wiki = await publicWiki(broken);

    expect(await checkVisibility(deps(), wiki.repoId)).toEqual({ kind: "unreachable" });

    expect(await repoOf(wiki.repoId)).toMatchObject({
      visibility: "public",
      visibilityCheckedAt: null,
    });
    expect(await statusOf(wiki.revisionId)).toBe("published");
    expect(purged).not.toContain(wiki.repoId);
  });

  it("never restores a repository stored private, even when it reads publicly", async () => {
    const wiki = await publicWiki(readable, null, "private");
    await withOrgContext(db, null, (tx) =>
      tx
        .update(wikiRevisions)
        .set({ status: "quarantined" })
        .where(eq(wikiRevisions.id, wiki.revisionId)),
    );

    expect((await checkVisibility(deps(), wiki.repoId)).kind).toBe("public");

    expect(await repoOf(wiki.repoId)).toMatchObject({ visibility: "private" });
    expect(await statusOf(wiki.revisionId)).toBe("quarantined");
  });
});

describe("dueForVisibility", () => {
  it("lists public wikis never read, then those read longest ago, past the interval", async () => {
    const now = new Date();
    const never = await publicWiki(readable, null);
    const old = await publicWiki(readable, new Date(now.getTime() - 3 * DAY));
    const older = await publicWiki(readable, new Date(now.getTime() - 5 * DAY));
    const recent = await publicWiki(readable, new Date(now.getTime() - DAY / 2));
    const stored = await publicWiki(readable, null, "private");

    const due = await dueForVisibility(db, now, DAY);
    const mine = due.filter((id) =>
      [never, old, older, recent, stored].some((wiki) => wiki.repoId === id),
    );

    expect(mine).toEqual([never.repoId, older.repoId, old.repoId]);
  });
});
