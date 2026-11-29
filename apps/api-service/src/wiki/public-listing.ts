import { PUBLIC_WIKI_PAGE_MAX, type PublicWikiList } from "@clavis/shared";
import { and, count, desc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { withOrgContext, type Db } from "../db/client.js";
import { decodeCursor, encodeCursor, exactUtc, olderThan } from "../db/cursor.js";
import { repos, wikiPages, wikiRevisions } from "../db/schema.js";
import { getServingRevisions } from "./store.js";

// The public listing: every repository whose wiki an anonymous reader is
// served, newest published first, searchable by name and description. It
// names no Organization: it reads only `repos`, public revisions and their pages, in the
// platform context, where no Organization's rows are visible at all.

/** The words of a search: split on white space, each kept once. Every one must match. */
export function searchWords(query: string): string[] {
  return [...new Set(query.split(/\s+/u).filter((word) => word !== ""))];
}

function pageSize(limit: number | undefined): number {
  if (limit === undefined) return PUBLIC_WIKI_PAGE_MAX;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(`limit must be a positive integer, got ${limit}`);
  }
  return Math.min(limit, PUBLIC_WIKI_PAGE_MAX);
}

/**
 * The public wikis, newest published first by (publish time, repository id),
 * `limit` at a time (30 by default and at most). `query`'s words must each
 * appear, ignoring case, in the repository's full name or in its description;
 * `cursor` is the `nextCursor` of the previous page, and a malformed one
 * throws InvalidCursorError (src/db/cursor.ts).
 *
 * A repository is listed when an anonymous reader is served its wiki: the query
 * reads the candidates, public repositories whose public pointer names a
 * published public revision, in the order the page needs, and
 * getServingRevisions then decides; a candidate it does not serve (quarantined
 * between the two reads) is left out of the page, and so is one whose pointer
 * moved to another revision between them (its page count and date would be
 * stale). Among rows that share a name, only the one findPublicRepo would open
 * is listed: the newest.
 *
 * `total` counts the candidates the search matches. `nextCursor` points past
 * the last candidate read, so a page left short by the serving decision still
 * leads to the next one.
 */
export async function listPublicWikis(
  db: Db,
  options: { query?: string; cursor?: string | null; limit?: number } = {},
): Promise<PublicWikiList> {
  const limit = pageSize(options.limit);
  const after = options.cursor == null ? null : decodeCursor(options.cursor);
  const words = searchWords(options.query ?? "");

  const { rows, total, pageCounts } = await withOrgContext(db, null, async (tx) => {
    // One row per name, as findPublicRepo resolves a name: the newest repository.
    const named = tx.$with("named").as(
      tx
        .selectDistinctOn([sql`lower(${repos.fullName})`], {
          repoId: repos.id,
          fullName: repos.fullName,
          description: repos.description,
          language: repos.language,
          stars: repos.stars,
          revisionId: sql<string>`${wikiRevisions.id}`.as("revision_id"),
          publishedAt:
            sql<string>`coalesce(${wikiRevisions.finishedAt}, ${wikiRevisions.createdAt})`.as(
              "published_at",
            ),
        })
        .from(repos)
        .innerJoin(
          wikiRevisions,
          and(eq(wikiRevisions.id, repos.publishedRevisionId), eq(wikiRevisions.repoId, repos.id)),
        )
        .where(
          and(
            eq(repos.visibility, "public"),
            isNull(wikiRevisions.orgId),
            eq(wikiRevisions.status, "published"),
          ),
        )
        .orderBy(sql`lower(${repos.fullName})`, desc(repos.createdAt), desc(repos.id)),
    );
    const matching: SQL | undefined = and(
      ...words.map(
        (word) =>
          sql`(strpos(lower(${named.fullName}), lower(${word})) > 0 or strpos(lower(coalesce(${named.description}, '')), lower(${word})) > 0)`,
      ),
    );

    const rows = await tx
      .with(named)
      .select({
        repoId: named.repoId,
        fullName: named.fullName,
        description: named.description,
        language: named.language,
        stars: named.stars,
        revisionId: named.revisionId,
        publishedAt: exactUtc(named.publishedAt),
      })
      .from(named)
      .where(and(matching, after ? olderThan(named.publishedAt, named.repoId, after) : undefined))
      .orderBy(desc(named.publishedAt), desc(named.repoId))
      // One row more than the page, to know whether there is a next page.
      .limit(limit + 1);
    const [matched] = await tx.with(named).select({ n: count() }).from(named).where(matching);

    const revisionIds = rows.slice(0, limit).map((row) => row.revisionId);
    const pageCounts = new Map<string, number>();
    if (revisionIds.length > 0) {
      const counted = await tx
        .select({ revisionId: wikiPages.revisionId, n: count() })
        .from(wikiPages)
        .where(inArray(wikiPages.revisionId, revisionIds))
        .groupBy(wikiPages.revisionId);
      for (const { revisionId, n } of counted) pageCounts.set(revisionId, n);
    }
    return { rows, total: matched?.n ?? 0, pageCounts };
  });

  const page = rows.slice(0, limit);
  const served = await getServingRevisions(db, {
    orgId: null,
    repoIds: page.map((row) => row.repoId),
  });
  const last = page.at(-1);
  return {
    wikis: page
      .filter((row) => served.get(row.repoId)?.revisionId === row.revisionId)
      .map((row) => ({
        fullName: row.fullName,
        description: row.description,
        language: row.language,
        stars: row.stars,
        pageCount: pageCounts.get(row.revisionId) ?? 0,
        publishedAt: new Date(row.publishedAt).toISOString(),
      })),
    total,
    nextCursor:
      rows.length > limit && last ? encodeCursor({ at: last.publishedAt, id: last.repoId }) : null,
  };
}
