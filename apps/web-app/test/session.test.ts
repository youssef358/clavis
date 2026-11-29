// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/errors";
import { getAccount, requireMember } from "@/lib/organizations";
import { getOptionalSession, getSession, requireSession } from "@/lib/session";
import { apiRoutes, incomingRequest, redirectOf, urlOf } from "./helpers/next";

vi.mock("next/headers", () => ({ headers: vi.fn() }));

const COOKIE = "better-auth.session_token=tok.sig";

/** Better Auth 1.7.2's get-session body for a signed-in GitHub user (organization plugin on). */
const SESSION_BODY = {
  session: {
    id: "sess_1",
    token: "tok",
    userId: "user_1",
    expiresAt: "2026-11-15T10:00:00.000Z",
    activeOrganizationId: "org_b",
    ipAddress: "",
    userAgent: "test",
    createdAt: "2026-11-08T10:00:00.000Z",
    updatedAt: "2026-11-08T10:00:00.000Z",
  },
  user: {
    id: "user_1",
    name: "Ada Lovelace",
    email: "ada@example.com",
    emailVerified: true,
    image: "https://avatars.githubusercontent.com/u/1",
    createdAt: "2026-11-01T10:00:00.000Z",
    updatedAt: "2026-11-01T10:00:00.000Z",
  },
};

/** api-service's GET /api/account body: the account's one Organization and its invitations. */
const ACCOUNT = {
  organization: { id: "org_b", name: "Acme", role: "admin" },
  invitations: [
    {
      id: "5f0c2a8e-7d1b-4c3a-9e8f-1a2b3c4d5e6f",
      organizationName: "Zeta Labs",
      role: "member",
      inviterName: "Charles Babbage",
      expiresAt: "2026-11-28T10:00:00.000Z",
    },
  ],
};

const fetchMock = vi.fn<typeof fetch>();

function api(routes: Parameters<typeof apiRoutes>[0]) {
  fetchMock.mockImplementation(apiRoutes(routes));
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  incomingRequest(COOKIE);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("getSession", () => {
  it("reads Better Auth's session with the request's cookie, keeping only the user", async () => {
    api({ "/api/auth/get-session": () => Response.json(SESSION_BODY) });
    // The session row (its token included) never leaves lib/session.ts.
    await expect(getSession()).resolves.toStrictEqual({
      user: {
        id: "user_1",
        name: "Ada Lovelace",
        email: "ada@example.com",
        image: "https://avatars.githubusercontent.com/u/1",
      },
    });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(urlOf(url)).toBe("http://localhost:3001/api/auth/get-session");
    expect(new Headers(init?.headers).get("cookie")).toBe(COOKIE);
  });

  it("gives a user without an avatar a null image", async () => {
    const user = { id: "user_1", name: "Ada Lovelace", email: "ada@example.com" };
    api({ "/api/auth/get-session": () => Response.json({ ...SESSION_BODY, user }) });
    await expect(getSession()).resolves.toMatchObject({ user: { image: null } });
  });

  it("is null when Better Auth answers null (no cookie, an expired or forged one) or 401", async () => {
    api({ "/api/auth/get-session": () => Response.json(null) });
    await expect(getSession()).resolves.toBeNull();
    api({ "/api/auth/get-session": () => new Response(null, { status: 401 }) });
    await expect(getSession()).resolves.toBeNull();
  });

  it("throws when the API fails, so a dashboard page never mistakes an outage for a sign-out", async () => {
    api({ "/api/auth/get-session": () => new Response("Internal Server Error", { status: 500 }) });
    await expect(getSession()).rejects.toBeInstanceOf(ApiError);
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    await expect(getSession()).rejects.toMatchObject({ code: "api_unreachable" });
  });
});

describe("getOptionalSession", () => {
  it("reads an API that cannot answer as signed out, for pages that work signed out", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    await expect(getOptionalSession()).resolves.toBeNull();
    expect(log).toHaveBeenCalledWith("Could not read the session: api_unreachable (503)");
    log.mockRestore();
  });

  it("returns the session when there is one", async () => {
    api({ "/api/auth/get-session": () => Response.json(SESSION_BODY) });
    await expect(getOptionalSession()).resolves.toMatchObject({ user: { id: "user_1" } });
  });
});

describe("requireSession", () => {
  it("returns the session of a signed-in user", async () => {
    api({ "/api/auth/get-session": () => Response.json(SESSION_BODY) });
    await expect(requireSession("/workspace")).resolves.toMatchObject({ user: { id: "user_1" } });
  });

  it("sends a signed-out user to /sign-in, to come back to the page they asked for", async () => {
    api({ "/api/auth/get-session": () => Response.json(null) });
    expect(await redirectOf(requireSession("/settings?tab=llm"))).toBe(
      "/sign-in?next=%2Fsettings%3Ftab%3Dllm",
    );
  });

  it("never carries a path to another site in next", async () => {
    api({ "/api/auth/get-session": () => Response.json(null) });
    expect(await redirectOf(requireSession("//evil.example/orgs"))).toBe("/sign-in");
  });
});

describe("getAccount", () => {
  it("reads the account's Organization and invitations from api-service, with the cookie", async () => {
    api({ "/api/account": () => Response.json(ACCOUNT) });
    await expect(getAccount()).resolves.toStrictEqual(ACCOUNT);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(urlOf(url)).toBe("http://localhost:3001/api/account");
    expect(new Headers(init?.headers).get("cookie")).toBe(COOKIE);
  });

  it("reads an account whose invitations wait for its answer, with no Organization yet", async () => {
    api({ "/api/account": () => Response.json({ ...ACCOUNT, organization: null }) });
    await expect(getAccount()).resolves.toMatchObject({ organization: null });
  });

  it("throws an ApiError when api-service has no such route (404) or fails (500)", async () => {
    api({ "/api/account": () => new Response("missing", { status: 404 }) });
    await expect(getAccount()).rejects.toMatchObject({
      name: "ApiError",
      status: 404,
      code: "http_404",
    });
    api({ "/api/account": () => new Response("upstream", { status: 500 }) });
    await expect(getAccount()).rejects.toMatchObject({ name: "ApiError", status: 500 });
  });
});

describe("requireMember", () => {
  beforeEach(() => {
    api({
      "/api/auth/get-session": () => Response.json(SESSION_BODY),
      "/api/account": () => Response.json(ACCOUNT),
    });
  });

  it("returns the session, the account's Organization with its role, and its invitations", async () => {
    const context = await requireMember("/workspace");
    expect(context.session.user.id).toBe("user_1");
    expect(context.organization).toEqual({ id: "org_b", name: "Acme", role: "admin" });
    expect(context.invitations).toEqual(ACCOUNT.invitations);
  });

  it("sends an account with no Organization yet to the invitations that wait for it", async () => {
    api({
      "/api/auth/get-session": () => Response.json(SESSION_BODY),
      "/api/account": () => Response.json({ ...ACCOUNT, organization: null }),
    });
    // A link an inviter shared, to their Organization's Workspace or a shared chat.
    expect(await redirectOf(requireMember("/workspace"))).toBe("/invitations");
    expect(await redirectOf(requireMember("/repos/acme/widgets/chat/s-1"))).toBe("/invitations");
  });

  it("sends a signed-out user to /sign-in before looking anything up", async () => {
    api({ "/api/auth/get-session": () => Response.json(null) });
    expect(await redirectOf(requireMember("/workspace"))).toBe("/sign-in?next=%2Fworkspace");
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
