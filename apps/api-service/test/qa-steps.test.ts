import type { ChatRead } from "@clavis/shared";
import { describe, expect, it } from "vitest";
import { isSearchTool, reportReads, reportWikiReads } from "../src/qa/steps.js";
import { createWikiReadLedger } from "../src/qa/wiki-tools.js";
import { createReadLedger } from "../src/tools/repo-tools.js";

describe("reportReads", () => {
  it("tells each range read_file records, and keeps the ledger's own Citations", () => {
    const told: ChatRead[] = [];
    const ledger = reportReads(createReadLedger(), (read) => told.push(read));

    ledger.record("src/router.ts", 1, 80);
    ledger.record("src/router.ts", 81, 120);
    ledger.record("src/table.ts", 7, 7);

    expect(told).toEqual([
      { kind: "file", path: "src/router.ts", startLine: 1, endLine: 80 },
      { kind: "file", path: "src/router.ts", startLine: 81, endLine: 120 },
      { kind: "file", path: "src/table.ts", startLine: 7, endLine: 7 },
    ]);
    // The ledger still merges what touches: the Sources are unchanged.
    expect(ledger.citations()).toEqual([
      { path: "src/router.ts", startLine: 1, endLine: 120 },
      { path: "src/table.ts", startLine: 7, endLine: 7 },
    ]);
  });

  it("tells nothing of a range the ledger refuses", () => {
    const told: ChatRead[] = [];
    const ledger = reportReads(createReadLedger(), (read) => told.push(read));

    expect(() => ledger.record("src/router.ts", 9, 3)).toThrow(RangeError);
    expect(told).toEqual([]);
    expect(ledger.citations()).toEqual([]);
  });
});

describe("reportWikiReads", () => {
  it("tells each page read, again when it is read again, with the wiki's title", () => {
    const told: ChatRead[] = [];
    const ledger = reportWikiReads(createWikiReadLedger(), (read) => told.push(read));

    ledger.record({ slug: "request-routing", title: "Request routing" });
    ledger.record({ slug: "overview", title: "Overview" });
    ledger.record({ slug: "request-routing", title: "Request routing" });

    expect(told).toEqual([
      { kind: "wiki", slug: "request-routing", title: "Request routing" },
      { kind: "wiki", slug: "overview", title: "Overview" },
      { kind: "wiki", slug: "request-routing", title: "Request routing" },
    ]);
    // The Sources list each page once, first read first.
    expect(ledger.pages()).toEqual([
      { slug: "request-routing", title: "Request routing" },
      { slug: "overview", title: "Overview" },
    ]);
  });
});

describe("isSearchTool", () => {
  it("counts list_dir, glob and grep as searches, and nothing else", () => {
    expect(["list_dir", "glob", "grep"].map(isSearchTool)).toEqual([true, true, true]);
    expect(["read_file", "read_wiki_page", "answer", "Grep"].map(isSearchTool)).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });
});
