import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PublicWikisPage, { metadata } from "@/app/wiki/page";
import { ApiError } from "@/lib/api/errors";
import { apiRoutes, incomingRequest, urlOf } from "./helpers/next";
import { accountOf } from "./helpers/account";

// The listing is a Server Component: each test awaits it, as Next does, against a fake
// api-service reached through the real apiGet, and renders what it returns.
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
  signIn: { social: vi.fn() },
  signOut: vi.fn(),
}));
vi.mock("@/lib/auth-client", () => ({ authClient }));

const COOKIE = "better-auth.session_token=t.sig";
const SESSION = {
  session: { id: "s", token: "t", userId: "user_1", expiresAt: "2026-11-15T10:00:00.000Z" },
  user: { id: "user_1", name: "Ada Lovelace", email: "ada@example.com", image: null },
};
const ACCOUNT = accountOf({ id: "org_a", name: "Acme" });
const FLASK = {
  fullName: "pallets/flask",
  description: "The Python micro framework for building web applications.",
  language: "Python",
  stars: 69_000,
  pageCount: 25,
  publishedAt: "2026-11-16T09:00:00.000Z",
};
const EXPRESS = {
  fullName: "expressjs/express",
  description: "Fast, unopinionated, minimalist web framework for node.",
  language: "JavaScript",
  stars: 66_000,
  pageCount: 22,
  publishedAt: "2026-11-15T09:00:00.000Z",
};
const LISTED = { wikis: [FLASK, EXPRESS], total: 2, nextCursor: null };
const NONE = { wikis: [], total: 0, nextCursor: null };

const fetchMock = vi.fn<typeof fetch>();

function api(routes: Parameters<typeof apiRoutes>[0]) {
  fetchMock.mockImplementation(apiRoutes(routes));
}

const signedIn = {
  "/api/auth/get-session": () => Response.json(SESSION),
  "/api/account": () => Response.json(ACCOUNT),
};

/** Every request made, with its query string and whether it carried the reader's cookie. */
function requests() {
  return fetchMock.mock.calls.map(([input, init]) => {
    const url = new URL(urlOf(input));
    return {
      path: `${url.pathname}${url.search}`,
      cookie: new Headers(init?.headers).get("cookie"),
    };
  });
}

function props(searchParams: Record<string, string | string[]> = {}) {
  return { params: Promise.resolve({}), searchParams: Promise.resolve(searchParams) };
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  incomingRequest(COOKIE);
  authClient.organization.setActive.mockResolvedValue({ data: { id: "org_a" }, error: null });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("/wiki", () => {
  it("lists the public wikis under its title, read with no session", async () => {
    api({ "/api/public/wikis": () => Response.json(LISTED) });
    render(await PublicWikisPage(props()));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Public wikis");
    expect(
      screen.getByText(
        "Every public repository Clavis has written a wiki for. Free to read, no account needed.",
      ),
    ).toBeDefined();
    expect(screen.getByRole("status").textContent).toBe("2 wikis");
    expect(
      screen
        .getAllByRole("heading", { level: 2 })
        .map((heading) => within(heading).getByRole("link").textContent),
    ).toEqual(["pallets/flask", "expressjs/express"]);
    expect(screen.getByRole("link", { name: "pallets/flask" }).getAttribute("href")).toBe(
      "/wiki/pallets/flask",
    );
    expect(requests().filter(({ path }) => path.startsWith("/api/public/"))).toEqual([
      { path: "/api/public/wikis", cookie: null },
    ]);
  });

  it("searches the words in the address, trimmed, and shows them in the box", async () => {
    api({ "/api/public/wikis": () => Response.json({ ...LISTED, wikis: [FLASK], total: 1 }) });
    render(await PublicWikisPage(props({ q: ["  flask  ", "ignored"] })));
    expect(screen.getByRole("searchbox", { name: "Search the public wikis" })).toHaveProperty(
      "value",
      "flask",
    );
    expect(screen.getByRole("status").textContent).toBe("1 wiki");
    expect(requests().filter(({ path }) => path.startsWith("/api/public/"))).toEqual([
      { path: "/api/public/wikis?q=flask", cookie: null },
    ]);
  });

  it("offers a visitor to sign in and add a repository no wiki matches", async () => {
    api({ "/api/public/wikis": () => Response.json(NONE) });
    render(await PublicWikisPage(props({ q: "fastify" })));
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(
      "No public wiki matches “fastify”",
    );
    expect(
      screen.getByText(
        "Add the repository and Clavis writes its wiki, once, for everyone to read.",
      ),
    ).toBeDefined();
    expect(screen.getByRole("button", { name: "Sign in to add it" })).toBeDefined();
    expect(screen.getByRole("status").textContent).toBe("0 wikis");
  });

  it("offers a member to add it to their Workspace, by way of home", async () => {
    api({ ...signedIn, "/api/public/wikis": () => Response.json(NONE) });
    render(await PublicWikisPage(props({ q: "fastify" })));
    expect(
      screen.getByRole("link", { name: "Add it to your Workspace" }).getAttribute("href"),
    ).toBe("/?add=fastify");
    expect(screen.queryByRole("button", { name: "Sign in to add it" })).toBeNull();
  });

  it("says there is no public wiki yet when there is none at all, and offers to add one", async () => {
    api({ "/api/public/wikis": () => Response.json(NONE) });
    authClient.signIn.social.mockResolvedValue({ data: { url: "u", redirect: true }, error: null });
    render(await PublicWikisPage(props()));
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("No public wiki yet");
    expect(
      screen.getByText("Add a repository and Clavis writes its wiki, once, for everyone to read."),
    ).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Sign in to add one" }));
    await waitFor(() => expect(authClient.signIn.social).toHaveBeenCalledOnce());
    expect(authClient.signIn.social).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "github", callbackURL: "/" }),
    );
  });

  it("fails, rather than shows an empty listing, when api-service fails", async () => {
    api({ "/api/public/wikis": () => new Response("upstream", { status: 500 }) });
    await expect(PublicWikisPage(props())).rejects.toBeInstanceOf(ApiError);
  });

  it("is titled 'Public wikis · Clavis'", () => {
    expect(metadata.title).toBe("Public wikis · Clavis");
  });
});
