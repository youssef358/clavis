import type { ChatAnswerMetadata } from "@clavis/shared";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AnswerSources } from "@/components/chat/answer-sources";
import type { WikiBase } from "@/lib/wiki/paths";
import { FULL_NAME, PINNED_SHA, REPO_ID, metadata } from "./helpers/chat";

const BASE: WikiBase = { kind: "org", orgId: "org_a", repoId: REPO_ID, fullName: FULL_NAME };
const SLUGS: ReadonlySet<string> = new Set(["overview", "request-routing"]);
const WIKI = `/repos/${FULL_NAME}/wiki`;
const BLOB = `https://github.com/${FULL_NAME}/blob/${PINNED_SHA}`;

function show(fields: Partial<ChatAnswerMetadata>) {
  return render(
    <AnswerSources
      metadata={metadata(fields)}
      base={BASE}
      slugs={SLUGS}
      fullName={FULL_NAME}
      commitSha={PINNED_SHA}
    />,
  ).container;
}

/** Each link as a screen reader names it, with where it goes. */
function links(element: HTMLElement = document.body) {
  return within(element)
    .getAllByRole("link")
    .map((link) => [
      link.getAttribute("aria-label") ?? link.textContent,
      link.getAttribute("href"),
    ]);
}

/** Each row of the grouped lists inside `element`, as text. */
function rows(element: HTMLElement) {
  return within(element)
    .getAllByRole("listitem")
    .map((row) => row.textContent);
}

describe("AnswerSources", () => {
  it("folds what the answer read under its count, closed until the member opens it", () => {
    show({
      citations: [
        { path: "src/router.ts", startLine: 12, endLine: 40 },
        { path: "src/router.ts", startLine: 12, endLine: 40 },
        { path: "../secrets.txt", startLine: 1, endLine: 2 },
        { path: "src/table.ts", startLine: 1, endLine: 9 },
      ],
      wikiPages: [
        { slug: "request-routing", title: "Request routing" },
        { slug: "gone-page", title: "Gone page" },
      ],
    });
    // Two code ranges make a link (one is repeated, one refused) and two pages were read.
    const toggle = screen.getByRole("button", { name: "Sources (4)" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("link")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    // The code read, grouped by file, then the wiki pages read.
    const code = screen.getByRole("heading", { name: "Code read" }).parentElement;
    expect(rows(code as HTMLElement)).toEqual(["src/router.ts12–40", "src/table.ts1–9"]);
    expect(links()).toEqual([
      ["src/router.ts, lines 12–40", `${BLOB}/src/router.ts#L12-L40`],
      ["src/table.ts, lines 1–9", `${BLOB}/src/table.ts#L1-L9`],
      ["Request routing", `${WIKI}/request-routing`],
    ]);
    // A page the pinned revision does not hold is its title alone.
    const read = screen.getByRole("navigation", { name: "Wiki pages read" });
    expect(within(read).getByText("Gone page")).toBeDefined();
    expect(document.body.textContent).not.toContain("secrets");
  });

  it("counts only the code ranges it can link, and shows no code without any", () => {
    show({
      citations: [{ path: "../secrets.txt", startLine: 1, endLine: 2 }],
      wikiPages: [{ slug: "overview", title: "Overview" }],
    });
    fireEvent.click(screen.getByRole("button", { name: "Sources (1)" }));
    expect(screen.queryByRole("heading", { name: "Code read" })).toBeNull();
    expect(screen.getByRole("link", { name: "Overview" }).getAttribute("href")).toBe(
      `${WIKI}/overview`,
    );
  });

  it("is not there for an answer that read nothing", () => {
    expect(show({ citations: [], wikiPages: [] }).innerHTML).toBe("");
  });
});

describe("AnswerSources, when the answer says what it relied on", () => {
  const read: Partial<ChatAnswerMetadata> = {
    citations: [
      { path: "src/router.ts", startLine: 12, endLine: 40 },
      { path: "src/table.ts", startLine: 1, endLine: 9 },
    ],
    wikiPages: [
      { slug: "request-routing", title: "Request routing" },
      { slug: "overview", title: "Overview" },
    ],
  };

  it("shows what it relied on, open, grouped by file, its wiki pages on a row of their own", () => {
    show({
      ...read,
      reliedOn: {
        citations: [
          { path: "src/router.ts", startLine: 20, endLine: 31 },
          { path: "src/router.ts", startLine: 35, endLine: 35 },
          { path: "src/table.ts", startLine: 1, endLine: 9 },
        ],
        wikiPages: [
          { slug: "request-routing", title: "Request routing" },
          { slug: "overview", title: "Overview" },
        ],
      },
    });
    const sources = screen.getByRole("region", { name: "Sources" });
    // The code first, one row per file, then the wiki pages in the same columns.
    expect(rows(sources)).toEqual([
      "src/router.ts20–31 · 35",
      "src/table.ts1–9",
      "WikiRequest routing · Overview",
    ]);
    expect(links(sources)).toEqual([
      ["src/router.ts, lines 20–31", `${BLOB}/src/router.ts#L20-L31`],
      ["src/router.ts, line 35", `${BLOB}/src/router.ts#L35-L35`],
      ["src/table.ts, lines 1–9", `${BLOB}/src/table.ts#L1-L9`],
      ["Request routing", `${WIKI}/request-routing`],
      ["Overview", `${WIKI}/overview`],
    ]);
    // Everything read: two code ranges and two pages, closed until the member opens it.
    const toggle = screen.getByRole("button", { name: "Everything read (4)" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    // The relied-on card comes first, the fold under it.
    expect(sources.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByRole("link")).toHaveLength(5);

    fireEvent.click(toggle);
    const code = screen.getByRole("heading", { name: "Code read" }).parentElement;
    expect(rows(code as HTMLElement)).toEqual(["src/router.ts12–40", "src/table.ts1–9"]);
    expect(screen.getByRole("navigation", { name: "Wiki pages read" })).toBeDefined();
    expect(screen.queryByRole("button", { name: /^Sources/ })).toBeNull();
  });

  it("shows a wiki-only answer's pages alone", () => {
    show({
      mode: "wiki_only",
      citations: [],
      wikiPages: read.wikiPages,
      notice: { code: "checkout_pending", message: "From the wiki only." },
      wikiOnly: { code: "checkout_pending", message: "From the wiki only." },
      reliedOn: { citations: [], wikiPages: [{ slug: "overview", title: "Overview" }] },
    });
    const sources = screen.getByRole("region", { name: "Sources" });
    expect(rows(sources)).toEqual(["WikiOverview"]);
    expect(links(sources)).toEqual([["Overview", `${WIKI}/overview`]]);
    expect(screen.getByRole("button", { name: "Everything read (2)" })).toBeDefined();
  });

  it("folds everything read under Sources (n) when it relied on nothing it read", () => {
    for (const reliedOn of [null, undefined]) {
      const { unmount } = render(
        <AnswerSources
          metadata={metadata({ ...read, reliedOn })}
          base={BASE}
          slugs={SLUGS}
          fullName={FULL_NAME}
          commitSha={PINNED_SHA}
        />,
      );
      expect(screen.queryByRole("region", { name: "Sources" })).toBeNull();
      expect(screen.getByRole("button", { name: "Sources (4)" })).toBeDefined();
      unmount();
    }
  });

  it("folds everything read under Sources (n) when no code it relied on makes a link", () => {
    show({
      citations: [{ path: "../secrets.txt", startLine: 1, endLine: 2 }],
      wikiPages: [{ slug: "overview", title: "Overview" }],
      reliedOn: {
        citations: [{ path: "../secrets.txt", startLine: 1, endLine: 2 }],
        wikiPages: [],
      },
    });
    expect(screen.queryByRole("region", { name: "Sources" })).toBeNull();
    expect(screen.getByRole("button", { name: "Sources (1)" })).toBeDefined();
  });

  it("shows a relied-on page the pinned revision lacks by its title", () => {
    show({
      citations: [],
      wikiPages: [{ slug: "gone-page", title: "Gone page" }],
      reliedOn: { citations: [], wikiPages: [{ slug: "gone-page", title: "Gone page" }] },
    });
    const sources = screen.getByRole("region", { name: "Sources" });
    expect(rows(sources)).toEqual(["WikiGone page"]);
    expect(within(sources).queryAllByRole("link")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Everything read (1)" })).toBeDefined();
  });
});
