import { describe, expect, it } from "vitest";
import { findFencedBlocks } from "../src/markdown/fences.js";

describe("findFencedBlocks", () => {
  it("reports every fence with its lower-cased language", () => {
    const blocks = findFencedBlocks("```Mermaid\nA\n```\n\n```\nB\n```\n");

    expect(blocks.map((b) => [b.language, b.source])).toEqual([
      ["mermaid", "A"],
      ["", "B"],
    ]);
  });

  it("reports the prefixes that rewriting a fence in place must keep", () => {
    const blocks = findFencedBlocks("> - ```mermaid\n>   A\n>   ```\n\n  ```ts\n  B\n  ```\n");

    expect(blocks.map((b) => [b.openingPrefix, b.linePrefix, b.source])).toEqual([
      ["> - ", ">   ", "A"],
      ["  ", "  ", "B"],
    ]);
  });
});
