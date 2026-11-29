import { describe, expect, it } from "vitest";
import { sanitizeInternalLinks } from "../src/generation/links.js";

const SLUGS: ReadonlySet<string> = new Set(["overview", "architecture", "core", "storage"]);
const sanitize = (markdown: string) => sanitizeInternalLinks(markdown, SLUGS);

describe("sanitizeInternalLinks", () => {
  it.each([
    ["core"],
    ["./core"],
    ["/core"],
    ["core.md"],
    ["./core.md"],
    ["/core.md"],
    ["core/"],
    ["Core"],
    ["<./core>"],
    ['./core "The core page"'],
  ])("writes a link to a known page given as (%s) as (./core)", (destination) => {
    expect(sanitize(`See [the core](${destination}).`)).toBe("See [the core](./core).");
  });

  it("keeps a fragment on a link to a known page", () => {
    expect(sanitize("[Setup](core.md#setup)")).toBe("[Setup](./core#setup)");
  });

  it.each([["gone"], ["./gone"], ["/gone"], ["gone.md"], ["./gone/"], [""], ["/"]])(
    "turns a page link to an unknown slug (%s) into its text",
    (destination) => {
      expect(sanitize(`Values live in [**Storage** v2](${destination}).`)).toBe(
        "Values live in **Storage** v2.",
      );
    },
  );

  it.each([
    ["an https link", "[Docs](https://example.com/docs)"],
    ["a protocol-relative link", "[CDN](//cdn.example.com/x.js)"],
    ["a mailto link", "[Mail](mailto:team@example.com)"],
    ["an anchor", "[Below](#usage)"],
    ["an image", "![Logo](logo)"],
    ["an image whose text holds a link", "![Logo [x](gone)](logo.png)"],
    ["a file", "[Config](config.ts)"],
    ["a path into the repository", "[Guide](./docs/guide)"],
    ["a markdown file that is not a page", "[Readme](README.md)"],
    ["a parent path", "[Up](../other)"],
  ])("leaves %s untouched", (_name, markdown) => {
    expect(sanitize(`Text ${markdown} text.`)).toBe(`Text ${markdown} text.`);
  });

  it("never touches fenced code, Mermaid included", () => {
    const markdown = [
      "Read [Core](core).",
      "",
      "```ts",
      "const first = handlers[0](request);",
      "```",
      "",
      "~~~mermaid",
      "flowchart TD",
      "  A[gone](gone) --> B",
      "~~~",
      "",
      "And [Gone](gone).",
      "",
    ].join("\n");

    expect(sanitize(markdown)).toBe(
      markdown.replace("[Core](core)", "[Core](./core)").replace("[Gone](gone)", "Gone"),
    );
  });

  it("never touches inline code or escaped brackets", () => {
    const markdown = "Call `handlers[0](request)` or ``a[b](c)`` but not \\[x](gone).";

    expect(sanitize(markdown)).toBe(markdown);
  });

  it("ends a code span with its paragraph, so a stray backtick hides no later link", () => {
    expect(sanitize("Press the ` key.\n\nSee [Gone](./gone) and `x`.")).toBe(
      "Press the ` key.\n\nSee Gone and `x`.",
    );
    // Within one paragraph a code span may cross a line break, as in CommonMark.
    expect(sanitize("Call `handlers[0](./gone)\nnow` here.")).toBe(
      "Call `handlers[0](./gone)\nnow` here.",
    );
  });

  it("reads nested brackets in the text and balanced parentheses in the destination", () => {
    expect(sanitize("[the [core] module](core) and [f(x)](gone(1)).")).toBe(
      "[the [core] module](./core) and f(x).",
    );
  });

  it("cleans a link inside another link's text in the same pass", () => {
    expect(sanitize("[a [b](core) c](gone) and [see [x](gone)](https://e.dev)")).toBe(
      "a [b](./core) c and [see x](https://e.dev)",
    );
    expect(sanitize("[a](core)[b](gone)[c](core)")).toBe("[a](./core)b[c](./core)");
  });

  it("leaves a bracket that is not a link alone", () => {
    // Link text and titles cannot cross a blank line, and `]` must be followed directly by `(`.
    const markdown =
      '- [ ] todo\n- [x] done\n[unclosed (core)\n\n[left\n\nright](core)\n[a]\n(core)\n[t](gone "a\n\nb")';

    expect(sanitize(markdown)).toBe(markdown);
  });

  it("settles a link that flattening exposes", () => {
    // Flattening [[a]](./gone) leaves "[a]" right before "(storage)": a new link, normalised too.
    expect(sanitize("[[a]](./gone)(storage)")).toBe("[a](./storage)");
    expect(sanitize("See [a][](gone)(core).")).toBe("See [a](./core).");
  });

  it("disables every link of a page that still changes after four passes", () => {
    // Each pass flattens one level of the nested link and exposes the next one.
    const markdown = `[a]${"[".repeat(8)}${"]".repeat(8)}${"(gone)".repeat(8)} [b](core) ![c](c.png)`;

    expect(sanitize(markdown)).toBe(
      "\\[a]\\[\\[\\[\\[]]]](gone)(gone)(gone)(gone) \\[b](./core) !\\[c](c.png)",
    );
  });

  // Publish validation checks a page's links by sanitising it again.
  it.each([
    [
      "links of every kind",
      "[A](core) [B](gone) [C](https://x.dev) [D](/storage.md#top) `[E](gone)` [F [G](core)](gone)",
    ],
    ["a link that flattening exposes", "[[a]](./gone)(storage)"],
    ["a destination that flattening completes", "[a](b [](gone))"],
    ["backtick runs that flattening joins", "[o `[](gone)`` x] ```](core)"],
    ["a blank line that flattening opens", "[p\n[\n](gone)\nq](core)"],
    ["a bracket in a title", '[x [t](gone "]")](core) [y [u](core "]")](core)'],
    ["a fence that flattening opens", "[```](gone)\n[x](gone)"],
    ["a chain of exposed links", "[b][[[]]](g)(g)(g)(h)"],
    ["links in images", "![a [b](gone)](logo.png) [![c](c.png)](gone)"],
    ["a stray backtick", "Press the ` key.\n\nSee [Plugins](./plugins) and `x`."],
    ["a code span across a line break", "Call `handlers[0](./gone)\nnow` here."],
    ["an escaped bracket", "Not \\[a link](./gone), but [this](./gone) is."],
    ["a title across a blank line", '[t](./gone "a\n\nb") then [u](./gone).'],
    ["a fence inside a list item", "- Example:\n\n      ~~~md\n      [x](./gone)\n      ~~~"],
  ])("is idempotent: %s", (_case, markdown) => {
    const once = sanitize(markdown);

    expect(sanitize(once)).toBe(once);
  });

  // Each of these is quadratic for a scan that restarts at every bracket or reads on to the end of
  // the line at every "](", or for passes repeated until nothing changes; the nested links also
  // overflow the stack of a scan that recurses into link text.
  it.each([
    ["64,000 [", "[".repeat(64_000)],
    ["32,000 ![", "![".repeat(32_000)],
    ["32,000 [ then 32,000 ]", "[".repeat(32_000) + "]".repeat(32_000)],
    ["32,000 [`", "[`".repeat(32_000)],
    ["16,000 [](a", "[](a".repeat(16_000)],
    ["10,000 [](a (", "[](a (".repeat(10_000)],
    ["12,800 [](<a", "[](<a".repeat(12_800)],
    ["12,800 nested links", "[".repeat(12_800) + "](x)".repeat(12_800)],
    [
      "10,000 exposed links",
      `[b]${"[".repeat(10_000)}${"]".repeat(10_000)}${"(g)".repeat(10_000)}`,
    ],
  ])("sanitises %s in well under a second", (_case, markdown) => {
    const started = performance.now();
    sanitize(markdown);

    expect(performance.now() - started).toBeLessThan(250);
  });
});
