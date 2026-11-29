import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import InvitationPage from "@/app/invitations/[invitationId]/page";
import InvitationsPage from "@/app/invitations/page";
import { INVITATION, accountOf, invitedAccount } from "./helpers/account";
import { apiRoutes, incomingRequest, isNotFound, redirectOf } from "./helpers/next";

// Server Components against a fake api-service; redirect() and notFound() are Next's real ones.
vi.mock("next/headers", () => ({ headers: vi.fn() }));
vi.mock("@/lib/api/client", () => ({ clientSend: vi.fn() }));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn() }),
}));

const SESSION = {
  session: { id: "s", token: "t", userId: "user_1", expiresAt: "2026-11-15T10:00:00.000Z" },
  user: { id: "user_1", name: "Grace Hopper", email: "grace@example.com", image: null },
};
const OWN = accountOf({ id: "org_own", name: "ghopper" }, "admin", [INVITATION]);
const REVIEW = {
  invitation: INVITATION,
  outcome: { kind: "discard", organization: { id: "org_own", name: "ghopper" } },
};

const fetchMock = vi.fn<typeof fetch>();

function api(account: unknown, review: unknown = REVIEW) {
  fetchMock.mockImplementation(
    apiRoutes({
      "/api/auth/get-session": () => Response.json(SESSION),
      "/api/account": () => Response.json(account),
      [`/api/account/invitations/${INVITATION.id}`]: () => Response.json(review),
    }),
  );
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  incomingRequest("better-auth.session_token=t.sig");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function listProps(add?: string) {
  return {
    params: Promise.resolve({}),
    searchParams: Promise.resolve(add === undefined ? {} : { add }),
  };
}

describe("/invitations", () => {
  it("offers someone new their invitations, before any Organization is made for them", async () => {
    api(invitedAccount([INVITATION]));
    render(await InvitationsPage(listProps()));
    expect(screen.getByRole("heading", { level: 1, name: "You have been invited" })).toBeDefined();
    expect(
      screen.getByText(
        "Accept one to join its Organization, or decline them all to start your own.",
      ),
    ).toBeDefined();
    expect(screen.getByRole("button", { name: "Accept" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Decline" })).toBeDefined();
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
  });

  it("leads someone with an Organization to each invitation's review", async () => {
    api(OWN);
    render(await InvitationsPage(listProps()));
    expect(screen.getByRole("heading", { level: 1, name: "Invitations" })).toBeDefined();
    expect(
      within(screen.getByRole("list")).getByRole("region", {
        name: "Invitation to Acme Widgets Research Laboratory",
      }),
    ).toBeDefined();
    expect(screen.getByRole("link", { name: "Review and accept" }).getAttribute("href")).toBe(
      `/invitations/${INVITATION.id}`,
    );
  });

  it("carries the repository to add to each review", async () => {
    api(OWN);
    render(await InvitationsPage(listProps("fastify/fastify")));
    expect(screen.getByRole("link", { name: "Review and accept" }).getAttribute("href")).toBe(
      `/invitations/${INVITATION.id}?add=fastify%2Ffastify`,
    );
  });

  it("sends the reader home once no invitation is left", async () => {
    api(accountOf({ id: "org_own", name: "ghopper" }));
    expect(await redirectOf(InvitationsPage(listProps()))).toBe("/workspace");
  });

  it("sends the reader home to the Workspace with the repository to add", async () => {
    api(accountOf({ id: "org_own", name: "ghopper" }));
    expect(await redirectOf(InvitationsPage(listProps("fastify/fastify")))).toBe(
      "/workspace?add=fastify%2Ffastify",
    );
  });

  it("sends a signed-out reader to sign in, and back here", async () => {
    fetchMock.mockImplementation(apiRoutes({ "/api/auth/get-session": () => Response.json(null) }));
    expect(await redirectOf(InvitationsPage(listProps()))).toBe("/sign-in?next=%2Finvitations");
  });
});

describe("/invitations/[invitationId]", () => {
  function props(invitationId = INVITATION.id, add?: string) {
    return {
      params: Promise.resolve({ invitationId }),
      searchParams: Promise.resolve(add === undefined ? {} : { add }),
    };
  }

  it("says what accepting does before it offers Accept, and leads back to the Workspace", async () => {
    api(OWN);
    render(await InvitationPage(props()));
    expect(
      screen.getByRole("heading", { level: 1, name: "Join Acme Widgets Research Laboratory" }),
    ).toBeDefined();
    expect(screen.getByText(/which holds nothing yet: it is discarded/)).toBeDefined();
    expect(screen.getByRole("button", { name: "Accept" })).toBeDefined();
    expect(screen.getByRole("link", { name: "Not now" }).getAttribute("href")).toBe("/workspace");
  });

  it("leads back to the Workspace with the repository to add", async () => {
    api(OWN);
    render(await InvitationPage(props(INVITATION.id, "fastify/fastify")));
    expect(screen.getByRole("link", { name: "Not now" }).getAttribute("href")).toBe(
      "/workspace?add=fastify%2Ffastify",
    );
  });

  it("is not found for an invitation that is not the reader's, or has expired", async () => {
    fetchMock.mockImplementation(
      apiRoutes({
        "/api/auth/get-session": () => Response.json(SESSION),
        "/api/account": () => Response.json(OWN),
      }),
    );
    expect(await isNotFound(InvitationPage(props()))).toBe(true);
  });
});
