import type { Citation } from "@clavis/shared";
import { fireEvent, render, screen, within } from "@testing-library/react";
import Link from "next/link";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import {
  CitationGroups,
  CitationsBox,
  PageSources,
  SourceRow,
  citationGroups,
  citationLinks,
} from "@/components/wiki/citations";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const BLOB = `https://github.com/acme/widgets/blob/${SHA}`;

describe("citationLinks", () => {
  it("makes one link per distinct citation it can link, in order", () => {
    const cited = { path: "src/a.ts", startLine: 1, endLine: 5 };
    const refused = { path: "../x.ts", startLine: 1, endLine: 2 };
    expect(citationLinks([cited, refused, { ...cited }], "acme/widgets", SHA)).toEqual([
      [`${BLOB}/src/a.ts#L1-L5`, cited],
    ]);
  });
});

describe("citationGroups", () => {
  it("groups the links by file, files in the order first cited, ranges in the order cited", () => {
    const router = { path: "src/router.ts", startLine: 12, endLine: 40 };
    expect(
      citationGroups(
        [
          router,
          { path: "src/table.ts", startLine: 1, endLine: 9 },
          { path: "src/router.ts", startLine: 55, endLine: 80 },
          { ...router },
          { path: "../x.ts", startLine: 1, endLine: 2 },
        ],
        "acme/widgets",
        SHA,
      ),
    ).toEqual([
      {
        path: "src/router.ts",
        ranges: [
          { href: `${BLOB}/src/router.ts#L12-L40`, startLine: 12, endLine: 40 },
          { href: `${BLOB}/src/router.ts#L55-L80`, startLine: 55, endLine: 80 },
        ],
      },
      {
        path: "src/table.ts",
        ranges: [{ href: `${BLOB}/src/table.ts#L1-L9`, startLine: 1, endLine: 9 }],
      },
    ]);
  });

  it("merges nothing: ranges that overlap or touch stay apart", () => {
    const [group] = citationGroups(
      [
        { path: "src/a.ts", startLine: 1, endLine: 10 },
        { path: "src/a.ts", startLine: 5, endLine: 20 },
        { path: "src/a.ts", startLine: 21, endLine: 22 },
      ],
      "acme/widgets",
      SHA,
    );
    expect(group?.ranges.map((range) => [range.startLine, range.endLine])).toEqual([
      [1, 10],
      [5, 20],
      [21, 22],
    ]);
  });
});

describe("CitationGroups", () => {
  function grouped(citations: Citation[], fullName = "acme/widgets", rows: ReactNode = null) {
    return render(
      <CitationGroups citations={citations} fullName={fullName} commitSha={SHA}>
        {rows}
      </CitationGroups>,
    ).container;
  }

  /** Each link as a reader and a screen reader meet it. */
  function ranges(container: HTMLElement) {
    return [...container.querySelectorAll("a")].map((a) => ({
      name: a.getAttribute("aria-label"),
      text: a.textContent,
      href: a.getAttribute("href"),
      rel: a.getAttribute("rel"),
    }));
  }

  it("lists each file once, its ranges as links to the lines at the commit", () => {
    const container = grouped([
      { path: "src/router.ts", startLine: 12, endLine: 40 },
      { path: "src/table.ts", startLine: 1, endLine: 9 },
      { path: "src/router.ts", startLine: 55, endLine: 80 },
      { path: "docs/my guide.md", startLine: 3, endLine: 3 },
    ]);
    expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual([
      "src/router.ts12–40 · 55–80",
      "src/table.ts1–9",
      "docs/my guide.md3",
    ]);
    const rel = "nofollow ugc noopener noreferrer";
    expect(ranges(container)).toEqual([
      {
        name: "src/router.ts, lines 12–40",
        text: "12–40",
        href: `${BLOB}/src/router.ts#L12-L40`,
        rel,
      },
      {
        name: "src/router.ts, lines 55–80",
        text: "55–80",
        href: `${BLOB}/src/router.ts#L55-L80`,
        rel,
      },
      { name: "src/table.ts, lines 1–9", text: "1–9", href: `${BLOB}/src/table.ts#L1-L9`, rel },
      // A single line reads as its number, and its link still names the range GitHub shows.
      {
        name: "docs/my guide.md, line 3",
        text: "3",
        href: `${BLOB}/docs/my%20guide.md#L3-L3`,
        rel,
      },
    ]);
    // A screen reader hears each link by its name, never the dots between them.
    const dots = [...container.querySelectorAll("li span[aria-hidden]")];
    expect(dots.map((dot) => dot.textContent)).toEqual([" · "]);
  });

  it("leaves out a citation that citationUrl refuses", () => {
    const container = grouped([
      { path: "../../etc/passwd", startLine: 1, endLine: 2 },
      { path: "/abs/path.ts", startLine: 1, endLine: 2 },
      { path: "src\\win.ts", startLine: 1, endLine: 2 },
      { path: "src/ok.ts", startLine: 1, endLine: 2 },
      { path: "src/reversed.ts", startLine: 9, endLine: 3 },
    ]);
    expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual(["src/ok.ts1–2"]);
    expect(container.textContent).not.toContain("passwd");
  });

  it("draws each range teal in the code's type, as everything that can be followed", () => {
    const container = grouped([{ path: "src/a.ts", startLine: 1, endLine: 5 }]);
    const link = container.querySelector("a");
    expect(link?.classList.contains("text-link")).toBe(true);
    expect(link?.classList.contains("font-mono")).toBe(true);
    expect(container.querySelector("li > span")?.classList.contains("font-mono")).toBe(true);
  });

  it("puts a file's ranges under its path on a phone, and lines rows up from 640 px", () => {
    const container = grouped([{ path: "src/a.ts", startLine: 1, endLine: 5 }]);
    const list = container.querySelector("ul");
    expect(list?.className).toContain("sm:grid-cols-[auto_minmax(8rem,1fr)]");
    expect(container.querySelector("li")?.className).toContain("sm:grid-cols-subgrid");
    // A long path breaks anywhere, and its ranges keep at least 8rem.
    expect(container.querySelector("li > span")?.className).toContain("wrap-anywhere");
    expect(container.querySelector("a")?.classList.contains("whitespace-nowrap")).toBe(true);
  });

  it("adds the rows it is given after the files, in the same columns", () => {
    grouped(
      [{ path: "src/a.ts", startLine: 1, endLine: 5 }],
      "acme/widgets",
      <SourceRow label="Wiki">
        <Link href="/wiki/acme/widgets/overview">Overview</Link>
        <Link href="/wiki/acme/widgets/storage">Storage</Link>
      </SourceRow>,
    );
    const rows = screen.getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual(["src/a.ts1–5", "WikiOverview · Storage"]);
    // A row that is not a file is labelled in the text's own type, muted.
    const label = rows[1]?.querySelector("span");
    expect(label?.classList.contains("font-mono")).toBe(false);
    expect(label?.classList.contains("text-muted-foreground")).toBe(true);
  });

  it("shows the rows it is given when no code makes a link", () => {
    grouped(
      [{ path: "../x.ts", startLine: 1, endLine: 2 }],
      "acme/widgets",
      <SourceRow label="Wiki">
        <Link href="/wiki/acme/widgets/overview">Overview</Link>
      </SourceRow>,
    );
    expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual(["WikiOverview"]);
  });

  it("renders nothing when nothing makes a link and no row is given", () => {
    expect(grouped([]).innerHTML).toBe("");
    expect(grouped([{ path: "../x.ts", startLine: 1, endLine: 2 }]).innerHTML).toBe("");
    expect(
      grouped([{ path: "src/a.ts", startLine: 1, endLine: 2 }], "not-a-full-name").innerHTML,
    ).toBe("");
  });
});

describe("a wiki page's Citations", () => {
  const CITED: Citation[] = [
    { path: "src/router.ts", startLine: 12, endLine: 40 },
    { path: "src/router.ts", startLine: 55, endLine: 80 },
    { path: "src/table.ts", startLine: 1, endLine: 9 },
  ];
  const GROUPED = ["src/router.ts12–40 · 55–80", "src/table.ts1–9"];

  function box(citations: Citation[]) {
    return render(<CitationsBox citations={citations} fullName="acme/widgets" commitSha={SHA} />)
      .container;
  }

  function foot(citations: Citation[]) {
    return render(<PageSources citations={citations} fullName="acme/widgets" commitSha={SHA} />)
      .container;
  }

  it("fold under how many files they come from, closed until the reader opens them", () => {
    const container = box(CITED);
    const details = container.querySelector("details");
    expect(details?.open).toBe(false);
    const summary = details?.querySelector("summary");
    // Read as one sentence: the files, then the ranges shown at the right.
    expect(summary?.textContent).toBe("Written from 2 source files, 3 ranges");
    fireEvent.click(summary as HTMLElement);
    expect(details?.open).toBe(true);
    expect(
      within(details as HTMLElement)
        .getAllByRole("listitem")
        .map((row) => row.textContent),
    ).toEqual(GROUPED);
  });

  it("count one source file and one range in the singular", () => {
    const container = box([{ path: "src/a.ts", startLine: 1, endLine: 5 }]);
    expect(container.querySelector("summary")?.textContent).toBe(
      "Written from 1 source file, 1 range",
    );
  });

  it("are listed again at the foot of the page, under Sources", () => {
    const container = foot(CITED);
    const section = container.querySelector("section");
    expect(section?.querySelector("h2")?.textContent).toBe("Sources");
    expect(
      within(section as HTMLElement)
        .getAllByRole("listitem")
        .map((row) => row.textContent),
    ).toEqual(GROUPED);
  });

  it("show neither the box nor the foot when no Citation makes a link", () => {
    for (const citations of [[], [{ path: "../x.ts", startLine: 1, endLine: 2 }]]) {
      expect(box(citations).innerHTML).toBe("");
      expect(foot(citations).innerHTML).toBe("");
    }
  });
});
