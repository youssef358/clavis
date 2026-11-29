import { memberList, type MemberList } from "@clavis/shared";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MembersSettings } from "@/components/settings/members-settings";
import { ApiError, unreachableApiError } from "@/lib/api/errors";
import {
  initialsOf,
  invitationApiPath,
  memberApiPath,
  membersPath,
  organizationSettingsPath,
} from "@/lib/members";

// The settings write through the web-app's client; the fake answers as api-service's member
// routes do. Every change reads the page again (router.refresh).
const api = vi.hoisted(() => ({ clientSend: vi.fn() }));
vi.mock("@/lib/api/client", () => api);
const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const ORG = "org_b";
/** Settings › Members as an admin sees it: Ada (you), Charles, and a pending invitation. */
const ADMIN_VIEW: MemberList = memberList.parse({
  members: [
    {
      userId: "user_ada",
      name: "Ada Lovelace",
      githubLogin: "ada",
      role: "admin",
      joinedAt: "2026-11-01T10:00:00.000Z",
      you: true,
    },
    {
      userId: "user_charles",
      name: "Charles Babbage",
      githubLogin: "cbabbage",
      role: "member",
      joinedAt: "2026-11-02T10:00:00.000Z",
      you: false,
    },
  ],
  invitations: [
    {
      id: "5f0c2a8e-7d1b-4c3a-9e8f-1a2b3c4d5e6f",
      githubLogin: "ghopper",
      role: "member",
      inviterName: "Ada Lovelace",
      createdAt: "2026-11-21T10:00:00.000Z",
      expiresAt: "2026-11-28T10:00:00.000Z",
    },
  ],
  canManage: true,
});
/** The same Organization as a member sees it: the list alone. */
const MEMBER_VIEW: MemberList = {
  members: ADMIN_VIEW.members.map((member) => ({
    ...member,
    you: member.userId === "user_charles",
  })),
  invitations: null,
  canManage: false,
};

function memberRow(name: string): HTMLElement {
  const row = screen.getByText(name).closest("li");
  if (!row) throw new Error(`no row for ${name}`);
  return row;
}

/** Opens a member's role menu the way a keyboard does, then chooses one of its items. */
async function chooseRole(name: string, current: string, role: "Admin" | "Member") {
  const trigger = screen.getByRole("button", { name: `Role of ${name}: ${current}` });
  fireEvent.keyDown(trigger, { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitemradio", { name: role }));
}

beforeEach(() => {
  vi.clearAllMocks();
  api.clientSend.mockResolvedValue(undefined);
});

describe("MembersSettings, as an admin sees it", () => {
  it("lists the members with their GitHub usernames and roles, the reader marked", () => {
    render(<MembersSettings orgId={ORG} list={ADMIN_VIEW} />);
    expect(screen.getByRole("heading", { level: 2, name: "Members (2)" })).toBeDefined();
    const ada = memberRow("Ada Lovelace");
    expect(ada.textContent).toContain("@ada · you");
    // The reader's own role is text: stepping down is not offered from their own row.
    expect(within(ada).getByText("Admin")).toBeDefined();
    expect(within(ada).queryByRole("button")).toBeNull();
    const charles = memberRow("Charles Babbage");
    expect(
      within(charles).getByRole("button", { name: "Role of Charles Babbage: Member" }),
    ).toBeDefined();
    const remove = within(charles).getByRole("button", { name: "Remove" });
    // The first step is told apart by whom it removes.
    expect(remove.getAttribute("aria-describedby")).toBe(
      within(charles).getByText("Charles Babbage").id,
    );
  });

  it("lists the pending invitations: who invited, when it expires, and Cancel", () => {
    render(<MembersSettings orgId={ORG} list={ADMIN_VIEW} />);
    const pending = screen.getByRole("region", { name: "Pending invitations" });
    expect(pending.textContent).toContain("@ghopper");
    expect(pending.textContent).toContain(
      "Invited by Ada Lovelace on 21 Nov 2026 · expires 28 Nov 2026",
    );
    expect(
      within(pending).getByRole("button", { name: "Cancel the invitation of @ghopper" }),
    ).toBeDefined();
  });

  it("hides the invitations' section when none is pending", () => {
    render(<MembersSettings orgId={ORG} list={{ ...ADMIN_VIEW, invitations: [] }} />);
    expect(screen.queryByRole("region", { name: "Pending invitations" })).toBeNull();
    expect(screen.getByRole("region", { name: "Invite someone" })).toBeDefined();
  });

  it("lists a member without a GitHub username by name alone", () => {
    const [ada, charles] = ADMIN_VIEW.members;
    render(
      <MembersSettings
        orgId={ORG}
        list={{ ...ADMIN_VIEW, members: [ada!, { ...charles!, githubLogin: null }] }}
      />,
    );
    expect(memberRow("Charles Babbage").textContent).not.toContain("@");
    expect(memberRow("Ada Lovelace").textContent).toContain("@ada · you");
  });

  it("invites a GitHub username with a role, the @ left out, then reads the page again", async () => {
    render(<MembersSettings orgId={ORG} list={ADMIN_VIEW} />);
    const form = screen.getByRole("region", { name: "Invite someone" });
    expect(form.textContent).toContain(
      "They see the invitation when they sign in to Clavis; tell them yourself, Clavis sends no message. It expires after 7 days.",
    );
    fireEvent.change(within(form).getByLabelText("GitHub username"), {
      target: { value: "  @ghopper " },
    });
    fireEvent.change(within(form).getByRole("combobox", { name: "Role" }), {
      target: { value: "admin" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Invite" }));

    await waitFor(() =>
      expect(api.clientSend).toHaveBeenCalledWith("POST", "/api/orgs/org_b/invitations", {
        githubLogin: "ghopper",
        role: "admin",
      }),
    );
    expect(await screen.findByText("Invited @ghopper.")).toBeDefined();
    expect(router.refresh).toHaveBeenCalledOnce();
  });

  it("sends one invitation while one is under way, Invite keeping the focus, dimmed", async () => {
    let settle: () => void = () => undefined;
    api.clientSend.mockReturnValue(new Promise<void>((resolve) => (settle = resolve)));
    render(<MembersSettings orgId={ORG} list={ADMIN_VIEW} />);
    const form = screen.getByRole("region", { name: "Invite someone" });
    fireEvent.change(within(form).getByLabelText("GitHub username"), {
      target: { value: "ghopper" },
    });
    const invite = within(form).getByRole("button", { name: "Invite" });
    invite.focus();
    fireEvent.click(invite);
    await waitFor(() => expect(invite.getAttribute("aria-disabled")).toBe("true"));
    expect(invite.hasAttribute("disabled")).toBe(false);
    expect(document.activeElement).toBe(invite);

    // A second click, and Enter in the field, while the first invitation is under way.
    fireEvent.click(invite);
    const element = invite.closest("form");
    if (!element) throw new Error("Invite is outside its form");
    fireEvent.submit(element);
    expect(api.clientSend).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(invite);

    settle();
    expect(await screen.findByText("Invited @ghopper.")).toBeDefined();
    expect(invite.hasAttribute("aria-disabled")).toBe(false);
  });

  it("refuses a username GitHub would not have, before any request", () => {
    render(<MembersSettings orgId={ORG} list={ADMIN_VIEW} />);
    const form = screen.getByRole("region", { name: "Invite someone" });
    fireEvent.change(within(form).getByLabelText("GitHub username"), {
      target: { value: "not a login" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Invite" }));
    const alert = within(form).getByRole("alert");
    expect(alert.textContent).toBe("Enter a GitHub username: letters, digits and single hyphens.");
    expect(api.clientSend).not.toHaveBeenCalled();
    const field = within(form).getByLabelText<HTMLInputElement>("GitHub username");
    expect(document.activeElement).toBe(field);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(field.getAttribute("aria-describedby")).toContain(alert.id);
  });

  it("says api-service's refusal, in its words, and keeps what was typed", async () => {
    api.clientSend.mockRejectedValue(
      new ApiError(404, "unknown_github_user", "GitHub has no account by that username."),
    );
    render(<MembersSettings orgId={ORG} list={ADMIN_VIEW} />);
    const form = screen.getByRole("region", { name: "Invite someone" });
    const field = within(form).getByLabelText<HTMLInputElement>("GitHub username");
    fireEvent.change(field, { target: { value: "nobody" } });
    fireEvent.click(within(form).getByRole("button", { name: "Invite" }));
    expect((await within(form).findByRole("alert")).textContent).toBe(
      "GitHub has no account by that username.",
    );
    expect(field.value).toBe("nobody");
    expect(field.getAttribute("aria-invalid")).toBe("true");
  });

  it("says a network failure in the client's words, and anything else as a fallback", async () => {
    api.clientSend.mockRejectedValueOnce(unreachableApiError(new Error("down")));
    render(<MembersSettings orgId={ORG} list={ADMIN_VIEW} />);
    const form = screen.getByRole("region", { name: "Invite someone" });
    fireEvent.change(within(form).getByLabelText("GitHub username"), { target: { value: "ada" } });
    fireEvent.click(within(form).getByRole("button", { name: "Invite" }));
    expect((await within(form).findByRole("alert")).textContent).toBe(
      "Clavis cannot reach its API right now. Try again in a moment.",
    );
    api.clientSend.mockRejectedValueOnce(new TypeError("boom"));
    fireEvent.click(within(form).getByRole("button", { name: "Invite" }));
    await waitFor(() =>
      expect(within(form).getByRole("alert").textContent).toBe("Inviting failed. Try again."),
    );
  });

  it("changes a member's role", async () => {
    render(<MembersSettings orgId={ORG} list={ADMIN_VIEW} />);
    await chooseRole("Charles Babbage", "Member", "Admin");
    await waitFor(() =>
      expect(api.clientSend).toHaveBeenCalledWith("PATCH", memberApiPath(ORG, "user_charles"), {
        role: "admin",
      }),
    );
    expect(await screen.findByText("Charles Babbage is now an admin.")).toBeDefined();
  });

  it("writes nothing while the menu is only moved through, and only when an item is chosen", async () => {
    render(<MembersSettings orgId={ORG} list={ADMIN_VIEW} />);
    const trigger = screen.getByRole("button", { name: "Role of Charles Babbage: Member" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    const admin = await screen.findByRole("menuitemradio", { name: "Admin" });
    fireEvent.keyDown(admin, { key: "ArrowDown" });
    fireEvent.keyDown(admin, { key: "ArrowUp" });
    expect(api.clientSend).not.toHaveBeenCalled();
    fireEvent.click(admin);
    await waitFor(() => expect(api.clientSend).toHaveBeenCalledOnce());
  });

  it("shows the chosen role and keeps focus on the menu while the change is in flight", async () => {
    let settle: () => void = () => undefined;
    api.clientSend.mockReturnValue(new Promise<void>((resolve) => (settle = resolve)));
    render(<MembersSettings orgId={ORG} list={ADMIN_VIEW} />);
    const trigger = screen.getByRole("button", { name: "Role of Charles Babbage: Member" });
    trigger.focus();
    await chooseRole("Charles Babbage", "Member", "Admin");
    const shown = await screen.findByRole("button", { name: "Role of Charles Babbage: Admin" });
    expect(shown.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(shown);
    settle();
    expect(await screen.findByText("Charles Babbage is now an admin.")).toBeDefined();
  });

  it("says a demotion as becoming a member", async () => {
    const [ada, charles] = ADMIN_VIEW.members;
    render(
      <MembersSettings
        orgId={ORG}
        list={{ ...ADMIN_VIEW, members: [ada!, { ...charles!, role: "admin" }] }}
      />,
    );
    await chooseRole("Charles Babbage", "Admin", "Member");
    expect(await screen.findByText("Charles Babbage is now a member.")).toBeDefined();
  });

  it("removes a member after a second click that names them", async () => {
    render(<MembersSettings orgId={ORG} list={ADMIN_VIEW} />);
    const charles = memberRow("Charles Babbage");
    fireEvent.click(within(charles).getByRole("button", { name: "Remove" }));
    expect(api.clientSend).not.toHaveBeenCalled();
    const confirm = within(charles).getByRole("button", { name: "Remove Charles Babbage" });
    expect(document.activeElement).toBe(confirm);
    // The visible words keep their spaces, so the name heard is the label seen.
    expect(confirm.textContent).toBe("Remove Charles Babbage");
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(api.clientSend).toHaveBeenCalledWith("DELETE", memberApiPath(ORG, "user_charles")),
    );
    expect(await screen.findByText("Charles Babbage was removed.")).toBeDefined();
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Members (2)" }));
  });

  it("ignores the second click of a double-click on Remove, which lands on the confirmation", () => {
    render(<MembersSettings orgId={ORG} list={ADMIN_VIEW} />);
    const charles = memberRow("Charles Babbage");
    fireEvent.click(within(charles).getByRole("button", { name: "Remove" }));
    fireEvent.click(within(charles).getByRole("button", { name: "Remove Charles Babbage" }), {
      detail: 2,
    });
    expect(api.clientSend).not.toHaveBeenCalled();
  });

  it("backs out of a removal with Keep, focus returning to Remove", () => {
    render(<MembersSettings orgId={ORG} list={ADMIN_VIEW} />);
    const charles = memberRow("Charles Babbage");
    fireEvent.click(within(charles).getByRole("button", { name: "Remove" }));
    fireEvent.click(within(charles).getByRole("button", { name: "Keep" }));
    expect(within(charles).queryByRole("button", { name: "Remove Charles Babbage" })).toBeNull();
    expect(document.activeElement).toBe(within(charles).getByRole("button", { name: "Remove" }));
    expect(api.clientSend).not.toHaveBeenCalled();
  });

  it("says a refusal in the row it concerns, then above the list once the row is gone", async () => {
    api.clientSend.mockRejectedValue(
      new ApiError(404, "not_member", "This Organization has no such member."),
    );
    const { rerender } = render(<MembersSettings orgId={ORG} list={ADMIN_VIEW} />);
    await chooseRole("Charles Babbage", "Member", "Admin");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("This Organization has no such member.");
    expect(alert.closest("li")).toBe(memberRow("Charles Babbage"));
    expect(router.refresh).toHaveBeenCalledOnce();
    // api-service now answers without Charles: the words stay, above the list.
    rerender(
      <MembersSettings
        orgId={ORG}
        list={{ ...ADMIN_VIEW, members: ADMIN_VIEW.members.slice(0, 1) }}
      />,
    );
    const stay = screen.getByRole("alert");
    expect(stay.textContent).toBe("This Organization has no such member.");
    expect(stay.closest("li")).toBeNull();
    expect(screen.queryByText("Charles Babbage")).toBeNull();
  });

  it("does not read the page again after a refusal that leaves it current", async () => {
    api.clientSend.mockRejectedValue(unreachableApiError(new Error("down")));
    render(<MembersSettings orgId={ORG} list={ADMIN_VIEW} />);
    await chooseRole("Charles Babbage", "Member", "Admin");
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Clavis cannot reach its API right now. Try again in a moment.",
    );
    expect(router.refresh).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Role of Charles Babbage: Member" })).toBeDefined();
  });

  it("does nothing when the role chosen is the one the member has", async () => {
    render(<MembersSettings orgId={ORG} list={ADMIN_VIEW} />);
    await chooseRole("Charles Babbage", "Member", "Member");
    expect(api.clientSend).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")?.textContent).toBe("");
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("shows the server's role again once it changes, whatever was chosen before", async () => {
    const [ada, charles] = ADMIN_VIEW.members;
    const listWith = (role: "admin" | "member"): MemberList => ({
      ...ADMIN_VIEW,
      members: [ada!, { ...charles!, role }],
    });
    const { rerender } = render(<MembersSettings orgId={ORG} list={listWith("member")} />);
    await chooseRole("Charles Babbage", "Member", "Admin");
    await screen.findByText("Charles Babbage is now an admin.");
    rerender(<MembersSettings orgId={ORG} list={listWith("admin")} />);
    // Another admin demotes Charles; the page reads again.
    rerender(<MembersSettings orgId={ORG} list={listWith("member")} />);
    expect(screen.getByRole("button", { name: "Role of Charles Babbage: Member" })).toBeDefined();
  });

  it("shows one message at a time: a later success clears an earlier refusal", async () => {
    api.clientSend.mockRejectedValueOnce(
      new ApiError(404, "unknown_github_user", "GitHub has no account by that username."),
    );
    render(<MembersSettings orgId={ORG} list={ADMIN_VIEW} />);
    const form = screen.getByRole("region", { name: "Invite someone" });
    fireEvent.change(within(form).getByLabelText("GitHub username"), {
      target: { value: "nobody" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Invite" }));
    await within(form).findByRole("alert");
    await chooseRole("Charles Babbage", "Member", "Admin");
    expect(await screen.findByText("Charles Babbage is now an admin.")).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("cancels a pending invitation", async () => {
    render(<MembersSettings orgId={ORG} list={ADMIN_VIEW} />);
    fireEvent.click(screen.getByRole("button", { name: "Cancel the invitation of @ghopper" }));
    await waitFor(() =>
      expect(api.clientSend).toHaveBeenCalledWith(
        "DELETE",
        invitationApiPath(ORG, "5f0c2a8e-7d1b-4c3a-9e8f-1a2b3c4d5e6f"),
      ),
    );
    expect(await screen.findByText("The invitation of @ghopper was cancelled.")).toBeDefined();
  });

  it("says a refused Cancel in the invitation's row, then above the list once it is gone", async () => {
    api.clientSend.mockRejectedValue(
      new ApiError(404, "no_invitation", "There is no such invitation."),
    );
    const { rerender } = render(<MembersSettings orgId={ORG} list={ADMIN_VIEW} />);
    fireEvent.click(screen.getByRole("button", { name: "Cancel the invitation of @ghopper" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("There is no such invitation.");
    expect(alert.closest("li")?.textContent).toContain("@ghopper");
    expect(router.refresh).toHaveBeenCalledOnce();
    rerender(<MembersSettings orgId={ORG} list={{ ...ADMIN_VIEW, invitations: [] }} />);
    expect(screen.getByRole("alert").textContent).toBe("There is no such invitation.");
  });

  it("says a refused invitation above the list once the reader is no longer an admin", async () => {
    api.clientSend.mockRejectedValue(
      new ApiError(403, "forbidden_role", "Only an admin of this Organization can do this."),
    );
    const { rerender } = render(<MembersSettings orgId={ORG} list={ADMIN_VIEW} />);
    const form = screen.getByRole("region", { name: "Invite someone" });
    fireEvent.change(within(form).getByLabelText("GitHub username"), { target: { value: "ada" } });
    fireEvent.click(within(form).getByRole("button", { name: "Invite" }));
    await within(form).findByRole("alert");
    expect(router.refresh).toHaveBeenCalledOnce();
    rerender(<MembersSettings orgId={ORG} list={MEMBER_VIEW} />);
    expect(screen.queryByRole("region", { name: "Invite someone" })).toBeNull();
    expect(screen.getByRole("alert").textContent).toBe(
      "Only an admin of this Organization can do this.",
    );
  });

  it("sends the reader home once they no longer belong to the Organization", async () => {
    // orgContext's refusal: another admin removed the reader, or deleted the Organization.
    api.clientSend.mockRejectedValue(new ApiError(403, "forbidden"));
    render(<MembersSettings orgId={ORG} list={ADMIN_VIEW} />);
    await chooseRole("Charles Babbage", "Member", "Admin");
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/"));
    expect(router.refresh).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("marks the username invalid only for a refusal about the username", async () => {
    api.clientSend.mockRejectedValue(
      new ApiError(
        503,
        "github_busy",
        "GitHub is not answering right now. Try again in a few minutes.",
      ),
    );
    render(<MembersSettings orgId={ORG} list={ADMIN_VIEW} />);
    const form = screen.getByRole("region", { name: "Invite someone" });
    const field = within(form).getByLabelText<HTMLInputElement>("GitHub username");
    fireEvent.change(field, { target: { value: "ada" } });
    fireEvent.click(within(form).getByRole("button", { name: "Invite" }));
    expect((await within(form).findByRole("alert")).textContent).toBe(
      "GitHub is not answering right now. Try again in a few minutes.",
    );
    expect(field.getAttribute("aria-invalid")).toBeNull();
  });
});

describe("MembersSettings, as a member sees it", () => {
  it("shows the list alone: no form, no role menu, no Remove, no invitations", () => {
    render(<MembersSettings orgId={ORG} list={MEMBER_VIEW} />);
    expect(screen.queryByRole("region", { name: "Invite someone" })).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Role of/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Pending invitations" })).toBeNull();
    expect(memberRow("Charles Babbage").textContent).toContain("@cbabbage · you");
    expect(within(memberRow("Ada Lovelace")).getByText("Admin")).toBeDefined();
  });
});

describe("lib/members", () => {
  it("makes two letters of a name, or of a username", () => {
    expect(initialsOf("Ada Lovelace")).toBe("AL");
    expect(initialsOf("ghopper")).toBe("GH");
    expect(initialsOf("grace-hopper")).toBe("GH");
    expect(initialsOf(" ")).toBe("?");
  });

  it("names the Members and Organization pages under Settings", () => {
    expect(membersPath()).toBe("/settings/members");
    expect(organizationSettingsPath()).toBe("/settings/organization");
    expect(memberApiPath("org_b", "user/x")).toBe("/api/orgs/org_b/members/user%2Fx");
    expect(invitationApiPath("org_b", "a/b")).toBe("/api/orgs/org_b/invitations/a%2Fb");
  });
});
