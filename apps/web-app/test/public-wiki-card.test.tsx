import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PublicWikiCard } from "@/components/public/public-wiki-card";

const WIKI = {
  fullName: "sindresorhus/is",
  description: "Type check values",
  language: "TypeScript",
  stars: 1_700,
  pageCount: 14,
  publishedAt: "2026-11-18T09:00:00.000Z",
};

describe("PublicWikiCard", () => {
  it("names the repository as a heading linking to its wiki, with GitHub's words and the wiki's", () => {
    const { container } = render(<PublicWikiCard wiki={WIKI} />);
    const heading = screen.getByRole("heading", { level: 2, name: "sindresorhus/is" });
    expect(screen.getByRole("link", { name: "sindresorhus/is" }).getAttribute("href")).toBe(
      "/wiki/sindresorhus/is",
    );
    // The owner's tile stands where an avatar would, for the eye only.
    expect(heading.textContent).toBe("SIsindresorhus/is");
    expect(heading.querySelector('[aria-hidden="true"]')?.textContent).toBe("SI");
    expect(screen.getByText("Type check values").className).toContain("line-clamp-2");
    expect(container.textContent).toContain("TypeScript");
    expect(container.textContent).toContain("1.7k");
    expect(screen.getByText("1,700 stars").className).toBe("sr-only");
    expect(container.textContent).toContain("14 pages");
    const time = container.querySelector("time");
    expect([time?.textContent, time?.getAttribute("datetime")]).toEqual([
      "18 Nov 2026",
      WIKI.publishedAt,
    ]);
  });

  it("leaves out what GitHub gave no value for", () => {
    const { container } = render(
      <PublicWikiCard wiki={{ ...WIKI, description: null, language: null, stars: null }} />,
    );
    expect(container.querySelectorAll("p")).toHaveLength(1);
    expect(container.textContent).not.toContain("TypeScript");
    expect(container.textContent).not.toContain("star");
    expect(container.textContent).toContain("14 pages");
  });

  it("shows the description as plain text, never markdown or HTML", () => {
    render(<PublicWikiCard wiki={{ ...WIKI, description: "**Bold** <b>tag</b> [x](y)" }} />);
    expect(screen.getByText("**Bold** <b>tag</b> [x](y)")).toBeDefined();
    expect(screen.queryByRole("strong")).toBeNull();
  });

  it("counts one star and one page in the singular", () => {
    const { container } = render(<PublicWikiCard wiki={{ ...WIKI, stars: 1, pageCount: 1 }} />);
    expect(screen.getByText("1 star")).toBeDefined();
    expect(container.textContent).toContain("1 page");
  });

  it("takes the heading level the page's outline needs", () => {
    render(<PublicWikiCard wiki={WIKI} heading="h3" />);
    expect(screen.getByRole("heading", { level: 3, name: "sindresorhus/is" })).toBeDefined();
  });
});
