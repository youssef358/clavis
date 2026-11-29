import { randomUUID } from "node:crypto";
import { withOrgContext, type Db } from "../../src/db/client.js";
import { repos, workspaceRepos } from "../../src/db/schema.js";
import {
  claimRevision,
  publishRevision,
  putArtifact,
  saveOutline,
  upsertPage,
} from "../../src/wiki/store.js";
import type { Outline, OutlinePage, PageRecord } from "../../src/wiki/types.js";

// Published wikis for the read-side tests, written through src/wiki/store.ts
// exactly as the pipeline writes them (claim, outline, pages, artifacts,
// publish), so a test never serves a row shape the pipeline cannot produce.

export const WIKI_SHA = "3f786850e387550fdab836ed7e6dc881de23001b";
export const WIKI_VERSION = "2026-11-08.1+openrouter:test/model";

/** A repository row, in the given Organizations' Workspaces. `repos` is global: seeded with no context. */
export async function insertRepo(
  db: Db,
  repo: {
    fullName: string;
    visibility: "public" | "private";
    orgs?: string[];
    createdAt?: Date;
  },
): Promise<string> {
  const [row] = await db
    .insert(repos)
    .values({
      githubId: randomUUID(),
      fullName: repo.fullName,
      visibility: repo.visibility,
      defaultBranch: "main",
      ...(repo.createdAt ? { createdAt: repo.createdAt } : {}),
    })
    .returning({ id: repos.id });
  const repoId = row!.id;
  for (const orgId of repo.orgs ?? []) {
    await withOrgContext(db, orgId, (tx) =>
      tx.insert(workspaceRepos).values({ orgId, repoId, addedBy: "user_wiki_fixture" }),
    );
  }
  return repoId;
}

/** An outline entry, as the outline step plans it. */
export function planned(
  slug: string,
  kind: OutlinePage["kind"],
  summary = `What ${slug} covers.`,
): OutlinePage {
  return { slug, title: slug, summary, kind, candidateFiles: [] };
}

/** A stored page with one Citation. */
export function storedPage(
  slug: string,
  position: number,
  markdown = `# ${slug}\n\nBody of ${slug}.\n`,
): PageRecord {
  return {
    slug,
    title: `Title of ${slug}`,
    markdown,
    citations: [{ path: "src/index.ts", startLine: 1, endLine: 5 }],
    position,
  };
}

export const DEFAULT_OUTLINE: Outline = {
  pages: [planned("overview", "overview"), planned("architecture", "architecture")],
};

export interface WikiFixture {
  repoId: string;
  /** null: the shared public revision; an org id: that Organization's private one. */
  orgId: string | null;
  commitSha?: string;
  outline?: Outline;
  /** Default: the outline's pages, in outline order. */
  pages?: PageRecord[];
  llmsTxt?: string;
  llmsFullTxt?: string;
}

/**
 * Claims, writes and publishes a revision; returns its id. A public revision
 * moves `repos.published_revision_id`, a private one the org's Workspace
 * pointer (the repository must be in that Workspace), as publishRevision does.
 */
export async function publishWiki(db: Db, wiki: WikiFixture): Promise<string> {
  const outline = wiki.outline ?? DEFAULT_OUTLINE;
  const pages = wiki.pages ?? outline.pages.map((page, index) => storedPage(page.slug, index));
  const claimant = `generate-wiki:fixture:${wiki.repoId}/${randomUUID()}`;
  const claimed = await claimRevision(
    db,
    {
      repoId: wiki.repoId,
      orgId: wiki.orgId,
      commitSha: wiki.commitSha ?? WIKI_SHA,
      generatorVersion: WIKI_VERSION,
    },
    claimant,
    wiki.orgId === null ? "platform" : "org",
  );
  if (claimed.kind !== "claimed") throw new Error(`fixture claim answered ${claimed.kind}`);
  const ref = { revisionId: claimed.revisionId, orgId: wiki.orgId, claimant };

  await saveOutline(db, ref, outline);
  for (const page of pages) await upsertPage(db, ref, page);
  await putArtifact(db, ref, "llms_txt", wiki.llmsTxt ?? "# llms.txt\n");
  await putArtifact(db, ref, "llms_full_txt", wiki.llmsFullTxt ?? "# llms-full.txt\n");
  await publishRevision(db, {
    ...ref,
    repoId: wiki.repoId,
    keepSlugs: pages.map((page) => page.slug),
    modelUsed: "test/model",
  });
  return claimed.revisionId;
}
