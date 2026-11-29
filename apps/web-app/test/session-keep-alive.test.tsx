import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import MemberLayout from "@/app/(member)/layout";
import { SessionKeepAlive } from "@/components/dashboard/session-keep-alive";
import { wikiPagePath } from "@/lib/wiki/paths";
import { orgWikiBase } from "@/lib/workspace";
import { requireWorkspaceRepo } from "@/lib/workspace-repo";
import { apiRoutes, incomingRequest, redirectOf } from "./helpers/next";
import { accountOf, INVITATION, invitedAccount } from "./helpers/account";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
// The hooks need a router, which Vitest has none of; redirect() and notFound() stay Next's own.
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  usePathname: () => "/workspace",
  useRouter: () => router,
}));
vi.mock("next/headers", () => ({ headers: vi.fn() }));

// Better Auth's browser client: setActive resolves to better-fetch's { data, error }.
const authClient = vi.hoisted(() => ({
  organization: { setActive: vi.fn() },
  signOut: vi.fn(),
}));
vi.mock("@/lib/auth-client", () => ({ authClient }));

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.clearAllMocks();
  authClient.organization.setActive.mockResolvedValue({ data: { id: "org_a" }, error: null });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SessionKeepAlive", () => {
  it("asks Better Auth, from the browser, to re-issue the session cookie once per mount", () => {
    const { container, rerender } = render(<SessionKeepAlive orgId="org_a" />);
    expect(authClient.organization.setActive).toHaveBeenCalledOnce();
    expect(authClient.organization.setActive).toHaveBeenCalledWith({ organizationId: "org_a" });
    // Nothing to see.
    expect(container.innerHTML).toBe("");
    rerender(<SessionKeepAlive orgId="org_a" />);
    expect(authClient.organization.setActive).toHaveBeenCalledOnce();
  });

  it("follows a switch to another Organization", () => {
    const { rerender } = render(<SessionKeepAlive orgId="org_a" />);
    rerender(<SessionKeepAlive orgId="org_b" />);
    expect(authClient.organization.setActive).toHaveBeenCalledTimes(2);
    expect(authClient.organization.setActive).toHaveBeenLastCalledWith({ organizationId: "org_b" });
  });

  it("never throws: a refusal, a network failure or a synchronous throw is ignored", async () => {
    // An unhandled rejection would fail this run.
    authClient.organization.setActive
      .mockResolvedValueOnce({ data: null, error: { status: 403, statusText: "Forbidden" } })
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockImplementationOnce(() => {
        throw new Error("boom");
      });
    for (const orgId of ["org_a", "org_b", "org_c"]) {
      const { unmount } = render(<SessionKeepAlive orgId={orgId} />);
      unmount();
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(authClient.organization.setActive).toHaveBeenCalledTimes(3);
  });
});

describe("the member's layout", () => {
  it("renders the header and the page, and keeps the session alive for that Organization", async () => {
    vi.stubGlobal("fetch", fetchMock);
    incomingRequest("better-auth.session_token=t.sig");
    fetchMock.mockImplementation(
      apiRoutes({
        "/api/auth/get-session": () =>
          Response.json({
            session: { id: "s", token: "t", userId: "user_1" },
            user: { id: "user_1", name: "Ada Lovelace", email: "ada@example.com", image: null },
          }),
        "/api/account": () => Response.json(accountOf({ id: "org_a", name: "Acme" })),
      }),
    );
    render(
      await MemberLayout({
        children: <p>The page</p>,
      }),
    );
    expect(within(screen.getByRole("banner")).getByText("Acme")).toBeDefined();
    expect(screen.getByText("The page")).toBeDefined();
    expect(authClient.organization.setActive).toHaveBeenCalledExactlyOnceWith({
      organizationId: "org_a",
    });
  });

  it("starts with the skip link, which jumps to the page as main", async () => {
    vi.stubGlobal("fetch", fetchMock);
    incomingRequest("better-auth.session_token=t.sig");
    fetchMock.mockImplementation(
      apiRoutes({
        "/api/auth/get-session": () =>
          Response.json({
            session: { id: "s", token: "t", userId: "user_1" },
            user: { id: "user_1", name: "Ada Lovelace", email: "ada@example.com", image: null },
          }),
        "/api/account": () => Response.json(accountOf({ id: "org_a", name: "Acme" })),
      }),
    );
    render(
      await MemberLayout({
        children: <p>The page</p>,
      }),
    );
    const skip = screen.getByRole("link", { name: "Skip to content" });
    expect(skip.getAttribute("href")).toBe("#main");
    const main = screen.getByRole("main");
    expect(main.id).toBe("main");
    expect(main.getAttribute("tabindex")).toBe("-1");
    expect(within(main).getByText("The page")).toBeDefined();
    const firstFocusable = document.querySelector('a, button, [tabindex]:not([tabindex="-1"])');
    expect(firstFocusable).toBe(skip);
  });

  it("gives a full-height pane all of main, without main's vertical padding", async () => {
    vi.stubGlobal("fetch", fetchMock);
    incomingRequest("better-auth.session_token=t.sig");
    fetchMock.mockImplementation(
      apiRoutes({
        "/api/auth/get-session": () =>
          Response.json({
            session: { id: "s", token: "t", userId: "user_1" },
            user: { id: "user_1", name: "Ada Lovelace", email: "ada@example.com", image: null },
          }),
        "/api/account": () => Response.json(accountOf({ id: "org_a", name: "Acme" })),
      }),
    );
    render(
      await MemberLayout({
        children: <div data-pane="full">The chat</div>,
      }),
    );
    const main = screen.getByRole("main");
    // Every other page keeps its column and padding; the variants apply only around a
    // data-pane="full", which spans the window.
    for (const name of [
      "max-w-6xl",
      "px-4",
      "py-6",
      "md:px-6",
      "md:py-8",
      "has-data-[pane=full]:max-w-none",
      "has-data-[pane=full]:px-0",
      "has-data-[pane=full]:py-0",
      "md:has-data-[pane=full]:px-0",
      "md:has-data-[pane=full]:py-0",
    ]) {
      expect(main.classList.contains(name)).toBe(true);
    }
    expect(main.classList.contains("outline-hidden")).toBe(true);
    expect(main.classList.contains("outline-none")).toBe(false);
  });

  it("leaves a signed-out visitor to the page, whose own check keeps a deep link in next", async () => {
    vi.stubGlobal("fetch", fetchMock);
    incomingRequest(null);
    fetchMock.mockImplementation(apiRoutes({ "/api/auth/get-session": () => Response.json(null) }));
    // No redirect here: one thrown by the layout would win, and it only knows /workspace.
    render(
      await MemberLayout({
        children: <p>The page</p>,
      }),
    );
    expect(screen.getByText("The page")).toBeDefined();
    expect(screen.queryByRole("button", { name: /^Organization:/ })).toBeNull();
    expect(authClient.organization.setActive).not.toHaveBeenCalled();
    // What every repository page under the layout calls first.
    const page = requireWorkspaceRepo({ owner: "acme", repo: "widgets" }, (name) =>
      wikiPagePath(orgWikiBase("org_a", "r1", name), "setup"),
    );
    expect(await redirectOf(page)).toBe("/sign-in?next=%2Frepos%2Facme%2Fwidgets%2Fwiki%2Fsetup");
  });

  it("sends a signed-in account with no Organization yet to its invitations", async () => {
    vi.stubGlobal("fetch", fetchMock);
    incomingRequest("better-auth.session_token=t.sig");
    fetchMock.mockImplementation(
      apiRoutes({
        "/api/auth/get-session": () =>
          Response.json({
            session: { id: "s", token: "t", userId: "user_1" },
            user: { id: "user_1", name: "Ada Lovelace", email: "ada@example.com", image: null },
          }),
        "/api/account": () => Response.json(invitedAccount([INVITATION])),
      }),
    );
    const layout = MemberLayout({ children: <p>The page</p> });
    expect(await redirectOf(layout)).toBe("/invitations");
  });
});
