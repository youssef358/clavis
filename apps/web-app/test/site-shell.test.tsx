import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import NotFound from "@/app/not-found";
import { SiteShell } from "@/components/site/site-shell";

// The site's header marks the public wikis from the router's pathname; outside Next there is no
// router, so the hooks read this one.
const navigation = vi.hoisted(() => ({ pathname: "/" }));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  usePathname: () => navigation.pathname,
}));

beforeEach(() => {
  navigation.pathname = "/";
});

describe("SiteShell", () => {
  it("frames a page: skip link, header, the page as main, footer", () => {
    render(
      <SiteShell>
        <p>The page</p>
      </SiteShell>,
    );
    const skip = screen.getByRole("link", { name: "Skip to content" });
    expect(skip.getAttribute("href")).toBe("#main");
    expect(skip.classList.contains("focus:px-3")).toBe(true);
    expect(skip.classList.contains("focus:py-2")).toBe(true);
    const main = screen.getByRole("main");
    expect(main.id).toBe("main");
    expect(main.getAttribute("tabindex")).toBe("-1");
    const firstFocusable = document.querySelector('a, button, [tabindex]:not([tabindex="-1"])');
    expect(firstFocusable).toBe(skip);
    expect(within(main).getByText("The page")).toBeDefined();
    expect(screen.getByRole("contentinfo").textContent).toContain(
      "Latin for the key that unlocks a difficult text",
    );
  });

  it("links the privacy policy and the terms from the footer", () => {
    render(<SiteShell>page</SiteShell>);
    const legal = within(screen.getByRole("contentinfo")).getByRole("navigation", {
      name: "Legal",
    });
    expect(
      within(legal)
        .getAllByRole("link")
        .map((link) => [link.textContent, link.getAttribute("href")]),
    ).toEqual([
      ["Privacy", "/privacy"],
      ["Terms", "/terms"],
    ]);
  });

  it("links home by the lockup, offers the theme, and signs in", () => {
    render(<SiteShell>page</SiteShell>);
    const header = screen.getByRole("banner");
    expect(within(header).getByRole("link", { name: "Clavis" }).getAttribute("href")).toBe("/");
    expect(within(header).getByRole("button", { name: "Theme" })).toBeDefined();
    expect(within(header).getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe(
      "/sign-in",
    );
  });

  it("links to the public wikis, shrinking the lockup to the mark on a phone", () => {
    render(<SiteShell>page</SiteShell>);
    const nav = screen.getByRole("navigation", { name: "Site" });
    const link = within(nav).getByRole("link", { name: "Public wikis" });
    expect(link.getAttribute("href")).toBe("/wiki");
    expect(link.getAttribute("aria-current")).toBeNull();
    expect(link.classList.contains("whitespace-nowrap")).toBe(true);
    const home = within(screen.getByRole("banner")).getByRole("link", { name: "Clavis" });
    const [mark, lockup] = Array.from(home.children);
    expect(mark?.getAttribute("class")).toContain("md:hidden");
    expect(lockup?.getAttribute("class")).toContain("hidden md:inline-flex");
  });

  it("marks the public wikis on the listing, and on a public wiki below it", () => {
    navigation.pathname = "/wiki";
    const { unmount } = render(<SiteShell>page</SiteShell>);
    const current = () =>
      screen.getByRole("link", { name: "Public wikis" }).getAttribute("aria-current");
    expect(current()).toBe("page");
    unmount();

    navigation.pathname = "/wiki/acme/widgets";
    render(<SiteShell>page</SiteShell>);
    expect(current()).toBe("true");
  });

  it('leaves "Sign in" out where the page is the way in', () => {
    render(<SiteShell signInHref={null}>page</SiteShell>);
    expect(within(screen.getByRole("banner")).queryByRole("link", { name: "Sign in" })).toBeNull();
  });

  it("frames the not-found page too", () => {
    render(<NotFound />);
    expect(screen.getByRole("banner")).toBeDefined();
    expect(within(screen.getByRole("main")).getByRole("heading", { level: 1 }).textContent).toBe(
      "Page not found",
    );
  });
});
