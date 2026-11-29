import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { OnThisPage } from "@/components/wiki/on-this-page";
import type { WikiHeading } from "@/lib/wiki/headings";

const HEADINGS: WikiHeading[] = [
  { depth: 2, id: "matching", text: "Matching" },
  { depth: 3, id: "the-route-table", text: "The route table" },
  { depth: 2, id: "errors", text: "Errors" },
];

describe("OnThisPage", () => {
  it("links each section to its heading, under its own heading", () => {
    render(<OnThisPage headings={HEADINGS} />);
    const nav = screen.getByRole("navigation", { name: "On this page" });
    expect(within(nav).getByRole("heading", { level: 2 }).textContent).toBe("On this page");
    expect(
      within(nav)
        .getAllByRole("link")
        .map((link) => [link.textContent, link.getAttribute("href")]),
    ).toEqual([
      ["Matching", "#matching"],
      ["The route table", "#the-route-table"],
      ["Errors", "#errors"],
    ]);
  });

  it("sets a subsection in under its section", () => {
    render(<OnThisPage headings={HEADINGS} />);
    const items = within(screen.getByRole("navigation", { name: "On this page" })).getAllByRole(
      "listitem",
    );
    expect(items.map((item) => item.className.includes("pl-3"))).toEqual([false, true, false]);
  });

  it("lists nothing for a page with fewer than two sections", () => {
    const { container } = render(<OnThisPage headings={HEADINGS.slice(0, 1)} />);
    expect(container.innerHTML).toBe("");
  });
});
