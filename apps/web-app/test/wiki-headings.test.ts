import { describe, expect, it } from "vitest";
import { RESERVED_IDS, wikiHeadings } from "@/lib/wiki/headings";

describe("wikiHeadings", () => {
  it("lists a page's h2 and h3 sections in order, with GitHub's ids", () => {
    const markdown = [
      "# Request routing",
      "",
      "## How a request is matched",
      "",
      "### The route table",
      "",
      "#### Edge cases",
      "",
      "## Errors & retries",
    ].join("\n");
    expect(wikiHeadings(markdown)).toEqual([
      { depth: 2, id: "how-a-request-is-matched", text: "How a request is matched" },
      { depth: 3, id: "the-route-table", text: "The route table" },
      { depth: 2, id: "errors--retries", text: "Errors & retries" },
    ]);
  });

  it("never gives a heading an id the page frame already uses", () => {
    expect(RESERVED_IDS).toEqual(["main", "footnote-label"]);
    expect(wikiHeadings("## Main\n\n## Footnote label\n").map((heading) => heading.id)).toEqual([
      "main-1",
      "footnote-label-1",
    ]);
  });

  it("never gives a heading an id that shadows a global or repeats a footnote's", () => {
    const markdown = [
      "## __next_f",
      "",
      "## Section __next_f",
      "",
      "## User content fn 1",
      "",
      "Cited[^1].",
      "",
      "[^1]: The note.",
    ].join("\n");
    expect(wikiHeadings(markdown).map((heading) => heading.id)).toEqual([
      "section-__next_f",
      "section-__next_f-1",
      "section-user-content-fn-1",
    ]);
  });

  it("numbers a repeated heading, whatever its level", () => {
    expect(wikiHeadings("## Setup\n\n### Setup\n\n## Setup\n").map((h) => h.id)).toEqual([
      "setup",
      "setup-1",
      "setup-2",
    ]);
  });

  it("reads a heading's text through its formatting and inline code", () => {
    expect(wikiHeadings("## Call `route()` **first**\n\n## [The router](./router)\n")).toEqual([
      { depth: 2, id: "call-route-first", text: "Call route() first" },
      { depth: 2, id: "the-router", text: "The router" },
    ]);
  });

  it("lists a heading's raw HTML as the page shows it, and slugs its text as GitHub does", () => {
    expect(wikiHeadings("## Returns Promise<void>\n\n## Use <b>bold</b> text\n")).toEqual([
      { depth: 2, id: "returns-promise", text: "Returns Promise<void>" },
      { depth: 2, id: "use-bold-text", text: "Use <b>bold</b> text" },
    ]);
  });

  it("gives no id to a heading with nothing to slug, however many there are", () => {
    expect(wikiHeadings("## 🚀\n\n## ...\n\n### !!!\n\n## Last\n")).toEqual([
      { depth: 2, id: "last", text: "Last" },
    ]);
  });

  it("counts a heading inside a quote or a list, and skips one with no text", () => {
    expect(wikiHeadings("> ## Quoted\n\n- ### Listed\n\n## \n\n## Last\n")).toEqual([
      { depth: 2, id: "quoted", text: "Quoted" },
      { depth: 3, id: "listed", text: "Listed" },
      { depth: 2, id: "last", text: "Last" },
    ]);
  });

  it("leaves out the footnotes' own label, which is not a section of the page", () => {
    expect(wikiHeadings("## Notes\n\nCited[^1].\n\n[^1]: The note.\n")).toEqual([
      { depth: 2, id: "notes", text: "Notes" },
    ]);
  });
});
