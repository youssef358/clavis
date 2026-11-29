import { CHAT_RELIED_ON_MAX_ENTRIES, type ChatReliedOn, type ChatWikiSource } from "@clavis/shared";
import { createReadLedger, normalizeRepoPath } from "../tools/repo-tools.js";
import type { Citation } from "../wiki/types.js";
import { wikiSlugOf } from "./wiki-tools.js";

/**
 * What the answer agent read: its read ledgers' Citations and wiki pages. `citations` come merged
 * and sorted, as createReadLedger().citations() returns them: with unmerged touching reads, a cut
 * range could be merged back across them and no longer lie inside one read range.
 */
export interface WhatWasRead {
  citations: Citation[];
  wikiPages: ChatWikiSource[];
}

/** One `files` entry the model wrote, if it is a well-formed range. */
function fileRange(entry: unknown): Citation | null {
  if (typeof entry !== "object" || entry === null) return null;
  const { path, startLine, endLine } = entry as Record<string, unknown>;
  if (typeof path !== "string" || !isLine(startLine) || !isLine(endLine)) return null;
  return endLine < startLine ? null : { path, startLine, endLine };
}

function isLine(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

/** One `wikiPages` entry's slug, as read_wiki_page reads it, if the entry has one. */
function pageSlug(entry: unknown): string | null {
  if (typeof entry !== "object" || entry === null) return null;
  const { slug } = entry as Record<string, unknown>;
  return typeof slug === "string" ? wikiSlugOf(slug) : null;
}

/**
 * What an answer rests on: the entries the model named in the answer tool's `files` and
 * `wikiPages`, checked against what the agent read in this answer.
 *
 * - A file range is kept only for a path read_file read, normalized as read_file normalizes it,
 *   and is cut to the lines that were read: a range shares lines with each read range of its
 *   file, and each shared stretch is kept. A range sharing no line with a read is dropped, as is
 *   an entry that is not `{ path, startLine, endLine }` with whole lines 1 ≤ startLine ≤ endLine.
 *   What is kept is merged and sorted as the read ledger merges reads (createReadLedger).
 * - A wiki page is kept only when read_wiki_page read its slug; its title is the wiki's, never
 *   the model's. Each page once, in the model's order.
 * - At most CHAT_RELIED_ON_MAX_ENTRIES entries in all, code ranges first, so a model cannot
 *   bloat the metadata.
 *
 * Null when nothing survives.
 */
export function reliedOnOf(
  named: { files: readonly unknown[]; wikiPages: readonly unknown[] },
  read: WhatWasRead,
): ChatReliedOn | null {
  const ledger = createReadLedger();
  for (const entry of named.files) {
    const range = fileRange(entry);
    const path = range === null ? null : normalizeRepoPath(range.path);
    if (range === null || path === null) continue;
    for (const readRange of read.citations) {
      if (readRange.path !== path) continue;
      const startLine = Math.max(range.startLine, readRange.startLine);
      const endLine = Math.min(range.endLine, readRange.endLine);
      if (startLine <= endLine) ledger.record(path, startLine, endLine);
    }
  }

  const titles = new Map(read.wikiPages.map((page) => [page.slug, page.title]));
  const pages = new Map<string, string>();
  for (const entry of named.wikiPages) {
    const slug = pageSlug(entry);
    const title = slug === null ? undefined : titles.get(slug);
    if (slug !== null && title !== undefined && !pages.has(slug)) pages.set(slug, title);
  }

  const citations = ledger.citations().slice(0, CHAT_RELIED_ON_MAX_ENTRIES);
  const wikiPages = [...pages]
    .slice(0, CHAT_RELIED_ON_MAX_ENTRIES - citations.length)
    .map(([slug, title]) => ({ slug, title }));
  return citations.length + wikiPages.length === 0 ? null : { citations, wikiPages };
}
