import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardHeader } from "@/components/dashboard/header";
import { parseTokenBlocks } from "@/lib/brand/tokens";

/** The stylesheet as the browser gets it; the tests run from apps/web-app. */
const GLOBALS = readFileSync(join(process.cwd(), "app", "globals.css"), "utf8");

const navigation = vi.hoisted(() => ({
  pathname: "/workspace",
  push: vi.fn(),
  replace: vi.fn(),
  refresh: vi.fn(),
}));

// Outside a Next app there is no router: the hooks read this instead.
vi.mock("next/navigation", () => ({
  usePathname: () => navigation.pathname,
  useRouter: () => navigation,
}));

const signOut = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-client", () => ({ authClient: { signOut } }));

const CURRENT = { id: "org_b", name: "Acme", role: "admin" } as const;
const USER = { id: "user_1", name: "Ada Lovelace", email: "ada@example.com", image: null };

/** Opens a Radix dropdown the way a keyboard user does (jsdom has no pointer events). */
function open(trigger: HTMLElement): HTMLElement {
  fireEvent.keyDown(trigger, { key: "Enter" });
  return screen.getByRole("menu");
}

beforeEach(() => {
  navigation.pathname = "/workspace";
  vi.clearAllMocks();
});

describe("DashboardHeader", () => {
  function renderHeader() {
    return render(<DashboardHeader organization={CURRENT} user={USER} />);
  }

  it("names the Organization as plain text, where a switcher was, and cuts a long name", () => {
    // An account has one Organization: nothing to switch to.
    const long = { ...CURRENT, name: "Acme Widgets Research Laboratory of Applied Engines" };
    render(<DashboardHeader organization={long} user={USER} />);
    const name = screen.getByText(long.name);
    expect(name.tagName).toBe("SPAN");
    expect(name.textContent).toBe(`Organization: ${long.name}`);
    expect(within(name).getByText("Organization:").className).toBe("sr-only");
    expect(name.getAttribute("title")).toBe(long.name);
    expect(name.className.split(/\s+/)).toEqual(expect.arrayContaining(["truncate", "shrink"]));
    expect(screen.queryByRole("button", { name: /^Organization/ })).toBeNull();
  });

  it("links home, and to the Workspace, the public wikis and Settings", () => {
    renderHeader();
    const nav = screen.getByRole("navigation", { name: "Organization" });
    expect(
      within(nav)
        .getAllByRole("link")
        .map((link) => [link.textContent, link.getAttribute("href")]),
    ).toEqual([
      ["Workspace", "/workspace"],
      ["Public wikis", "/wiki"],
      ["Settings", "/settings"],
    ]);
    expect(screen.getByRole("link", { name: "Clavis" }).getAttribute("href")).toBe("/");
  });

  it("takes its height from --org-header-height, which a full-height pane subtracts", () => {
    renderHeader();
    const header = screen.getByRole("banner");
    expect(header.classList.contains("h-(--org-header-height)")).toBe(true);
    expect(header.firstElementChild?.classList.contains("h-full")).toBe(true);
    // The row and its rule, declared once and outside the colour rules: a size, not a colour.
    expect(GLOBALS).toContain("--org-header-height: calc(3.5rem + 1px);");
    const tokens = parseTokenBlocks(GLOBALS);
    expect(tokens.light.has("org-header-height")).toBe(false);
    expect(tokens.dark.has("org-header-height")).toBe(false);
  });

  it("marks the section the user is in", () => {
    navigation.pathname = "/workspace";
    const { unmount } = renderHeader();
    expect(screen.getByRole("link", { name: "Workspace" }).getAttribute("aria-current")).toBe(
      "page",
    );
    expect(screen.getByRole("link", { name: "Settings" }).getAttribute("aria-current")).toBeNull();
    unmount();

    navigation.pathname = "/settings";
    renderHeader();
    expect(screen.getByRole("link", { name: "Settings" }).getAttribute("aria-current")).toBe(
      "page",
    );
    expect(screen.getByRole("link", { name: "Workspace" }).getAttribute("aria-current")).toBeNull();
  });

  it("marks a section aria-current true, not page, below its own page", () => {
    navigation.pathname = "/settings/members";
    const { unmount } = renderHeader();
    expect(screen.getByRole("link", { name: "Settings" }).getAttribute("aria-current")).toBe(
      "true",
    );
    expect(screen.getByRole("link", { name: "Workspace" }).getAttribute("aria-current")).toBeNull();
    unmount();

    // A repository's pages belong to the Workspace, though their addresses are not under it.
    for (const pathname of ["/repos/acme/widgets", "/repos/acme/widgets/wiki/architecture"]) {
      navigation.pathname = pathname;
      const view = renderHeader();
      expect(
        screen.getByRole("link", { name: "Workspace" }).getAttribute("aria-current"),
        pathname,
      ).toBe("true");
      expect(
        screen.getByRole("link", { name: "Settings" }).getAttribute("aria-current"),
      ).toBeNull();
      view.unmount();
    }
  });

  it("marks no section on an address that only starts like one", () => {
    navigation.pathname = "/repositories";
    renderHeader();
    for (const name of ["Workspace", "Public wikis", "Settings"]) {
      expect(screen.getByRole("link", { name }).getAttribute("aria-current"), name).toBeNull();
    }
  });

  it("marks the public wikis on the listing, and on a public wiki below it", () => {
    navigation.pathname = "/wiki";
    const { unmount } = renderHeader();
    const current = () =>
      ["Workspace", "Public wikis", "Settings"].map((name) =>
        screen.getByRole("link", { name }).getAttribute("aria-current"),
      );
    expect(current()).toEqual([null, "page", null]);
    unmount();

    navigation.pathname = "/wiki/acme/widgets/architecture";
    renderHeader();
    expect(current()).toEqual([null, "true", null]);
  });

  it("shows who is signed in, and signs them out", async () => {
    signOut.mockResolvedValue({ data: { success: true }, error: null });
    renderHeader();
    const menu = open(screen.getByRole("button", { name: "Account: Ada Lovelace" }));
    expect(within(menu).getByText("ada@example.com")).toBeDefined();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Sign out" }));
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledWith("/"));
    expect(signOut).toHaveBeenCalledOnce();
    expect(navigation.refresh).toHaveBeenCalledOnce();
  });

  it("says so when signing out failed, and stays put", async () => {
    signOut.mockResolvedValue({ data: null, error: { status: 500, statusText: "Error" } });
    renderHeader();
    const menu = open(screen.getByRole("button", { name: "Account: Ada Lovelace" }));
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Sign out" }));
    expect(await screen.findByText("Signing out failed. Try again.")).toBeDefined();
    expect(navigation.replace).not.toHaveBeenCalled();
  });

  it("offers the theme, and the sections in a menu for a narrow screen", async () => {
    renderHeader();
    expect(screen.getByRole("button", { name: "Theme" })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    // The menu holds the sections under the Organization's name.
    const sheet = await screen.findByRole("dialog", { name: CURRENT.name });
    // The title leaves room for the close button, and wraps a long name.
    expect(within(sheet).getByText(CURRENT.name).className.split(/\s+/)).toEqual(
      expect.arrayContaining(["pr-8", "wrap-anywhere"]),
    );
    const sections = within(sheet).getByRole("navigation", { name: "Organization" });
    expect(
      within(sections)
        .getAllByRole("link")
        .map((link) => [link.textContent, link.getAttribute("href")]),
    ).toEqual([
      ["Workspace", "/workspace"],
      ["Public wikis", "/wiki"],
      ["Settings", "/settings"],
    ]);
    expect(
      within(sections).getByRole("link", { name: "Workspace" }).getAttribute("aria-current"),
    ).toBe("page");
    expect(
      within(sections).getByRole("link", { name: "Settings" }).getAttribute("aria-current"),
    ).toBeNull();
    fireEvent.click(within(sections).getByRole("link", { name: "Settings" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Menu" })),
    );
  });

  it("returns focus to the Menu button when the sheet is closed with Escape", async () => {
    renderHeader();
    fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    // The menu holds the sections under the Organization's name.
    const sheet = await screen.findByRole("dialog", { name: CURRENT.name });
    fireEvent.keyDown(sheet, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Menu" })),
    );
  });
});
