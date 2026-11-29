import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PublicFrame } from "@/components/site/public-frame";
import { apiRoutes, incomingRequest } from "./helpers/next";
import { INVITATION, accountOf, invitedAccount } from "./helpers/account";

// The frame of the listing and the public wikis, a Server Component: each test awaits it, as
// Next does, against a fake api-service reached through the real apiGet, and renders it.
const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  usePathname: () => "/wiki",
  useRouter: () => router,
}));
vi.mock("next/headers", () => ({ headers: vi.fn() }));
// Better Auth's browser client: the member's header keeps the session alive with setActive.
const authClient = vi.hoisted(() => ({
  organization: { setActive: vi.fn() },
  signOut: vi.fn(),
}));
vi.mock("@/lib/auth-client", () => ({ authClient }));

const SESSION = {
  session: { id: "s", token: "t", userId: "user_1", expiresAt: "2026-11-15T10:00:00.000Z" },
  user: { id: "user_1", name: "Ada Lovelace", email: "ada@example.com", image: null },
};
const ACCOUNT = accountOf({ id: "org_a", name: "Acme" });

const fetchMock = vi.fn<typeof fetch>();

function api(routes: Parameters<typeof apiRoutes>[0]) {
  fetchMock.mockImplementation(apiRoutes(routes));
}

const signedIn = {
  "/api/auth/get-session": () => Response.json(SESSION),
  "/api/account": () => Response.json(ACCOUNT),
};

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  incomingRequest("better-auth.session_token=t.sig");
  authClient.organization.setActive.mockResolvedValue({ data: { id: "org_a" }, error: null });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("PublicFrame", () => {
  it("frames a visitor's page in the site's header, with Sign in, and the site's footer", async () => {
    api({ "/api/auth/get-session": () => Response.json(null) });
    render(await PublicFrame({ children: <p>The page</p> }));
    const header = screen.getByRole("banner");
    expect(within(header).getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe(
      "/sign-in",
    );
    expect(within(header).getByRole("link", { name: "Public wikis" })).toBeDefined();
    expect(within(screen.getByRole("main")).getByText("The page")).toBeDefined();
    expect(screen.getByRole("contentinfo")).toBeDefined();
  });

  it("frames a member's page in their Organization's header, with the site's footer", async () => {
    api(signedIn);
    render(await PublicFrame({ children: <p>The page</p> }));
    expect(within(screen.getByRole("banner")).getByText("Acme")).toBeDefined();
    expect(screen.getByRole("button", { name: "Account: Ada Lovelace" })).toBeDefined();
    const sections = screen.getByRole("navigation", { name: "Organization" });
    expect(within(sections).getByRole("link", { name: "Public wikis" })).toBeDefined();
    expect(screen.queryByRole("link", { name: "Sign in" })).toBeNull();
    expect(screen.getByRole("link", { name: "Skip to content" }).getAttribute("href")).toBe(
      "#main",
    );
    expect(within(screen.getByRole("main")).getByText("The page")).toBeDefined();
    expect(screen.getByRole("contentinfo")).toBeDefined();
    expect(authClient.organization.setActive).toHaveBeenCalledWith({ organizationId: "org_a" });
  });

  it("leaves Sign in out for an account with no Organization yet", async () => {
    api({ ...signedIn, "/api/account": () => Response.json(invitedAccount([INVITATION])) });
    render(await PublicFrame({ children: <p>The page</p> }));
    expect(screen.queryByRole("link", { name: "Sign in" })).toBeNull();
    expect(
      within(screen.getByRole("banner")).getByRole("button", { name: "Account: Ada Lovelace" }),
    ).toBeDefined();
    expect(screen.queryByRole("navigation", { name: "Organization" })).toBeNull();
    expect(screen.getByRole("navigation", { name: "Site" })).toBeDefined();
    expect(within(screen.getByRole("main")).getByText("The page")).toBeDefined();
    expect(screen.getByRole("contentinfo")).toBeDefined();
  });

  it("frames the page for a visitor while api-service cannot read the account", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    api({
      ...signedIn,
      "/api/account": () => new Response("upstream", { status: 500 }),
    });
    render(await PublicFrame({ children: <p>The page</p> }));
    expect(screen.getByRole("link", { name: "Sign in" })).toBeDefined();
    expect(console.error).toHaveBeenCalledWith(
      "Could not read the reader's account: http_500 (500)",
    );
  });
});
