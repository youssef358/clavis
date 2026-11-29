import type { MemberList } from "@clavis/shared";
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OrganizationPage from "@/app/(member)/settings/organization/page";
import { accountOf } from "./helpers/account";
import { apiRoutes, incomingRequest, urlOf } from "./helpers/next";

// A Server Component against a fake api-service; notFound() is Next's real one.
vi.mock("next/headers", () => ({ headers: vi.fn() }));
vi.mock("@/lib/api/client", () => ({ clientSend: vi.fn() }));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn() }),
}));

const SESSION = {
  session: { id: "s", token: "t", userId: "user_1", expiresAt: "2026-11-15T10:00:00.000Z" },
  user: { id: "user_1", name: "Ada Lovelace", email: "ada@example.com", image: null },
};
const INVENTORY = {
  members: 2,
  repositories: 3,
  privateWikis: 0,
  chats: 2,
  llmConfiguration: false,
  githubAccounts: [],
  generationRuns: 0,
  notifications: 0,
  pendingInvitations: 0,
};

/** A member list of `roles`, the reader first. */
function members(...roles: Array<"admin" | "member">): MemberList {
  return {
    members: roles.map((role, index) => ({
      userId: `user_${index + 1}`,
      name: `Person ${index + 1}`,
      githubLogin: null,
      role,
      joinedAt: "2026-11-01T10:00:00.000Z",
      you: index === 0,
    })),
    invitations: null,
    canManage: roles[0] === "admin",
  };
}

const fetchMock = vi.fn<typeof fetch>();

function api(role: "admin" | "member", list: MemberList) {
  fetchMock.mockImplementation(
    apiRoutes({
      "/api/auth/get-session": () => Response.json(SESSION),
      "/api/account": () => Response.json(accountOf({ id: "org_b", name: "Acme" }, role)),
      "/api/orgs/org_b/members": () => Response.json(list),
      "/api/orgs/org_b/deletion": () => Response.json(INVENTORY),
    }),
  );
}

function requested(): string[] {
  return fetchMock.mock.calls.map(([input]) => new URL(urlOf(input)).pathname);
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  incomingRequest("better-auth.session_token=t.sig");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("/settings/organization", () => {
  it("gives an admin the name to change, leaving, and deleting with what goes", async () => {
    api("admin", members("admin", "admin"));
    render(await OrganizationPage());
    expect(screen.getByRole("heading", { level: 1, name: "Organization" })).toBeDefined();
    expect(screen.getByLabelText("Name")).toBeDefined();
    expect(screen.getByRole("button", { name: "Leave the Organization" })).toBeDefined();
    expect(
      screen.getByText("3 repositories in its Workspace (their public wikis stay)"),
    ).toBeDefined();
    expect(requested()).toContain("/api/orgs/org_b/deletion");
  });

  it("tells the last admin to promote someone first, and the only member to delete instead", async () => {
    api("admin", members("admin", "member"));
    const { unmount } = render(await OrganizationPage());
    expect(screen.getByText(/You are its last admin/)).toBeDefined();
    unmount();

    api("admin", members("admin"));
    render(await OrganizationPage());
    expect(screen.getByText("You are its only member: delete it instead.")).toBeDefined();
  });

  it("never asks a member's api-service for the deletion's list", async () => {
    api("member", members("member", "admin"));
    render(await OrganizationPage());
    expect(screen.queryByRole("region", { name: "Delete the Organization" })).toBeNull();
    expect(screen.getByRole("button", { name: "Leave the Organization" })).toBeDefined();
    expect(requested()).not.toContain("/api/orgs/org_b/deletion");
  });

  it("shows no deletion when an admin was demoted before the list was read", async () => {
    api("admin", members("admin", "admin"));
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) =>
      new URL(urlOf(input)).pathname === "/api/orgs/org_b/deletion"
        ? Promise.resolve(
            Response.json(
              {
                error: "forbidden_role",
                message: "Only an admin of this Organization can do this.",
              },
              { status: 403 },
            ),
          )
        : answer(input, init),
    );
    render(await OrganizationPage());
    expect(screen.queryByRole("region", { name: "Delete the Organization" })).toBeNull();
    expect(screen.getByRole("button", { name: "Leave the Organization" })).toBeDefined();
  });

  it("reads the Organization the session's account belongs to, and no other", async () => {
    fetchMock.mockImplementation(
      apiRoutes({
        "/api/auth/get-session": () => Response.json(SESSION),
        "/api/account": () => Response.json(accountOf({ id: "org_x", name: "Initech" }, "admin")),
        "/api/orgs/org_x/members": () => Response.json(members("admin", "member")),
        "/api/orgs/org_x/deletion": () => Response.json(INVENTORY),
      }),
    );
    render(await OrganizationPage());
    expect(requested()).toContain("/api/orgs/org_x/deletion");
    expect(requested().some((path) => path.includes("/org_b/"))).toBe(false);
  });
});
