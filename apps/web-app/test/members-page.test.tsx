import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import MembersPage from "@/app/(member)/settings/members/page";
import { accountOf } from "./helpers/account";
import { apiRoutes, incomingRequest, isNotFound, redirectOf, urlOf } from "./helpers/next";

// A Server Component: each test awaits it, as Next does, against a fake api-service, and
// renders what it returns. redirect() and notFound() are Next's real ones.
vi.mock("next/headers", () => ({ headers: vi.fn() }));
vi.mock("@/lib/api/client", () => ({ clientSend: vi.fn() }));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

const COOKIE = "better-auth.session_token=t.sig";
const SESSION = {
  session: { id: "s", token: "t", userId: "user_1", expiresAt: "2026-11-15T10:00:00.000Z" },
  user: { id: "user_1", name: "Ada Lovelace", email: "ada@example.com", image: null },
};
const MEMBERS = {
  members: [
    {
      userId: "user_1",
      name: "Ada Lovelace",
      githubLogin: "ada",
      role: "member",
      joinedAt: "2026-11-01T10:00:00.000Z",
      you: true,
    },
  ],
  invitations: null,
  canManage: false,
};

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  incomingRequest(COOKIE);
  fetchMock.mockImplementation(
    apiRoutes({
      "/api/auth/get-session": () => Response.json(SESSION),
      "/api/account": () => Response.json(accountOf({ id: "org_b", name: "Acme" }, "member")),
      "/api/orgs/org_b/members": () => Response.json(MEMBERS),
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("/settings/members", () => {
  it("reads the members as the signed-in member and lists them, under the page's header", async () => {
    render(await MembersPage());
    expect(screen.getByRole("heading", { level: 1, name: "Members" })).toBeDefined();
    expect(
      screen.getByText(
        "Who belongs to Acme. Admins invite, change roles and remove; members read.",
      ),
    ).toBeDefined();
    expect(screen.getByText("Ada Lovelace")).toBeDefined();
    const read = fetchMock.mock.calls.find(([input]) => urlOf(input).endsWith("/members"));
    expect(new Headers(read?.[1]?.headers).get("cookie")).toBe(COOKIE);
  });

  it("reads the members of the Organization the session's account belongs to, and no other", async () => {
    fetchMock.mockImplementation(
      apiRoutes({
        "/api/auth/get-session": () => Response.json(SESSION),
        "/api/account": () => Response.json(accountOf({ id: "org_x", name: "Initech" }, "member")),
        "/api/orgs/org_x/members": () => Response.json(MEMBERS),
      }),
    );
    render(await MembersPage());
    expect(screen.getByText(/^Who belongs to Initech\./)).toBeDefined();
    expect(fetchMock.mock.calls.some(([input]) => urlOf(input).includes("/org_b/"))).toBe(false);
  });

  it("is not found when api-service does not know the Organization's members", async () => {
    fetchMock.mockImplementation(
      apiRoutes({
        "/api/auth/get-session": () => Response.json(SESSION),
        "/api/account": () => Response.json(accountOf({ id: "org_b", name: "Acme" }, "member")),
        "/api/orgs/org_b/members": () =>
          Response.json({ error: "not_found", message: "No such Organization." }, { status: 404 }),
      }),
    );
    expect(await isNotFound(MembersPage())).toBe(true);
  });

  it("sends a signed-out reader to sign in, and back here", async () => {
    fetchMock.mockImplementation(apiRoutes({ "/api/auth/get-session": () => Response.json(null) }));
    expect(await redirectOf(MembersPage())).toBe("/sign-in?next=%2Fsettings%2Fmembers");
  });
});
