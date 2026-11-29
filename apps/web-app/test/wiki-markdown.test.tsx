import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { WikiMarkdown } from "@/components/wiki/markdown";
import { wikiHeadings } from "@/lib/wiki/headings";
import type { WikiBase } from "@/lib/wiki/paths";

// The real component lazy-loads mermaid, which jsdom cannot lay out: the renderer's job here is
// only to hand it the fence's source.
vi.mock("@/components/wiki/mermaid-diagram", () => ({
  MermaidDiagram: ({ source }: { source: string }) => (
    <div data-testid="mermaid-diagram">{source}</div>
  ),
}));

const BASE: WikiBase = { kind: "public", owner: "acme", repo: "widgets" };
const SLUGS: ReadonlySet<string> = new Set(["overview", "architecture", "request-routing"]);
const EXTERNAL_REL = "nofollow ugc noopener noreferrer";

function show(markdown: string, base: WikiBase = BASE): HTMLElement {
  return render(<WikiMarkdown markdown={markdown} base={base} slugs={SLUGS} />).container;
}

function anchors(
  container: HTMLElement,
): Array<{ text: string; href: string | null; rel: string | null }> {
  return [...container.querySelectorAll("a")].map((a) => ({
    text: a.textContent,
    href: a.getAttribute("href"),
    rel: a.getAttribute("rel"),
  }));
}

describe("WikiMarkdown", () => {
  it("renders a page's markdown", () => {
    const container = show(
      "# Request routing\n\nThe **router** picks a _handler_.\n\n## Steps\n\n1. Parse\n2. Match\n\n- one\n- two\n",
    );
    expect(container.querySelector("h1")?.textContent).toBe("Request routing");
    expect(container.querySelector("h2")?.textContent).toBe("Steps");
    expect(container.querySelector("strong")?.textContent).toBe("router");
    expect(container.querySelector("em")?.textContent).toBe("handler");
    expect([...container.querySelectorAll("ol > li")].map((li) => li.textContent)).toEqual([
      "Parse",
      "Match",
    ]);
    expect(container.querySelectorAll("ul > li")).toHaveLength(2);
  });

  it("links wiki pages through the page route, and the web with rel nofollow ugc", () => {
    const container = show(
      "See [the architecture](./architecture), [retries](./request-routing#retries), " +
        "[below](#setup) and [the docs](https://example.com/docs).",
    );
    expect(anchors(container)).toEqual([
      { text: "the architecture", href: "/wiki/acme/widgets/architecture", rel: null },
      { text: "retries", href: "/wiki/acme/widgets/request-routing#retries", rel: null },
      { text: "below", href: "#setup", rel: null },
      { text: "the docs", href: "https://example.com/docs", rel: EXTERNAL_REL },
    ]);
  });

  it("links an org wiki's pages under the repository's wiki in the Workspace", () => {
    const container = show("[Overview](./overview)", {
      kind: "org",
      orgId: "o1",
      repoId: "r1",
      fullName: "acme/widgets",
    });
    expect(anchors(container)).toEqual([
      { text: "Overview", href: "/repos/acme/widgets/wiki/overview", rel: null },
    ]);
  });

  it("renders every other link as its text, with no anchor", () => {
    const container = show(
      [
        "[run](javascript:alert(1))",
        "[data](data:text/html;base64,PHNjcmlwdD4=)",
        "[mail](mailto:security@example.com)",
        "[file](./src/file.ts)",
        "[gone](./removed-page)",
        "[relative](//evil.example/x)",
        "[admin](/admin)",
        "<javascript:alert(2)>",
      ].join("\n\n"),
    );
    expect(container.querySelectorAll("a")).toHaveLength(0);
    for (const text of ["run", "data", "mail", "file", "gone", "relative", "admin"]) {
      expect(container.textContent).toContain(text);
    }
  });

  it("puts no href in the page that the link rules did not produce", () => {
    const container = show(
      "[a](./overview) [b](JAVASCRIPT:alert(1)) [c](https://ok.example) [d](vbscript:x) " +
        "[e](#x) [f](./nope) <https://auto.example> www.literal.example [g](  ./architecture  )",
    );
    const hrefs = anchors(container).map((a) => a.href);
    expect(hrefs.length).toBeGreaterThan(0);
    for (const href of hrefs) {
      expect(href).toMatch(/^(\/wiki\/acme\/widgets\/[a-z0-9-]+(#.*)?|#.*|https?:\/\/.+)$/);
    }
  });

  it("shows an image's alt text and never loads the image", () => {
    const container = show(
      "![Request flow](https://tracker.example/pixel.png)\n\n" +
        "![](./diagram.svg)\n\n" +
        "[![build status](https://img.example/badge.svg)](https://ci.example/build)",
    );
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(container.textContent).toContain("[image: Request flow]");
    expect(container.textContent).toContain("[image]");
    expect(anchors(container)).toEqual([
      { text: "[image: build status]", href: "https://ci.example/build", rel: EXTERNAL_REL },
    ]);
    expect(container.innerHTML).not.toContain("tracker.example");
  });

  it("renders raw HTML as inert text, never as elements", () => {
    const html = [
      "<script>alert(1)</script>",
      '<img src="x" onerror="alert(2)">',
      '<iframe src="https://evil.example"></iframe>',
      '<a href="javascript:alert(3)">click</a>',
      '<div onclick="alert(4)"><style>body{display:none}</style></div>',
    ];
    const container = show(
      `${html.join("\n\n")}\n\nInline <b onmouseover="alert(5)">bold</b> too.`,
    );
    // Every element inside the renderer's wrapper: two paragraphs, nothing from the HTML.
    const elements = [...container.querySelectorAll(".wiki-prose *")];
    expect(elements.map((element) => element.tagName)).toEqual(["P", "P"]);
    expect(elements.flatMap((element) => element.getAttributeNames())).toEqual([]);
    // Shown as written, so a reader sees what the page says.
    expect(container.textContent).toContain("<script>alert(1)</script>");
    expect(container.textContent).toContain('<b onmouseover="alert(5)">');
  });

  it("keeps angle-bracket text such as generics, which skipping HTML would delete", () => {
    const container = show("It returns Promise<void> and takes Map<string, Handler>.");
    expect(container.textContent).toBe("It returns Promise<void> and takes Map<string, Handler>.");
  });

  it("renders GitHub-flavoured markdown: tables, strikethrough, task lists, autolinks, footnotes", () => {
    const container = show(
      [
        "| Route | Method |",
        "| :---- | -----: |",
        "| /api  | GET    |",
        "",
        "~~old~~ and https://example.com/x and www.example.org",
        "",
        "- [x] done",
        "- [ ] to do",
        "",
        "Cited[^1].",
        "",
        "[^1]: The note.",
      ].join("\n"),
    );
    expect([...container.querySelectorAll("th")].map((th) => th.textContent)).toEqual([
      "Route",
      "Method",
    ]);
    expect(container.querySelector("td")?.textContent).toBe("/api");
    expect(container.querySelector("del")?.textContent).toBe("old");
    const boxes = [...container.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
    expect(boxes.map((box) => [box.checked, box.disabled])).toEqual([
      [true, true],
      [false, true],
    ]);
    const links = anchors(container);
    expect(links).toContainEqual({
      text: "https://example.com/x",
      href: "https://example.com/x",
      rel: EXTERNAL_REL,
    });
    expect(links).toContainEqual({
      text: "www.example.org",
      href: "http://www.example.org/",
      rel: EXTERNAL_REL,
    });
    const footnote = links.find((link) => link.text === "1");
    expect(footnote?.href).toMatch(/^#user-content-fn-1$/);
    expect(container.querySelector("#user-content-fn-1")?.textContent).toContain("The note.");
  });

  it("hands each mermaid fence to the diagram component and renders other code as code", () => {
    const container = show(
      [
        "```mermaid",
        "flowchart TD",
        "  A[Request] --> B[Router]",
        "```",
        "",
        "~~~Mermaid",
        "sequenceDiagram",
        "  A->>B: hi",
        "~~~",
        "",
        "> ```mermaid",
        "> classDiagram",
        "> ```",
        "",
        "```ts",
        "const x = 1;",
        "```",
        "",
        "```",
        "plain",
        "```",
        "",
        "Call `route()` first.",
      ].join("\n"),
    );
    const diagrams = [...container.querySelectorAll("[data-testid=mermaid-diagram]")];
    expect(diagrams.map((diagram) => diagram.textContent)).toEqual([
      "flowchart TD\n  A[Request] --> B[Router]",
      "sequenceDiagram\n  A->>B: hi",
      "classDiagram",
    ]);
    // A diagram is not wrapped in the code block it came from.
    expect(container.querySelectorAll("pre [data-testid=mermaid-diagram]")).toHaveLength(0);
    const blocks = [...container.querySelectorAll("pre > code")];
    expect(blocks.map((code) => [code.className, code.textContent])).toEqual([
      ["hljs language-ts", "const x = 1;\n"],
      ["", "plain\n"],
    ]);
    const inline = [...container.querySelectorAll("code")].filter((code) => !code.closest("pre"));
    expect(inline.map((code) => code.textContent)).toEqual(["route()"]);
  });

  it("lets the keyboard reach a code block, which scrolls sideways when a line is long", () => {
    const container = show("```ts\nconst x = 1;\n```\n");
    expect(container.querySelector("pre")?.getAttribute("tabindex")).toBe("0");
  });

  it("lets the keyboard reach a table, which scrolls sideways when it is wide", () => {
    const container = show("| A | B |\n| - | - |\n| 1 | 2 |\n");
    expect(container.querySelector("table")?.getAttribute("tabindex")).toBe("0");
  });

  it("makes tab stops of scrollable blocks only, not of inline code or a diagram", () => {
    const container = show("Call `x` first.\n\n```mermaid\nflowchart TD\n  A --> B\n```\n");
    const inline = container.querySelector("code");
    expect(inline?.textContent).toBe("x");
    expect(inline?.hasAttribute("tabindex")).toBe(false);
    expect(container.querySelector("pre")).toBeNull();
    expect(container.querySelectorAll("[tabindex]")).toHaveLength(0);
  });

  it("gives a page's headings ids, and its sections a link to themselves", () => {
    const container = show(
      "# Request routing\n\n## Main\n\n## Steps\n\n### Steps\n\n#### Edge cases\n",
    );
    expect(
      [...container.querySelectorAll("h1, h2, h3, h4")].map((heading) => [
        heading.tagName,
        heading.id,
      ]),
    ).toEqual([
      ["H1", "request-routing"],
      ["H2", "main-1"],
      ["H2", "steps"],
      ["H3", "steps-1"],
      ["H4", "edge-cases"],
    ]);
    // An h2 or h3 has a "#" link beside it, named for its section; the heading keeps its text.
    expect(anchors(container)).toEqual([
      { text: "#", href: "#main-1", rel: null },
      { text: "#", href: "#steps", rel: null },
      { text: "#", href: "#steps-1", rel: null },
    ]);
    expect([...container.querySelectorAll("a")].map((a) => a.getAttribute("aria-label"))).toEqual([
      "Link to this section: Main",
      "Link to this section: Steps",
      "Link to this section: Steps",
    ]);
    expect(container.querySelector("h2")?.textContent).toBe("Main");
    expect(container.querySelector("h2 a")).toBeNull();
  });

  it('renders the ids wikiHeadings lists, so "On this page" lands on its sections', () => {
    const markdown = [
      "# Title",
      "",
      "## Call `route()` **first**",
      "",
      "> ## Quoted",
      "",
      "## Setup",
      "",
      "### Setup",
      "",
      "## Héllo wörld & co!",
      "",
      "## Returns Promise<void>",
      "",
      "## __next_f",
      "",
      "Cited[^1].",
      "",
      "[^1]: The note.",
    ].join("\n");
    const container = show(markdown);
    const rendered = [...container.querySelectorAll("h2[data-anchor], h3[data-anchor]")].map(
      (heading) => ({ id: heading.id, text: heading.textContent }),
    );
    expect(rendered).toEqual(wikiHeadings(markdown).map(({ id, text }) => ({ id, text })));
    expect(rendered).toHaveLength(7);
    expect(rendered.slice(-2)).toEqual([
      { id: "returns-promise", text: "Returns Promise<void>" },
      { id: "section-__next_f", text: "__next_f" },
    ]);
    // Each "#" link is named with the text the list shows.
    expect(
      [...container.querySelectorAll(".wiki-heading-anchor")].map((a) =>
        a.getAttribute("aria-label"),
      ),
    ).toEqual(rendered.map(({ text }) => `Link to this section: ${text}`));
  });

  it("never renders a heading id that shadows a global or repeats a footnote's", () => {
    const container = show(
      "## __next_f\n\n## User content fn 1\n\nCited[^1].\n\n[^1]: The note.\n",
    );
    expect(container.querySelector("#__next_f")).toBeNull();
    expect(container.querySelector("#user-content-fn-1")?.tagName).toBe("LI");
    const ids = [...container.querySelectorAll("[id]")].map((element) => element.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("links no heading that has nothing to slug, however many there are", () => {
    const container = show("## 🚀\n\n## ...\n\n## Last\n");
    expect([...container.querySelectorAll("h2")].map((heading) => heading.id)).toEqual([
      "",
      "",
      "last",
    ]);
    expect(anchors(container)).toEqual([{ text: "#", href: "#last", rel: null }]);
  });

  it("leaves the footnotes' own label alone", () => {
    const container = show("Cited[^1].\n\n[^1]: The note.\n");
    const label = container.querySelector("#footnote-label");
    expect(label?.tagName).toBe("H2");
    expect(label?.hasAttribute("data-anchor")).toBe(false);
    expect(container.querySelector(".wiki-heading-anchor")).toBeNull();
  });

  it("highlights a fence that names its language, in lowlight's classes", () => {
    const container = show("```ts\nconst limit = 3; // retries\nfunction route() {}\n```\n");
    const code = container.querySelector("pre > code");
    expect(code?.className).toBe("hljs language-ts");
    expect(code?.textContent).toBe("const limit = 3; // retries\nfunction route() {}\n");
    const spans = [...(code?.querySelectorAll("span") ?? [])].map((span) => [
      span.className,
      span.textContent,
    ]);
    expect(spans).toContainEqual(["hljs-keyword", "const"]);
    expect(spans).toContainEqual(["hljs-number", "3"]);
    expect(spans).toContainEqual(["hljs-comment", "// retries"]);
    expect(spans).toContainEqual(["hljs-title function_", "route"]);
  });

  it("marks a substitution inside a string apart from the string around it", () => {
    const container = show("```js\nconst path = `${root}/docs`;\n```\n");
    const subst = container.querySelector("pre .hljs-subst");
    expect(subst?.textContent).toBe("${root}");
    // globals.css sets .hljs-subst back to the text colour, which the string would otherwise lend.
    expect(subst?.parentElement?.className).toBe("hljs-string");
  });

  it("guesses no language, and leaves one it does not know as plain text", () => {
    const container = show("```\nconst x = 1;\n```\n\n```klingon\nqapla'\n```\n");
    const [plain, unknown] = [...container.querySelectorAll("pre > code")];
    expect(plain?.className).toBe("");
    expect(plain?.textContent).toBe("const x = 1;\n");
    expect(unknown?.textContent).toBe("qapla'\n");
    expect(container.querySelectorAll("pre span")).toHaveLength(0);
  });

  it("sets a chat answer's headings one level down, with no ids or links", () => {
    const container = render(
      <WikiMarkdown
        markdown={"# Routing\n\n## Matching\n\n###### Deepest\n"}
        base={BASE}
        slugs={SLUGS}
        variant="chat"
      />,
    ).container;
    expect(container.querySelector(".wiki-prose.wiki-prose-chat")).not.toBeNull();
    expect(container.querySelectorAll("h1")).toHaveLength(0);
    expect(
      [...container.querySelectorAll("h2, h3, h6")].map((heading) => [
        heading.tagName,
        heading.textContent,
        heading.id,
      ]),
    ).toEqual([
      ["H2", "Routing", ""],
      ["H3", "Matching", ""],
      ["H6", "Deepest", ""],
    ]);
    expect(container.querySelectorAll("a, [data-anchor]")).toHaveLength(0);
  });

  it("highlights a chat answer's code as a page's", () => {
    const container = render(
      <WikiMarkdown
        markdown={"```ts\nconst x = 1;\n```\n"}
        base={BASE}
        slugs={SLUGS}
        variant="chat"
      />,
    ).container;
    expect(container.querySelector("pre > code")?.className).toBe("hljs language-ts");
    expect(container.querySelector("pre")?.getAttribute("tabindex")).toBe("0");
  });
});

describe("WikiMarkdown, with something to show under the title", () => {
  const BOX = <p data-testid="box">Written from 2 source files</p>;

  function under(markdown: string): HTMLElement {
    return render(<WikiMarkdown markdown={markdown} base={BASE} slugs={SLUGS} afterTitle={BOX} />)
      .container;
  }

  it("puts it right after the page's title, outside the prose's styles", () => {
    const container = under(
      "# Request routing\n\nThe router picks a handler.\n\n## Steps\n\nIn order.\n",
    );
    const box = container.querySelector("[data-testid=box]");
    expect(
      [...container.querySelectorAll("h1, [data-testid=box], p:not([data-testid]), h2")].map(
        (element) => element.textContent,
      ),
    ).toEqual([
      "Request routing",
      "Written from 2 source files",
      "The router picks a handler.",
      "Steps",
      "In order.",
    ]);
    expect(box?.closest(".wiki-prose")).toBeNull();
    // The title and the text keep the prose's styles, each in a block of its own.
    expect(container.querySelector("h1")?.parentElement?.className).toBe("wiki-prose");
    expect(container.querySelector("h2")?.closest(".wiki-prose")).not.toBeNull();
    expect(container.querySelectorAll(".wiki-prose")).toHaveLength(2);
    // Only the text under the box is styled as what follows it.
    expect(
      container
        .querySelector("h2")
        ?.closest(".wiki-prose")
        ?.classList.contains("wiki-prose-after-title"),
    ).toBe(true);
    expect(
      container.querySelector("h1")?.parentElement?.classList.contains("wiki-prose-after-title"),
    ).toBe(false);
  });

  it("keeps a <slot> written in the page as text, and shows what goes under the title once", () => {
    const container = under("# Title\n\nA <slot></slot> here.\n");
    expect(container.querySelectorAll("[data-testid=box]")).toHaveLength(1);
    expect(container.querySelectorAll("slot")).toHaveLength(0);
    expect(container.textContent).toContain("<slot></slot>");
  });

  it("keeps footnotes with their references across the two blocks", () => {
    const container = under("# Title[^1]\n\nText.\n\n[^1]: The note.\n");
    const reference = container.querySelector("a[data-footnote-ref]");
    expect(reference?.closest("h1")).not.toBeNull();
    const href = reference?.getAttribute("href") ?? "";
    expect(href).toBe("#user-content-fn-1");
    expect(container.querySelector(href)).not.toBeNull();
    expect(
      container.querySelector("[data-footnotes]")?.closest(".wiki-prose-after-title"),
    ).not.toBeNull();
  });

  it("keeps every heading's id the one wikiHeadings lists", () => {
    const markdown = "# Setup\n\nHow to start.\n\n## Setup\n\nAgain.\n\n## Main\n\nThe entry.\n";
    const container = under(markdown);
    expect(container.querySelector("h1")?.id).toBe("setup");
    expect([...container.querySelectorAll("h2")].map((heading) => heading.id)).toEqual(
      wikiHeadings(markdown).map((heading) => heading.id),
    );
    expect(wikiHeadings(markdown).map((heading) => heading.id)).toEqual(["setup-1", "main-1"]);
  });

  it("puts it first on a page that does not open with a title", () => {
    const container = under("The router picks a handler.\n\n# Late title\n");
    expect(container.firstElementChild?.firstElementChild?.getAttribute("data-testid")).toBe("box");
    expect(container.querySelectorAll(".wiki-prose")).toHaveLength(1);
    expect(container.querySelector(".wiki-prose h1")?.textContent).toBe("Late title");
  });

  it("renders a page as one prose block when there is nothing to show", () => {
    const container = render(
      <WikiMarkdown markdown={"# Title\n\nText.\n"} base={BASE} slugs={SLUGS} afterTitle={null} />,
    ).container;
    expect(container.querySelectorAll(".wiki-prose")).toHaveLength(1);
    expect(container.firstElementChild?.className).toBe("wiki-prose");
  });
});
