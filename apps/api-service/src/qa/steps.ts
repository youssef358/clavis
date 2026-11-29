import type { ChatRead } from "@clavis/shared";
import type { ReadLedger } from "../tools/repo-tools.js";
import type { WikiReadLedger } from "./wiki-tools.js";

// What the browser is told while the answer agent works, in the answer's stream: each read the
// agent's ledgers record becomes one transient `reading` status part, named exactly as the
// ledger records it, and each search one `searching` part. Nothing here is stored.

/** The reading tools that search rather than read: list_dir, glob and grep. */
const SEARCH_TOOLS: ReadonlySet<string> = new Set(["list_dir", "glob", "grep"]);

/** Whether a call to `toolName` is a search, told as one `searching` step. */
export function isSearchTool(toolName: string): boolean {
  return SEARCH_TOOLS.has(toolName);
}

/**
 * `ledger`, which also tells `onRead` of each range it records: the repository-relative path
 * read_file normalised and the lines it returned. A read that fails records nothing, so it
 * tells nothing; neither does a range the ledger refuses (it throws first).
 */
export function reportReads(ledger: ReadLedger, onRead: (read: ChatRead) => void): ReadLedger {
  return {
    record(path, startLine, endLine) {
      ledger.record(path, startLine, endLine);
      onRead({ kind: "file", path, startLine, endLine });
    },
    citations: () => ledger.citations(),
  };
}

/**
 * `ledger`, which also tells `onRead` of each page it records, with the title the wiki gave it.
 * A page read again is told again, though the ledger lists it once.
 */
export function reportWikiReads(
  ledger: WikiReadLedger,
  onRead: (read: ChatRead) => void,
): WikiReadLedger {
  return {
    record(page) {
      ledger.record(page);
      onRead({ kind: "wiki", slug: page.slug, title: page.title });
    },
    pages: () => ledger.pages(),
  };
}
