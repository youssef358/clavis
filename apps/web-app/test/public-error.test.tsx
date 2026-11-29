import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import PublicWikiError from "@/app/wiki/error";

// The address's query string as Next's useSearchParams hands it to the error page.
const address = vi.hoisted(() => ({ search: "" }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(address.search),
}));

const reset = vi.fn();
const retry = vi.fn();

function errorPage() {
  return <PublicWikiError error={new Error("upstream")} reset={reset} retry={retry} />;
}

beforeEach(() => {
  vi.clearAllMocks();
  address.search = "q=flask";
});

describe("the public pages' error boundary", () => {
  it("says the page could not load, and tries again on request, inside the public frame", () => {
    render(errorPage());

    expect(screen.getByRole("heading", { level: 1, name: "Something went wrong" })).toBeDefined();
    expect(
      screen.getByText("Clavis could not load this page. Try again in a moment."),
    ).toBeDefined();
    // The error's own message may hold details api-service sent: it is not shown.
    expect(document.body.textContent).not.toContain("upstream");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledOnce();
    // The public frame (app/wiki/layout.tsx) draws the header and <main>: the page brings neither.
    expect(screen.queryByRole("banner")).toBeNull();
    expect(screen.queryByRole("main")).toBeNull();
  });

  it("takes focus on its heading, which a failed search left on nothing", () => {
    render(errorPage());
    const heading = screen.getByRole("heading", { level: 1 });
    expect(document.activeElement).toBe(heading);
    expect(heading.getAttribute("tabindex")).toBe("-1");
  });

  it("gives way to the page when the search in the address changes", () => {
    const { rerender } = render(errorPage());
    rerender(errorPage());
    expect(reset).not.toHaveBeenCalled();

    // The header's "Public wikis": the same path, so Next keeps the error page, with no search.
    address.search = "";
    rerender(errorPage());

    expect(reset).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
  });
});
