import { CHAT_RELIED_ON_MAX_ENTRIES, chatAnswerMetadata } from "@clavis/shared";
import { describe, expect, it } from "vitest";
import { reliedOnOf, type WhatWasRead } from "../src/qa/relied-on.js";

/** What one answer read, as its ledgers report it: merged, sorted ranges; pages first read first. */
const READ: WhatWasRead = {
  citations: [
    { path: "src/router.ts", startLine: 1, endLine: 10 },
    { path: "src/router.ts", startLine: 831, endLine: 900 },
    { path: "test/router.test.ts", startLine: 1, endLine: 400 },
  ],
  wikiPages: [
    { slug: "request-routing", title: "Request routing" },
    { slug: "overview", title: "Overview" },
  ],
};

function files(...entries: unknown[]) {
  return reliedOnOf({ files: entries, wikiPages: [] }, READ);
}

describe("what an answer relied on", () => {
  it("keeps a range inside what was read as it is", () => {
    expect(files({ path: "src/router.ts", startLine: 840, endLine: 845 })).toEqual({
      citations: [{ path: "src/router.ts", startLine: 840, endLine: 845 }],
      wikiPages: [],
    });
  });

  it("cuts a range to the lines that were read", () => {
    expect(files({ path: "src/router.ts", startLine: 830, endLine: 845 })?.citations).toEqual([
      { path: "src/router.ts", startLine: 831, endLine: 845 },
    ]);
    // A range over two reads of the file keeps the lines of each, and not the gap.
    expect(files({ path: "src/router.ts", startLine: 5, endLine: 850 })?.citations).toEqual([
      { path: "src/router.ts", startLine: 5, endLine: 10 },
      { path: "src/router.ts", startLine: 831, endLine: 850 },
    ]);
  });

  it("drops a range that shares no line with a read, and a file that was never read", () => {
    expect(files({ path: "src/router.ts", startLine: 11, endLine: 830 })).toBeNull();
    expect(files({ path: "src/table.ts", startLine: 1, endLine: 5 })).toBeNull();
  });

  it("drops an entry that is not a well-formed range", () => {
    const malformed = [
      null,
      "src/router.ts:1-5",
      { path: "src/router.ts" },
      { path: "src/router.ts", startLine: 0, endLine: 5 },
      { path: "src/router.ts", startLine: 5, endLine: 4 },
      { path: "src/router.ts", startLine: 1.5, endLine: 5 },
      { path: "src/router.ts", startLine: "1", endLine: 5 },
      { path: 7, startLine: 1, endLine: 5 },
      { path: "src/router.ts", startLine: Number.NaN, endLine: 5 },
      { path: "src/router.ts", startLine: -1, endLine: 5 },
      { path: "src/router.ts", startLine: 1, endLine: Number.POSITIVE_INFINITY },
      { path: "src/router.ts", startLine: null, endLine: 5 },
    ];
    expect(files(...malformed)).toBeNull();
    expect(files(...malformed, { path: "src/router.ts", startLine: 2, endLine: 3 })).toEqual({
      citations: [{ path: "src/router.ts", startLine: 2, endLine: 3 }],
      wikiPages: [],
    });
  });

  it("reads a path as read_file does (normalizeRepoPath)", () => {
    expect(files({ path: "./src/../src//router.ts", startLine: 2, endLine: 3 })).toEqual({
      citations: [{ path: "src/router.ts", startLine: 2, endLine: 3 }],
      wikiPages: [],
    });
    expect(files({ path: "../src/router.ts", startLine: 2, endLine: 3 })).toBeNull();
  });

  it("merges and sorts what it keeps, as the read ledger does", () => {
    expect(
      files(
        { path: "test/router.test.ts", startLine: 50, endLine: 60 },
        { path: "src/router.ts", startLine: 6, endLine: 9 },
        { path: "src/router.ts", startLine: 2, endLine: 5 },
        { path: "test/router.test.ts", startLine: 55, endLine: 70 },
      )?.citations,
    ).toEqual([
      { path: "src/router.ts", startLine: 2, endLine: 9 },
      { path: "test/router.test.ts", startLine: 50, endLine: 70 },
    ]);
  });

  it("keeps the wiki pages that were read, with the wiki's title, each once, in the model's order", () => {
    expect(
      reliedOnOf(
        {
          files: [],
          wikiPages: [
            { slug: "overview", title: "Something else" },
            { slug: "storage" },
            { slug: "./request-routing" },
            { slug: "overview" },
            "overview",
            { slug: 3 },
          ],
        },
        READ,
      ),
    ).toEqual({
      citations: [],
      wikiPages: [
        { slug: "overview", title: "Overview" },
        { slug: "request-routing", title: "Request routing" },
      ],
    });
  });

  it("keeps at most CHAT_RELIED_ON_MAX_ENTRIES entries, code ranges first", () => {
    const lines = Array.from({ length: 40 }, (_, at) => ({
      path: "test/router.test.ts",
      startLine: 1 + at * 2,
      endLine: 1 + at * 2,
    }));
    const kept = reliedOnOf({ files: lines, wikiPages: [{ slug: "overview" }] }, READ);
    expect(kept?.citations).toHaveLength(CHAT_RELIED_ON_MAX_ENTRIES);
    expect(kept?.wikiPages).toEqual([]);
    const some = reliedOnOf({ files: lines.slice(0, 29), wikiPages: READ.wikiPages }, READ);
    expect(some?.citations).toHaveLength(29);
    expect(some?.wikiPages).toEqual([{ slug: "request-routing", title: "Request routing" }]);
    // The cap applies after merging: adjacent one-line ranges become one range.
    const adjacent = Array.from({ length: 40 }, (_, at) => ({
      path: "test/router.test.ts",
      startLine: 1 + at,
      endLine: 1 + at,
    }));
    expect(reliedOnOf({ files: adjacent, wikiPages: [{ slug: "overview" }] }, READ)).toEqual({
      citations: [{ path: "test/router.test.ts", startLine: 1, endLine: 40 }],
      wikiPages: [{ slug: "overview", title: "Overview" }],
    });
  });

  it("always satisfies the metadata schema the answer is saved under", () => {
    const reliedOn = reliedOnOf(
      {
        files: [
          { path: "src/router.ts", startLine: 5, endLine: 850 },
          { path: "test/router.test.ts", startLine: 50, endLine: 60 },
        ],
        wikiPages: [{ slug: "overview" }, { slug: "request-routing" }],
      },
      READ,
    );
    expect(reliedOn).not.toBeNull();
    const metadata = {
      outcome: "answered",
      mode: "source",
      citations: READ.citations,
      wikiPages: READ.wikiPages,
      notice: null,
      reliedOn,
    };
    expect(chatAnswerMetadata.safeParse(metadata).success).toBe(true);
  });

  it("is null when the answer named nothing it read", () => {
    expect(reliedOnOf({ files: [], wikiPages: [] }, READ)).toBeNull();
    expect(
      reliedOnOf(
        { files: [{ path: "src/router.ts", startLine: 1, endLine: 5 }], wikiPages: [] },
        { citations: [], wikiPages: [] },
      ),
    ).toBeNull();
  });
});
