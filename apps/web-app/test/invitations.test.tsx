import type { InvitationReview } from "@clavis/shared";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { InvitationList, InvitationReviewForm } from "@/components/invitations/invitations";
import { ApiError } from "@/lib/api/errors";
import { expiryText, invitationText } from "@/lib/members";
import { INVITATION } from "./helpers/account";

// Accepting and declining write through the web-app's client; the fake answers as
// api-service's account routes do: the account's Organization after the move.
const api = vi.hoisted(() => ({ clientSend: vi.fn() }));
vi.mock("@/lib/api/client", () => api);
const router = vi.hoisted(() => ({ refresh: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const ACCEPT_PATH = `/api/account/invitations/${INVITATION.id}/accept`;
const DECLINE_PATH = `/api/account/invitations/${INVITATION.id}/decline`;
const OTHER = {
  ...INVITATION,
  id: "7a1d3b9c-2e4f-4a6b-8c0d-9e1f2a3b4c5d",
  organizationName: "Beta",
};
const JOINED = {
  organization: { id: "org_acme", name: INVITATION.organizationName, role: "member" },
};
const OWN = { id: "org_own", name: "ghopper" };
const INVENTORY = {
  members: 1,
  repositories: 2,
  privateWikis: 0,
  chats: 1,
  llmConfiguration: false,
  githubAccounts: [],
  generationRuns: 2,
  notifications: 0,
  pendingInvitations: 0,
};

function review(outcome: InvitationReview["outcome"]): InvitationReview {
  return { invitation: INVITATION, outcome };
}

/** The refusals of the accept route, with the status and words api-service gives them. */
const REFUSALS = {
  outcome_changed: [409, "What accepting this invitation does has changed. Review it again."],
  confirmation_required: [422, "Type the Organization's name to confirm that it is deleted."],
  last_admin: [409, "An Organization always keeps an admin: make another member an admin first."],
} as const;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("the invitation's words", () => {
  it("say who invited you, where, as what, and when it expires", () => {
    expect(invitationText(INVITATION)).toBe(
      "Charles Babbage invited you to join Acme Widgets Research Laboratory as a member.",
    );
    expect(invitationText({ ...INVITATION, role: "admin" })).toContain("as an admin.");
    expect(expiryText(INVITATION)).toBe("Expires 28 Nov 2026.");
  });
});

describe("InvitationList, as banners", () => {
  function banners(invitations = [INVITATION], suggested = "") {
    return render(
      <InvitationList invitations={invitations} variant="banner" suggested={suggested} />,
    );
  }

  it("names each banner by its Organization, and leads to the review before anything changes", () => {
    banners([INVITATION, OTHER]);
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    const banner = screen.getByRole("region", {
      name: "Invitation to Acme Widgets Research Laboratory",
    });
    expect(banner.textContent).toContain(
      "Charles Babbage invited you to join Acme Widgets Research Laboratory as a member. Expires 28 Nov 2026.",
    );
    expect(
      within(banner).getByRole("link", { name: "Review and accept" }).getAttribute("href"),
    ).toBe(`/invitations/${INVITATION.id}`);
    expect(screen.getByRole("region", { name: "Invitation to Beta" })).toBeDefined();
  });

  it("carries the repository to add through the review", () => {
    banners([INVITATION], "fastify/fastify");
    expect(screen.getByRole("link", { name: "Review and accept" }).getAttribute("href")).toBe(
      `/invitations/${INVITATION.id}?add=fastify%2Ffastify`,
    );
  });

  it("declines by reading the page again, so its query parameters stay, and says so", async () => {
    api.clientSend.mockResolvedValue({ organization: { ...OWN, role: "admin" } });
    banners();
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    await waitFor(() =>
      expect(api.clientSend).toHaveBeenCalledWith(
        "POST",
        DECLINE_PATH,
        undefined,
        expect.anything(),
      ),
    );
    await waitFor(() => expect(router.refresh).toHaveBeenCalledOnce());
    expect(router.replace).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toBe(
      "You declined the invitation to Acme Widgets Research Laboratory.",
    );
    expect(document.activeElement).toBe(screen.getByRole("group", { name: "Invitations" }));
  });

  it("says a refusal in the banner it concerns, and reads the page again when it is stale", async () => {
    api.clientSend.mockRejectedValue(
      new ApiError(404, "no_invitation", "There is no such invitation."),
    );
    banners([INVITATION, OTHER]);
    fireEvent.click(screen.getAllByRole("button", { name: "Decline" })[0]!);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("There is no such invitation.");
    expect(document.activeElement).toBe(screen.getByRole("group", { name: "Invitations" }));
    expect(within(screen.getByRole("region", { name: /Acme Widgets/ })).getByRole("alert")).toBe(
      alert,
    );
    expect(router.refresh).toHaveBeenCalledOnce();
  });

  it("keeps a refusal above the list once its invitation is gone", async () => {
    api.clientSend.mockRejectedValue(
      new ApiError(404, "no_invitation", "There is no such invitation."),
    );
    const { rerender } = banners([INVITATION, OTHER]);
    fireEvent.click(screen.getAllByRole("button", { name: "Decline" })[0]!);
    await screen.findByRole("alert");
    rerender(<InvitationList invitations={[OTHER]} variant="banner" />);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe("There is no such invitation.");
    expect(
      within(screen.getByRole("region", { name: "Invitation to Beta" })).queryByRole("alert"),
    ).toBeNull();
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    rerender(<InvitationList invitations={[]} variant="banner" />);
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.getByRole("alert")).toBeDefined();
  });

  it("keeps every button focusable and busy while an answer runs, and answers once", async () => {
    let finish: (value: unknown) => void = () => {};
    api.clientSend.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    banners();
    const button = screen.getByRole<HTMLButtonElement>("button", { name: "Decline" });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBe("true"));
    expect(button.disabled).toBe(false);
    expect(api.clientSend).toHaveBeenCalledOnce();
    finish({ organization: { ...OWN, role: "admin" } });
    await waitFor(() => expect(router.refresh).toHaveBeenCalledOnce());
  });
});

describe("InvitationList, for someone new", () => {
  function first(invitations = [INVITATION], suggested = "") {
    return render(
      <InvitationList invitations={invitations} variant="first" suggested={suggested} />,
    );
  }

  it("accepts, joining the Organization, and carries the repository to add", async () => {
    api.clientSend.mockResolvedValue(JOINED);
    first([INVITATION], "fastify/fastify");
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    await waitFor(() =>
      expect(api.clientSend).toHaveBeenCalledWith("POST", ACCEPT_PATH, {}, expect.anything()),
    );
    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith("/workspace?add=fastify%2Ffastify"),
    );
  });

  it("goes to the Organization made for them when the last invitation is declined", async () => {
    api.clientSend.mockResolvedValue({ organization: { ...OWN, role: "admin" } });
    first([INVITATION], "fastify/fastify");
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith("/workspace?add=fastify%2Ffastify"),
    );
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("stays while other invitations wait: says what changed and takes focus", async () => {
    api.clientSend.mockResolvedValue({ organization: null });
    first([INVITATION, OTHER]);
    fireEvent.click(screen.getAllByRole("button", { name: "Decline" })[0]!);
    await waitFor(() => expect(router.refresh).toHaveBeenCalledOnce());
    expect(router.replace).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toBe(
      "You declined the invitation to Acme Widgets Research Laboratory.",
    );
    expect(document.activeElement).toBe(screen.getByRole("group", { name: "Invitations" }));
  });

  it("says why it could not, next to the invitation, in api-service's words", async () => {
    api.clientSend.mockRejectedValue(
      new ApiError(
        503,
        "api_unreachable",
        "Clavis cannot reach its API right now. Try again in a moment.",
      ),
    );
    first();
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Clavis cannot reach its API right now. Try again in a moment.");
    expect(within(screen.getByRole("listitem")).getByRole("alert")).toBe(alert);
    expect(router.refresh).not.toHaveBeenCalled();
  });
});

describe("InvitationReviewForm", () => {
  it("says that someone with no Organization joins, and accepts", async () => {
    api.clientSend.mockResolvedValue(JOINED);
    render(<InvitationReviewForm review={review({ kind: "join" })} backHref="/invitations" />);
    expect(screen.getByText("You join it with this role.")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/workspace"));
  });

  it("says an empty Organization is discarded, and a shared one left", () => {
    const { unmount } = render(
      <InvitationReviewForm
        review={review({ kind: "discard", organization: OWN })}
        backHref="/workspace"
      />,
    );
    expect(screen.getByText(/which holds nothing yet: it is discarded/)).toBeDefined();
    unmount();
    render(
      <InvitationReviewForm
        review={review({ kind: "leave", organization: OWN })}
        backHref="/workspace"
      />,
    );
    expect(
      screen.getByText(/You leave ghopper\. Your chats there that you have not shared/),
    ).toBeDefined();
    expect(screen.getByRole("link", { name: "Not now" }).getAttribute("href")).toBe("/workspace");
  });

  it("lists what goes with an Organization that holds content, and deletes it once its name is typed", async () => {
    api.clientSend.mockResolvedValue(JOINED);
    render(
      <InvitationReviewForm
        review={review({ kind: "delete", organization: OWN, inventory: INVENTORY })}
        backHref="/workspace"
        suggested="fastify/fastify"
      />,
    );
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "2 repositories in its Workspace (their public wikis stay)",
      "1 chat",
      "The record of 2 Generation Runs",
    ]);
    const accept = screen.getByRole<HTMLButtonElement>("button", {
      name: "Delete ghopper and accept",
    });
    // The visible words keep their spaces, so the name heard is the label seen.
    expect(accept.textContent).toBe("Delete ghopper and accept");
    expect(accept.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Type ghopper to confirm"), {
      target: { value: " ghopper " },
    });
    expect(accept.disabled).toBe(false);
    fireEvent.click(accept);
    await waitFor(() =>
      expect(api.clientSend).toHaveBeenCalledWith(
        "POST",
        ACCEPT_PATH,
        { confirm: "ghopper" },
        expect.anything(),
      ),
    );
    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith("/workspace?add=fastify%2Ffastify"),
    );
  });

  it("offers no Accept to the last admin of an Organization with others, and links Members", () => {
    render(
      <InvitationReviewForm
        review={review({ kind: "last_admin", organization: OWN })}
        backHref="/workspace"
      />,
    );
    expect(screen.getByText(/You are the last admin of ghopper/)).toBeDefined();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Accept" }).disabled).toBe(true);
    expect(screen.getByRole("link", { name: "Members" }).getAttribute("href")).toBe(
      "/settings/members",
    );
  });

  it.each(Object.keys(REFUSALS) as (keyof typeof REFUSALS)[])(
    "keeps a %s refusal next to Accept and reads the page again",
    async (code) => {
      const [status, message] = REFUSALS[code];
      api.clientSend.mockRejectedValue(new ApiError(status, code, message));
      const { container } = render(
        <InvitationReviewForm
          review={review({ kind: "leave", organization: OWN })}
          backHref="/workspace"
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Accept" }));
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toBe(message);
      expect(container.querySelector("form")?.contains(alert)).toBe(true);
      expect(router.refresh).toHaveBeenCalledOnce();
      expect(router.replace).not.toHaveBeenCalled();
    },
  );

  it("keeps the message and offers only the way back once the invitation is gone", async () => {
    api.clientSend.mockRejectedValue(
      new ApiError(404, "no_invitation", "There is no such invitation."),
    );
    render(<InvitationReviewForm review={review({ kind: "join" })} backHref="/workspace" />);
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    expect((await screen.findByRole("alert")).textContent).toBe("There is no such invitation.");
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    const back = screen.getByRole("link", { name: "Back" });
    expect(back.getAttribute("href")).toBe("/workspace");
    expect(document.activeElement).toBe(back);
    expect(router.refresh).not.toHaveBeenCalled();
  });
});
