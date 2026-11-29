import { isWikiSlug, type ChatWikiSource } from "@clavis/shared";
import { tool, type ToolSet } from "ai";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { withOrgContext, type Db } from "../db/client.js";
import { wikiPages } from "../db/schema.js";
import { createRepeatMemo, repeatNote, type RepeatMemo } from "../tools/repeat-memo.js";
import type { RevisionRef } from "../wiki/types.js";
import { clipText } from "./grounding.js";

/**
 * The wiki pages an answer read with read_wiki_page, which its Sources list beside the code it
 * read: first read first, each page once, as chatAnswerMetadata requires.
 */
export interface WikiReadLedger {
  record(page: { slug: string; title: string }): void;
  pages(): ChatWikiSource[];
}

export function createWikiReadLedger(): WikiReadLedger {
  // A Map keeps insertion order, so the first read of a page fixes its place.
  const read = new Map<string, string>();
  return {
    record(page) {
      if (!read.has(page.slug)) read.set(page.slug, page.title);
    },
    pages() {
      return [...read].map(([slug, title]) => ({ slug, title }));
    },
  };
}

/**
 * The slug read_wiki_page reads for what the model wrote: trimmed, and without the `./` a model
 * writes when it names the page the way it links it (`./architecture`).
 */
export function wikiSlugOf(requested: string): string {
  return requested.trim().replace(/^\.\//, "");
}

/**
 * Characters of one page that read_wiki_page returns. Generated pages are usually far shorter;
 * a longer one keeps its opening and most of its body, and says it was cut.
 */
export const WIKI_PAGE_TOOL_MAX_CHARS = 24_000;

interface WikiToolArgs {
  /** The Chat Session's Organization: the context every read runs in. */
  orgId: string;
  revision: RevisionRef;
  ledger: WikiReadLedger;
  signal?: AbortSignal;
}

/**
 * The answer agent's tool over the pinned Wiki Revision: read_wiki_page({ slug }) returns the
 * page's Markdown under its title, cut at WIKI_PAGE_TOOL_MAX_CHARS with a visible marker, and
 * records the page in `ledger`.
 *
 * Pages are read in `orgId`'s context, where a public revision's pages are visible and only
 * that Organization's private ones, so another Organization's revision reads as a wiki with no
 * pages. Like createRepoTools, the tool never throws for a model's mistake — a malformed slug,
 * or one this wiki does not have — but answers `Error: …` text the model can act on, and records
 * nothing. Cancellation is thrown rather than returned as text.
 *
 * As in createRepoTools, a call this tool set has already made with the same arguments gets a
 * one-line note instead (createRepeatMemo), reads nothing and records nothing. A call whose
 * read failed in the database runs again when it is made again; a slug that is malformed or
 * missing from this wiki gets the note, since the pinned revision answers it the same way. Each
 * call of createWikiTools has a memo of its own.
 */
export function createWikiTools(db: Db, args: WikiToolArgs): ToolSet {
  const memo = createRepeatMemo();
  return {
    read_wiki_page: tool({
      description:
        "Read one page of this repository's wiki by its slug, from the list of the wiki's pages. " +
        "Returns the page's Markdown.",
      inputSchema: z.object({
        slug: z.string().describe('The page\'s slug, e.g. "architecture"'),
      }),
      execute: (input, { abortSignal }) => readWikiPage(db, args, memo, input, abortSignal),
    }),
  };
}

async function readWikiPage(
  db: Db,
  args: WikiToolArgs,
  memo: RepeatMemo,
  input: { slug: string },
  callSignal: AbortSignal | undefined,
): Promise<string> {
  const signal = eitherSignal(args.signal, callSignal);
  signal?.throwIfAborted();
  if (memo.seen("read_wiki_page", input)) return repeatNote("read_wiki_page");
  memo.remember("read_wiki_page", input);
  const slug = wikiSlugOf(input.slug);
  if (!isWikiSlug(slug)) {
    return (
      "Error: that is not a page slug. Slugs are lowercase words joined by dashes; use one from " +
      "the wiki's page list."
    );
  }

  let page: { title: string; markdown: string } | undefined;
  try {
    [page] = await withOrgContext(db, args.orgId, (tx) =>
      tx
        .select({ title: wikiPages.title, markdown: wikiPages.markdown })
        .from(wikiPages)
        .where(and(eq(wikiPages.revisionId, args.revision.revisionId), eq(wikiPages.slug, slug)))
        .limit(1),
    );
  } catch (error) {
    memo.forget("read_wiki_page", input);
    if (signal?.aborted) throw error;
    // A fault of ours, not the model's; a failed query's message quotes the query, so it stays
    // out of the transcript.
    return "Error: the tool failed unexpectedly";
  }
  signal?.throwIfAborted();
  if (page === undefined) {
    return `Error: this wiki has no page "${slug}"; use one of the slugs in the wiki's page list.`;
  }

  args.ledger.record({ slug, title: page.title });
  return [
    `Wiki page "${slug}": ${page.title}`,
    "",
    clipText(page.markdown, WIKI_PAGE_TOOL_MAX_CHARS),
  ].join("\n");
}

function eitherSignal(
  a: AbortSignal | undefined,
  b: AbortSignal | undefined,
): AbortSignal | undefined {
  if (a && b && a !== b) return AbortSignal.any([a, b]);
  return a ?? b;
}
