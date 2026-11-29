import { type WikiPageResponse, wikiPageResponse } from "@clavis/shared";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { WikiPageView } from "@/components/wiki/wiki-page-view";
import type { WikiBase } from "@/lib/wiki/paths";

const SHA = "3f786850e387550fdab836ed7e6dc881de23001b";
const REPO_ID = "4f1c2b9e-0d3a-4c55-9e1f-6a7b8c9d0e1f";
const PUBLIC: WikiBase = { kind: "public", owner: "acme", repo: "widgets" };
const ORG: WikiBase = { kind: "org", orgId: "org_a", repoId: REPO_ID, fullName: "acme/widgets" };
const ORG_BASE = "/repos/acme/widgets/wiki";
/** A member's raw files keep the ids' address, which next.config.ts rewrites to api-service. */
const ORG_FILES = `/orgs/org_a/repos/${REPO_ID}/wiki`;

/** A page as api-service sends it: parsed with the shared contract, so it cannot drift. */
const DATA: WikiPageResponse = wikiPageResponse.parse({
  wiki: {
    repo: { repoId: REPO_ID, fullName: "acme/widgets" },
    revision: {
      revisionId: "9b2f6a1e-3c4d-4e5f-8a9b-0c1d2e3f4a5b",
      commitSha: SHA,
      publishedAt: "2026-11-08T23:30:00.000Z",
      scope: "public",
    },
    pages: [
      {
        slug: "overview",
        title: "Overview",
        summary: "What it is.",
        kind: "overview",
        position: 0,
      },
      {
        slug: "architecture",
        title: "Architecture",
        summary: "How it fits.",
        kind: "architecture",
        position: 1,
      },
      {
        slug: "request-routing",
        title: "Request routing",
        summary: "How a request finds its handler.",
        kind: "topic",
        position: 2,
      },
    ],
  },
  page: {
    slug: "architecture",
    title: "Architecture",
    markdown:
      "# Architecture\n\nRequests go through [the router](./request-routing); " +
      "[the cache](./cache) is not a page.\n",
    citations: [{ path: "src/router.ts", startLine: 12, endLine: 40 }],
    position: 1,
  },
});

/** The same page with sections: an h2 with an h3 under it, then a second h2. */
const SECTIONED: WikiPageResponse = {
  ...DATA,
  page: {
    ...DATA.page,
    markdown:
      "# Architecture\n\n## Layers\n\nThree of them.\n\n### Storage\n\nPostgres.\n\n" +
      "## Main\n\nThe entry point.\n",
  },
};

function show(base: WikiBase, data: WikiPageResponse = DATA) {
  return render(<WikiPageView data={data} base={base} />).container;
}

function linksIn(element: HTMLElement) {
  return within(element)
    .getAllByRole("link")
    .map((a) => ({
      text: a.textContent,
      href: a.getAttribute("href"),
      current: a.getAttribute("aria-current"),
    }));
}

describe("WikiPageView", () => {
  it("lists every page in the sidebar with absolute links, the current one marked", () => {
    show(PUBLIC);
    expect(linksIn(screen.getByRole("navigation", { name: "Pages" }))).toEqual([
      { text: "acme/widgets", href: "/wiki/acme/widgets", current: null },
      { text: "Overview", href: "/wiki/acme/widgets/overview", current: null },
      { text: "Architecture", href: "/wiki/acme/widgets/architecture", current: "page" },
      { text: "Request routing", href: "/wiki/acme/widgets/request-routing", current: null },
    ]);
  });

  it("links an Organization's wiki under its own base", () => {
    show(ORG);
    expect(linksIn(screen.getByRole("navigation", { name: "Pages" }))).toEqual([
      { text: "acme/widgets", href: ORG_BASE, current: null },
      { text: "Overview", href: `${ORG_BASE}/overview`, current: null },
      { text: "Architecture", href: `${ORG_BASE}/architecture`, current: "page" },
      { text: "Request routing", href: `${ORG_BASE}/request-routing`, current: null },
    ]);
  });

  it("links this page's markdown, llms.txt and llms-full.txt beside it", () => {
    const rawFiles = (base: WikiBase) =>
      linksIn(within(show(base)).getByRole("navigation", { name: "For coding agents" }));
    expect(rawFiles(PUBLIC)).toEqual([
      { text: "architecture.md", href: "/wiki/acme/widgets/architecture.md", current: null },
      { text: "llms.txt", href: "/wiki/acme/widgets/llms.txt", current: null },
      { text: "llms-full.txt", href: "/wiki/acme/widgets/llms-full.txt", current: null },
    ]);
    expect(rawFiles(ORG).map((link) => link.href)).toEqual([
      `${ORG_FILES}/architecture.md`,
      `${ORG_FILES}/llms.txt`,
      `${ORG_FILES}/llms-full.txt`,
    ]);
  });

  it("says which commit the page was generated from and when it was published, in UTC", () => {
    const container = show(PUBLIC);
    const provenance = container.querySelector("article p");
    expect(provenance?.textContent).toBe("Generated from 3f78685 · published Nov 8, 2026");
    expect(provenance?.querySelector("code")?.getAttribute("title")).toBe(SHA);
    expect(provenance?.querySelector("time")?.getAttribute("datetime")).toBe(
      "2026-11-08T23:30:00.000Z",
    );
  });

  it("renders the page's own heading once, its links against the TOC, and its Sources", () => {
    const container = show(PUBLIC);
    expect([...container.querySelectorAll("h1")].map((h) => h.textContent)).toEqual([
      "Architecture",
    ]);
    const article = container.querySelector("article");
    if (!article) throw new Error("no article");
    const cited = {
      text: "12–40",
      href: `https://github.com/acme/widgets/blob/${SHA}/src/router.ts#L12-L40`,
      current: null,
    };
    // The range is linked twice: in the folded box under the title and at the foot.
    expect(linksIn(article)).toEqual([
      cited,
      { text: "the router", href: "/wiki/acme/widgets/request-routing", current: null },
      cited,
    ]);
    expect(article.textContent).toContain("the cache is not a page.");
  });

  it("says under the title which files the page was written from, and again at its foot", () => {
    const container = show(PUBLIC, {
      ...DATA,
      page: {
        ...DATA.page,
        citations: [
          { path: "src/router.ts", startLine: 12, endLine: 40 },
          { path: "src/router.ts", startLine: 55, endLine: 80 },
          { path: "src/table.ts", startLine: 1, endLine: 9 },
        ],
      },
    });
    const article = container.querySelector("article");
    if (!article) throw new Error("no article");
    // Under the title, before the text, and closed until the reader opens it.
    expect(
      [...article.querySelectorAll("h1, details, .wiki-prose p, section > h2")].map(
        (element) => element.tagName,
      ),
    ).toEqual(["H1", "DETAILS", "P", "H2"]);
    const box = article.querySelector("details");
    expect(box?.open).toBe(false);
    expect(box?.querySelector("summary")?.textContent).toBe(
      "Written from 2 source files, 3 ranges",
    );
    const rows = (element: Element) =>
      within(element as HTMLElement)
        .getAllByRole("listitem")
        .map((row) => row.textContent);
    const grouped = ["src/router.ts12–40 · 55–80", "src/table.ts1–9"];
    expect(rows(box as Element)).toEqual(grouped);
    const foot = within(article).getByRole("heading", { level: 2, name: "Sources" }).parentElement;
    expect(rows(foot as Element)).toEqual(grouped);
    expect(
      within(foot as HTMLElement)
        .getByRole("link", { name: "src/table.ts, lines 1–9" })
        .getAttribute("href"),
    ).toBe(`https://github.com/acme/widgets/blob/${SHA}/src/table.ts#L1-L9`);
  });

  it("shows neither on a page whose Citations make no link, its text in one block", () => {
    for (const citations of [[], [{ path: "../secrets.txt", startLine: 1, endLine: 2 }]]) {
      const { container, unmount } = render(
        <WikiPageView data={{ ...DATA, page: { ...DATA.page, citations } }} base={PUBLIC} />,
      );
      expect(container.querySelector("details")).toBeNull();
      expect(screen.queryByRole("heading", { name: "Sources" })).toBeNull();
      expect(container.querySelectorAll("article .wiki-prose")).toHaveLength(1);
      unmount();
    }
  });

  it("folds the page list behind a button on a narrow screen, the article first", () => {
    show(PUBLIC);
    const toggle = screen.getByRole("button", { name: "Pages (3)" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    const list = document.getElementById(toggle.getAttribute("aria-controls") ?? "");
    expect(list?.contains(screen.getByRole("navigation", { name: "Pages" }))).toBe(true);
    expect(list?.className).toContain("max-md:hidden");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(list?.className).not.toContain("max-md:hidden");
  });

  it("lists the page's sections in the right column, linked to the ids they render with", () => {
    const container = show(PUBLIC, SECTIONED);
    const contents = screen.getByRole("navigation", { name: "On this page" });
    const links = linksIn(contents).map(({ text, href }) => ({ text, href }));
    expect(links).toEqual([
      { text: "Layers", href: "#layers" },
      { text: "Storage", href: "#storage" },
      { text: "Main", href: "#main-1" },
    ]);
    // Every link lands on a heading of the article, and none on the skip link's target.
    for (const { href } of links) {
      expect(container.querySelector(`article ${href ?? ""}`)?.tagName).toMatch(/^H[23]$/);
    }
    // Shown from 1,280 px only: below, the article keeps the room.
    expect(contents.parentElement?.className).toContain("hidden");
    expect(contents.parentElement?.className).toContain("xl:block");
  });

  it("lists no contents for a page with fewer than two sections", () => {
    show(PUBLIC);
    expect(screen.queryByRole("navigation", { name: "On this page" })).toBeNull();
  });

  it("sets an Organization's wiki under its breadcrumbs and says which wiki it reads", () => {
    render(
      <WikiPageView
        data={DATA}
        base={ORG}
        trail={[
          { label: "Workspace", href: "/workspace" },
          { label: "acme/widgets", href: "/repos/acme/widgets" },
          { label: "Wiki", href: ORG_BASE },
          { label: "Architecture" },
        ]}
      />,
    );
    const trail = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(within(trail).getByRole("link", { name: "Wiki" }).getAttribute("href")).toBe(ORG_BASE);
    // This Organization reads the public revision, and is told so.
    expect(document.body.textContent).toContain("The public wiki: anyone can read it.");
    expect(document.body.textContent).not.toContain("only its members");
  });

  it("gives a member's page its own public address, with a button to copy it", () => {
    show(ORG);
    expect(document.body.textContent).toContain("Public address:");
    expect(
      screen.getByRole("link", { name: "/wiki/acme/widgets/architecture" }).getAttribute("href"),
    ).toBe("/wiki/acme/widgets/architecture");
    expect(screen.getByRole("button", { name: "Copy the public address" })).toBeDefined();
  });

  it("gives no public address on the Organization's own revision", () => {
    const own: WikiPageResponse = {
      ...DATA,
      wiki: { ...DATA.wiki, revision: { ...DATA.wiki.revision, scope: "org" } },
    };
    show(ORG, own);
    expect(document.body.textContent).not.toContain("Public address:");
    expect(screen.queryByRole("button", { name: "Copy the public address" })).toBeNull();
  });

  it("gives no public address when the repository's name is not owner/name", () => {
    show(ORG, {
      ...DATA,
      wiki: { ...DATA.wiki, repo: { ...DATA.wiki.repo, fullName: "widgets" } },
    });
    expect(document.body.textContent).not.toContain("Public address:");
    expect(screen.queryByRole("button", { name: "Copy the public address" })).toBeNull();
  });

  it("gives no public address on a public page", () => {
    show(PUBLIC);
    expect(document.body.textContent).not.toContain("Public address:");
    expect(screen.queryByRole("button", { name: "Copy the public address" })).toBeNull();
  });

  it("says when an Organization reads its own wiki", () => {
    const own: WikiPageResponse = {
      ...DATA,
      wiki: { ...DATA.wiki, revision: { ...DATA.wiki.revision, scope: "org" } },
    };
    show(ORG, own);
    expect(document.body.textContent).toContain(
      "This Organization's own wiki: only its members can read it.",
    );
  });

  it("keeps the public site's line to its commit, with no breadcrumbs", () => {
    show(PUBLIC);
    expect(screen.queryByRole("navigation", { name: "Breadcrumb" })).toBeNull();
    expect(document.body.textContent).not.toContain("anyone can read it");
  });

  it("pins a question box to the bottom of the article column, after the page's Sources", () => {
    const { container } = render(
      <WikiPageView data={DATA} base={PUBLIC} ask={<p>The question box</p>} />,
    );
    const dock = screen.getByText("The question box").parentElement;
    expect(dock?.getAttribute("data-slot")).toBe("ask-dock");
    expect(dock?.className).toContain("sticky");
    expect(dock?.className).toContain("bottom-0");
    // The text behind it fades out.
    expect(dock?.className).toContain("bg-linear-to-b");
    const article = container.querySelector("article");
    expect(article?.lastElementChild).toBe(dock);
  });
});
