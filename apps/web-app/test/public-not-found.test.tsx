import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import PublicWikiNotFound from "@/app/wiki/not-found";

describe("the public wikis' not-found page", () => {
  it("says so, and leads back to the listing, inside the public frame", () => {
    render(<PublicWikiNotFound />);
    expect(screen.getByRole("heading", { level: 1, name: "Page not found" })).toBeDefined();
    expect(
      screen.getByText("This page does not exist, or you do not have access to it."),
    ).toBeDefined();
    expect(screen.getByRole("link", { name: "Browse the public wikis" }).getAttribute("href")).toBe(
      "/wiki",
    );
    // The public frame (app/wiki/layout.tsx) draws the header and <main>: this page brings neither.
    expect(screen.queryByRole("banner")).toBeNull();
    expect(screen.queryByRole("main")).toBeNull();
  });
});
