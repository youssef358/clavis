import { describe, expect, it } from "vitest";
import { examplePassage } from "@/lib/wiki/excerpt";

const SENTENCE = "Routes match in the order they are declared, and the first match wins.";

describe("examplePassage", () => {
  it("takes the first paragraph after the title, as written, inline markdown kept", () => {
    const markdown = [
      "# Type guards",
      "",
      "Every check narrows its type when it returns true, so `is.string(x)` lets",
      "TypeScript treat `x` as a [string](./strings).",
      "",
      "A second paragraph that is long enough to stand on its own as well.",
    ].join("\n");
    expect(examplePassage(markdown)).toBe(
      "Every check narrows its type when it returns true, so `is.string(x)` lets\nTypeScript treat `x` as a [string](./strings).",
    );
  });

  it("skips what is not a paragraph of its own: lists, quotes, code, diagrams", () => {
    const markdown = [
      "# Routing",
      "",
      "- a list item that is long enough to be a paragraph if it were one",
      "",
      "> a quote that is long enough to be a paragraph if it were one too",
      "",
      "```mermaid",
      "graph TD; A-->B",
      "```",
      "",
      SENTENCE,
    ].join("\n");
    expect(examplePassage(markdown)).toBe(SENTENCE);
  });

  it("is null for a page with no paragraph", () => {
    expect(examplePassage("# Title\n\n- only\n- a list\n")).toBeNull();
    expect(examplePassage("")).toBeNull();
  });

  it("measures the text a reader sees, not the markdown: 40 characters at least", () => {
    const forty = "x".repeat(40);
    expect(examplePassage(`# T\n\n${"x".repeat(39)}\n\n${forty}`)).toBe(forty);
    const link = `[${"y".repeat(20)}](https://example.com/${"p".repeat(100)}) ${"z".repeat(10)}`;
    expect(examplePassage(`# T\n\n${link}\n\n${SENTENCE}`)).toBe(SENTENCE);
  });

  it("takes at most 600 characters of text", () => {
    const longest = "x".repeat(600);
    expect(examplePassage(`# T\n\n${"x".repeat(601)}\n\n${longest}`)).toBe(longest);
    expect(examplePassage(`# T\n\n${"x".repeat(601)}`)).toBeNull();
  });

  it.each([
    ["a footnote call", `${SENTENCE}[^1]\n\n[^1]: The note.`],
    [
      "a reference-style link",
      `${SENTENCE} See [the guide][guide].\n\n[guide]: https://example.com`,
    ],
    ["a reference-style image", `${SENTENCE} ![diagram][d]\n\n[d]: https://example.com/d.png`],
    ["an image", `${SENTENCE} ![diagram](./d.png)`],
    ["a link to a heading of its own page", `${SENTENCE} See [below](#details).`],
  ])("skips a paragraph with %s, and takes the next", (_name, skipped) => {
    const next = "A plain paragraph that says what the next page does, in full.";
    expect(
      examplePassage(
        `# T\n\n${skipped.split("\n\n")[0]}\n\n${next}\n\n${skipped.split("\n\n").slice(1).join("\n\n")}`,
      ),
    ).toBe(next);
  });

  it("keeps a paragraph that links to another page or to the web", () => {
    const text = `${SENTENCE} See [strings](./strings) and [GitHub](https://github.com).`;
    expect(examplePassage(`# T\n\n${text}`)).toBe(text);
  });

  it("is null when no paragraph qualifies", () => {
    expect(examplePassage(`# T\n\n${SENTENCE} ![diagram](./d.png)\n\nShort.`)).toBeNull();
  });
});
