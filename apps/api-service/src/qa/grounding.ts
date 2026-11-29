import { and, asc, eq, isNull, or } from "drizzle-orm";
import { withOrgContext, type Db } from "../db/client.js";
import { repos, revisionArtifacts, wikiPages, wikiRevisions } from "../db/schema.js";
import type { RevisionRef, RevisionStatus } from "../wiki/types.js";

/** The Wiki Revision a Chat Session is pinned to, and the repository it documents. */
export interface PinnedRevision {
  revisionId: string;
  /** null for a public revision; the Organization's id for its private one. */
  orgId: string | null;
  repoId: string;
  fullName: string;
  commitSha: string;
  status: RevisionStatus;
}

/**
 * The revision a Chat Session is pinned to, with its repository's current name. It is read in
 * the session's org context, where a public revision is visible and only that Organization's
 * private ones: another Organization's private revision reads as null, like one that does not
 * exist. The status is returned as stored (a quarantined revision too): the answerer refuses
 * anything but `published`.
 */
export async function loadPinnedRevision(
  db: Db,
  session: { orgId: string; revisionId: string },
): Promise<PinnedRevision | null> {
  const [row] = await withOrgContext(db, session.orgId, (tx) =>
    tx
      .select({
        revisionId: wikiRevisions.id,
        orgId: wikiRevisions.orgId,
        repoId: wikiRevisions.repoId,
        // repos is global and RLS-free: the join adds the name, never a visibility.
        fullName: repos.fullName,
        commitSha: wikiRevisions.commitSha,
        status: wikiRevisions.status,
      })
      .from(wikiRevisions)
      .innerJoin(repos, eq(repos.id, wikiRevisions.repoId))
      .where(
        and(
          eq(wikiRevisions.id, session.revisionId),
          or(isNull(wikiRevisions.orgId), eq(wikiRevisions.orgId, session.orgId)),
        ),
      )
      .limit(1),
  );
  return row ?? null;
}

/**
 * How much of llms.txt and of the Overview page every answer carries in its instructions.
 * Together about 8k tokens: the wiki's map, without paying for the whole wiki on every model
 * call. Anything else the answer needs it reads with read_wiki_page.
 */
export const GROUNDING_MAX_CHARS = { llmsTxt: 12_000, overview: 16_000 } as const;

/** What every answer is told of the pinned wiki before it reads anything. */
export interface Grounding {
  /** The revision's llms.txt, clipped to GROUNDING_MAX_CHARS.llmsTxt; "" when it has none. */
  llmsTxt: string;
  /** The Overview page, its markdown clipped to GROUNDING_MAX_CHARS.overview; null without one. */
  overview: { title: string; markdown: string } | null;
  /** Every page's slug and title, in position order: the slugs an answer may link to. */
  pages: Array<{ slug: string; title: string }>;
}

/** The outline always gives the Overview this slug, at position 0 (src/generation/outline.ts). */
const OVERVIEW_SLUG = "overview";

/**
 * The pinned revision's llms.txt, Overview page and page list, read in one transaction in the
 * session's org context (not the revision's own, as src/wiki/store.ts reads): a public
 * revision's rows are visible there, and a revision of another Organization reads as an empty
 * wiki instead of being served to the wrong tenant. The page list reads slugs and titles only,
 * never every page's markdown.
 */
export async function loadGrounding(
  db: Db,
  session: { orgId: string },
  revision: RevisionRef,
): Promise<Grounding> {
  return withOrgContext(db, session.orgId, async (tx) => {
    const [artifact] = await tx
      .select({ content: revisionArtifacts.content })
      .from(revisionArtifacts)
      .where(
        and(
          eq(revisionArtifacts.revisionId, revision.revisionId),
          eq(revisionArtifacts.kind, "llms_txt"),
        ),
      );
    const pages = await tx
      .select({ slug: wikiPages.slug, title: wikiPages.title })
      .from(wikiPages)
      .where(eq(wikiPages.revisionId, revision.revisionId))
      .orderBy(asc(wikiPages.position), asc(wikiPages.slug));
    const [overview] = await tx
      .select({ title: wikiPages.title, markdown: wikiPages.markdown })
      .from(wikiPages)
      .where(and(eq(wikiPages.revisionId, revision.revisionId), eq(wikiPages.slug, OVERVIEW_SLUG)));
    return {
      llmsTxt: clipText(artifact?.content ?? "", GROUNDING_MAX_CHARS.llmsTxt),
      overview: overview
        ? {
            title: overview.title,
            markdown: clipText(overview.markdown, GROUNDING_MAX_CHARS.overview),
          }
        : null,
      pages,
    };
  });
}

/**
 * `text` cut after `maxChars` characters, followed by a line that says so and how much was left
 * out, so the model knows it holds only part of it. Text within the cap is returned unchanged.
 */
export function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const left = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n\n[cut at ${maxChars} characters: ${left} more not shown]`;
}
