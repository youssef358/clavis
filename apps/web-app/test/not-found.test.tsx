import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import NotFound from "@/app/not-found";

// The site's header marks the public wikis from the router's pathname; outside Next there is no
// router, so the hooks read this one.
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  usePathname: () => "/",
}));

// Also proves the test stack later suites build on: JSX, jsdom, Testing Library,
// the "@/" alias and a shadcn/ui component rendered through Radix's Slot.
describe("not-found page", () => {
  it("says the page does not exist and links home", () => {
    render(<NotFound />);
    expect(screen.getByRole("heading", { name: "Page not found" })).toBeDefined();
    const home = screen.getByRole("link", { name: "Back to Clavis" });
    expect(home.getAttribute("href")).toBe("/");
    expect(home.getAttribute("data-slot")).toBe("button");
  });
});
