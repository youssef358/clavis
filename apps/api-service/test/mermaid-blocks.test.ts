import { describe, expect, it } from "vitest";
import { fenceMermaid, findMermaidBlocks } from "../src/generation/mermaid/blocks.js";

describe("findMermaidBlocks", () => {
  it("returns each diagram's source and the offsets of its whole fence", () => {
    const markdown = [
      "# Title",
      "",
      "```mermaid",
      "flowchart TD",
      "  A[Start] --> B",
      "```",
      "",
      "Between.",
      "",
      "```mermaid",
      "sequenceDiagram",
      "  A->>B: hi",
      "```",
      "",
    ].join("\n");

    const blocks = findMermaidBlocks(markdown);

    expect(blocks.map((b) => b.source)).toEqual([
      "flowchart TD\n  A[Start] --> B",
      "sequenceDiagram\n  A->>B: hi",
    ]);
    expect(blocks.map((b) => markdown.slice(b.start, b.end))).toEqual([
      "```mermaid\nflowchart TD\n  A[Start] --> B\n```",
      "```mermaid\nsequenceDiagram\n  A->>B: hi\n```",
    ]);
  });

  it("accepts tilde fences, trailing spaces and an upper-case language", () => {
    const markdown = "~~~Mermaid   \nerDiagram\n  A ||--o{ B : has\n~~~  \nafter\n";

    const [block] = findMermaidBlocks(markdown);

    expect(block?.source).toBe("erDiagram\n  A ||--o{ B : has");
    expect(markdown.slice(block?.start, block?.end)).toBe(
      "~~~Mermaid   \nerDiagram\n  A ||--o{ B : has\n~~~  ",
    );
  });

  it("handles CRLF line endings and hands the validator LF-only source", () => {
    const markdown = "Intro\r\n\r\n```mermaid\r\nflowchart TD\r\n  A --> B\r\n```\r\n\r\nOutro\r\n";

    const [block] = findMermaidBlocks(markdown);

    expect(block?.source).toBe("flowchart TD\n  A --> B");
    expect(markdown.slice(block?.start, block?.end)).toBe(
      "```mermaid\r\nflowchart TD\r\n  A --> B\r\n```",
    );
  });

  it("ignores other languages and a mermaid fence shown inside a longer fence", () => {
    const markdown = [
      "```ts",
      "const x = 1;",
      "```",
      "",
      "````markdown",
      "```mermaid",
      "flowchart TD",
      "```",
      "````",
      "",
    ].join("\n");

    expect(findMermaidBlocks(markdown)).toEqual([]);
  });

  it("closes a fence only with the same character, at least as long", () => {
    const markdown = "````mermaid\nflowchart TD\n~~~~\n```\n  A --> B\n````\n";

    expect(findMermaidBlocks(markdown).map((b) => b.source)).toEqual([
      "flowchart TD\n~~~~\n```\n  A --> B",
    ]);
  });

  it("runs an unclosed fence to the end of the document, as CommonMark does", () => {
    const markdown = "Text\n\n```mermaid\nflowchart TD\n  A --> B\n";

    const [block] = findMermaidBlocks(markdown);

    expect(block?.source).toBe("flowchart TD\n  A --> B");
    expect(markdown.slice(block?.start, block?.end)).toBe("```mermaid\nflowchart TD\n  A --> B");
  });

  it("finds an indented fence inside a list item and removes its indentation", () => {
    const markdown = "- Step one\n\n  ```mermaid\n  flowchart TD\n    A --> B\n  ```\n";

    const [block] = findMermaidBlocks(markdown);

    expect(block?.source).toBe("flowchart TD\n  A --> B");
    expect(markdown.slice(block?.start, block?.end)).toBe(
      "  ```mermaid\n  flowchart TD\n    A --> B\n  ```",
    );
  });

  it("finds a fence inside a blockquote and strips the markers from its source", () => {
    const markdown = "> Note\n>\n> ```mermaid\n> flowchart TD\n>   A[oops --> B\n> ```\n\nAfter.\n";

    const [block] = findMermaidBlocks(markdown);

    expect(block?.source).toBe("flowchart TD\n  A[oops --> B");
    expect(markdown.slice(block?.start, block?.end)).toBe(
      "> ```mermaid\n> flowchart TD\n>   A[oops --> B\n> ```",
    );
  });

  it("ends a blockquote's fence where the blockquote ends, and reads that line on its own", () => {
    const endedByText = "> ```mermaid\n> flowchart TD\n```mermaid\nsequenceDiagram\n```\n";
    const endedByBlankLine = "> ```mermaid\n> flowchart TD\n\nText.\n";

    expect(findMermaidBlocks(endedByText).map((b) => b.source)).toEqual([
      "flowchart TD",
      "sequenceDiagram",
    ]);
    const [block] = findMermaidBlocks(endedByBlankLine);
    expect(endedByBlankLine.slice(block?.start, block?.end)).toBe("> ```mermaid\n> flowchart TD");
  });

  // Each of these renders as a mermaid code block holding "flowchart TD\n  A --> B" in marked
  // 16.4.2, the Markdown library mermaid itself depends on.
  it.each([
    [
      "a list item, on the marker's line",
      "- ```mermaid\n  flowchart TD\n    A --> B\n  ```\n- Next\n",
    ],
    [
      "an ordered list item, on the marker's line",
      "1. ```mermaid\n   flowchart TD\n     A --> B\n   ```\n",
    ],
    [
      "a list item in a blockquote",
      "> 1. ```mermaid\n>    flowchart TD\n>      A --> B\n>    ```\n",
    ],
    ["a blockquote in a list item", "- > ```mermaid\n  > flowchart TD\n  >   A --> B\n  > ```\n"],
    ["a nested blockquote", "> > ```mermaid\n> > flowchart TD\n> >   A --> B\n> > ```\n"],
    [
      "a blockquote, indented further",
      ">   ```mermaid\n>   flowchart TD\n>     A --> B\n>   ```\n",
    ],
  ])("finds the fence in %s", (_name, markdown) => {
    expect(findMermaidBlocks(markdown).map((b) => b.source)).toEqual(["flowchart TD\n  A --> B"]);
  });

  it("over-validates a fence indented four spaces, which CommonMark shows as code", () => {
    // An indented code block that displays the ```mermaid text: validating it anyway can only
    // remove a code example, never let an invalid diagram through.
    const markdown = "Para.\n\n    ```mermaid\n    flowchart TD\n    ```\n";

    expect(findMermaidBlocks(markdown).map((b) => b.source)).toEqual(["flowchart TD"]);
  });

  it("keeps a less-indented line inside a list item's fence, as marked does", () => {
    const markdown = "- ```mermaid\n  flowchart TD\nA --> B\n  ```\n";

    expect(findMermaidBlocks(markdown).map((b) => b.source)).toEqual(["flowchart TD\nA --> B"]);
  });
});

describe("fenceMermaid", () => {
  it("wraps a diagram in a mermaid fence", () => {
    expect(fenceMermaid("flowchart TD\n  A --> B")).toBe(
      "```mermaid\nflowchart TD\n  A --> B\n```",
    );
  });

  it("uses a fence longer than any backtick run inside the diagram", () => {
    expect(fenceMermaid("flowchart TD\n  A[```] --> B")).toBe(
      "````mermaid\nflowchart TD\n  A[```] --> B\n````",
    );
  });

  it("indents every line when the fence sits inside a list item", () => {
    expect(fenceMermaid("flowchart TD\n  A --> B", "  ")).toBe(
      "  ```mermaid\n  flowchart TD\n    A --> B\n  ```",
    );
  });

  it("prefixes the opening line with its own markers and the others with the containers'", () => {
    expect(fenceMermaid("flowchart TD\n  A --> B", ">   ", "> - ")).toBe(
      "> - ```mermaid\n>   flowchart TD\n>     A --> B\n>   ```",
    );
  });
});
