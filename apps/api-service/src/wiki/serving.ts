import {
  citation,
  isWikiSlug,
  type WikiFile,
  type WikiPageResponse,
  type WikiSummary,
  type WikiView,
} from "@clavis/shared";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { withOrgContext, type Db, type DbTx } from "../db/client.js";
import { repos, revisionArtifacts, wikiPages, wikiRevisions } from "../db/schema.js";
import { getServingRevision, getServingRevisions, storedOutline } from "./store.js";
import type { Citation, RevisionRef } from "./types.js";

// The wiki read model: what the wiki routes send. Every read starts with
// getServingRevision, which alone decides which revision a reader sees, and
// then reads that revision by id in its own context (null for a public
// revision), as every reader in store.ts does.

/** Who reads, and which repository: `orgId` null is an anonymous reader of a public wiki. */
export type ServingTarget = { orgId: string | null; repoId: string };

/**
 * The repository a public wiki URL names. Case-insensitive, as GitHub's names
 * are (the repos_full_name_lower_idx index); the canonical spelling comes back
 * in `fullName`, for the web-app to redirect to. Whole names are compared,
 * never a pattern, and a stored full_name is always exactly `owner/name`, so
 * an owner or name holding a "/" (a decoded %2F) matches nothing.
 *
 * `full_name` is not unique: a renamed repository keeps its old name until a
 * Refresh records the new one, and a new repository may meanwhile take the
 * old name. Among the rows with that name, the newest whose anonymous serving
 * revision exists wins, so a name never resolves to a repository with nothing
 * to show while another one with the name has a wiki.
 */
export async function findPublicRepo(
  db: Db,
  owner: string,
  name: string,
): Promise<{ repoId: string; fullName: string } | null> {
  const wanted = `${owner}/${name}`;
  // repos is global and RLS-free; the platform context is the anonymous one.
  const rows = await withOrgContext(db, null, (tx) =>
    tx
      .select({ repoId: repos.id, fullName: repos.fullName })
      .from(repos)
      .where(sql`lower(${repos.fullName}) = lower(${wanted})`)
      .orderBy(desc(repos.createdAt), desc(repos.id)),
  );
  for (const row of rows) {
    if (await getServingRevision(db, { orgId: null, repoId: row.repoId })) return row;
  }
  return null;
}

/** What a reader is told of the served revision, in the wiki view and the Workspace list alike. */
function summaryOf(
  served: RevisionRef,
  revision: { commitSha: string; finishedAt: Date | null; createdAt: Date },
): WikiSummary {
  return {
    revisionId: served.revisionId,
    commitSha: revision.commitSha,
    // publishRevision sets finished_at; a row published by any other means
    // falls back to when it was created rather than failing the read.
    publishedAt: (revision.finishedAt ?? revision.createdAt).toISOString(),
    scope: served.orgId === null ? "public" : "org",
  };
}

/**
 * The table of contents of the served revision. It reads each page's slug,
 * title and position, never its markdown (a wiki can hold megabytes of it),
 * and takes summary and kind from the revision's outline. A page missing from
 * the outline gets "" and "topic"; an outline entry with no page (a topic page
 * the run dropped) is not listed, because only stored pages are.
 */
async function readView(tx: DbTx, served: RevisionRef, repoId: string): Promise<WikiView | null> {
  const [revision] = await tx
    .select({
      fullName: repos.fullName,
      commitSha: wikiRevisions.commitSha,
      outline: wikiRevisions.outline,
      finishedAt: wikiRevisions.finishedAt,
      createdAt: wikiRevisions.createdAt,
    })
    .from(wikiRevisions)
    .innerJoin(repos, eq(repos.id, wikiRevisions.repoId))
    .where(and(eq(wikiRevisions.id, served.revisionId), eq(wikiRevisions.repoId, repoId)));
  if (!revision) return null;

  const pages = await tx
    .select({ slug: wikiPages.slug, title: wikiPages.title, position: wikiPages.position })
    .from(wikiPages)
    .where(eq(wikiPages.revisionId, served.revisionId))
    .orderBy(asc(wikiPages.position), asc(wikiPages.slug));

  const outline = storedOutline(revision.outline);
  const planned = new Map((outline?.pages ?? []).map((page) => [page.slug, page]));

  return {
    repo: { repoId, fullName: revision.fullName },
    revision: summaryOf(served, revision),
    pages: pages.map((page) => ({
      slug: page.slug,
      title: page.title,
      summary: planned.get(page.slug)?.summary ?? "",
      kind: planned.get(page.slug)?.kind ?? "topic",
      position: page.position,
    })),
  };
}

/**
 * The served revision of each repository in an Organization's Workspace,
 * without its table of contents, for the Workspace list. A repository that
 * serves nothing has no entry. getServingRevisions decides what is served;
 * then one query reads the revisions it chose, in the Organization's context,
 * which sees its own private revisions and every public one. The same
 * summary as loadWikiView's `revision`.
 */
export async function loadWikiSummaries(
  db: Db,
  target: { orgId: string; repoIds: readonly string[] },
): Promise<Map<string, WikiSummary>> {
  const served = await getServingRevisions(db, target);
  const summaries = new Map<string, WikiSummary>();
  if (served.size === 0) return summaries;
  const revisions = await withOrgContext(db, target.orgId, (tx) =>
    tx
      .select({
        id: wikiRevisions.id,
        repoId: wikiRevisions.repoId,
        commitSha: wikiRevisions.commitSha,
        finishedAt: wikiRevisions.finishedAt,
        createdAt: wikiRevisions.createdAt,
      })
      .from(wikiRevisions)
      .where(
        inArray(
          wikiRevisions.id,
          [...served.values()].map((ref) => ref.revisionId),
        ),
      ),
  );
  const byId = new Map(revisions.map((revision) => [revision.id, revision]));
  for (const [repoId, ref] of served) {
    const revision = byId.get(ref.revisionId);
    if (revision?.repoId === repoId) summaries.set(repoId, summaryOf(ref, revision));
  }
  return summaries;
}

/** The served wiki of a repository: its revision and table of contents. Null when nothing is served. */
export async function loadWikiView(db: Db, target: ServingTarget): Promise<WikiView | null> {
  const served = await getServingRevision(db, target);
  if (!served) return null;
  return withOrgContext(db, served.orgId, (tx) => readView(tx, served, target.repoId));
}

/** One page of the served wiki, with the wiki's table of contents. Null when either is missing. */
export async function loadWikiPage(
  db: Db,
  target: ServingTarget,
  slug: string,
): Promise<WikiPageResponse | null> {
  if (!isWikiSlug(slug)) return null;
  const served = await getServingRevision(db, target);
  if (!served) return null;
  return withOrgContext(db, served.orgId, async (tx) => {
    const wiki = await readView(tx, served, target.repoId);
    if (!wiki) return null;
    const [page] = await tx
      .select({
        slug: wikiPages.slug,
        title: wikiPages.title,
        markdown: wikiPages.markdown,
        citations: wikiPages.citations,
        position: wikiPages.position,
      })
      .from(wikiPages)
      .where(and(eq(wikiPages.revisionId, served.revisionId), eq(wikiPages.slug, slug)));
    if (!page) return null;
    const citations = storedCitations(page.citations, served.revisionId, slug);
    return { wiki, page: { ...page, citations } };
  });
}

/**
 * The page's stored Citations that parse as one. Only upsertPage writes the
 * column, always with a Citation[], but it is untyped jsonb and the web-app
 * parses the response strictly: one malformed Citation would fail the whole
 * page. It is left out instead, as the web-app leaves out a Citation it cannot
 * link, and the log names the revision and the page, never what it held.
 */
function storedCitations(stored: unknown, revisionId: string, slug: string): Citation[] {
  if (!Array.isArray(stored)) {
    console.warn(`Revision ${revisionId}, page ${slug}: its stored Citations are not a list.`);
    return [];
  }
  const kept = stored.flatMap((entry: unknown) => {
    const parsed = citation.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
  const dropped = stored.length - kept.length;
  if (dropped > 0) {
    console.warn(
      `Revision ${revisionId}, page ${slug}: left out ${dropped} stored Citation(s) that do not parse.`,
    );
  }
  return kept;
}

/**
 * A raw file of the served wiki: llms.txt, llms-full.txt, or a page's
 * markdown, exactly as stored. Null when nothing is served or the revision has
 * no such file.
 */
export async function loadWikiFile(
  db: Db,
  target: ServingTarget,
  file: WikiFile,
): Promise<string | null> {
  if (file.kind === "page" && !isWikiSlug(file.slug)) return null;
  const served = await getServingRevision(db, target);
  if (!served) return null;
  const [row] = await withOrgContext(db, served.orgId, (tx) =>
    file.kind === "artifact"
      ? tx
          .select({ text: revisionArtifacts.content })
          .from(revisionArtifacts)
          .where(
            and(
              eq(revisionArtifacts.revisionId, served.revisionId),
              eq(revisionArtifacts.kind, file.artifact),
            ),
          )
      : tx
          .select({ text: wikiPages.markdown })
          .from(wikiPages)
          .where(and(eq(wikiPages.revisionId, served.revisionId), eq(wikiPages.slug, file.slug))),
  );
  return row?.text ?? null;
}
