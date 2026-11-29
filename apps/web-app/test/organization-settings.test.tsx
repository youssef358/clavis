import type { OrgInventory } from "@clavis/shared";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OrganizationSettings } from "@/components/settings/organization-settings";
import { ApiError } from "@/lib/api/errors";
import { inventoryLines } from "@/lib/members";

// The settings write through the web-app's client; the fake answers as api-service's
// Organization routes do.
const api = vi.hoisted(() => ({ clientSend: vi.fn() }));
vi.mock("@/lib/api/client", () => api);
const router = vi.hoisted(() => ({ refresh: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const ADMIN = { id: "org_b", name: "Acme", role: "admin" } as const;
const MEMBER = { ...ADMIN, role: "member" } as const;
/** Where the reader lands after leaving or deleting: their new Organization. */
const MOVED = { organization: { id: "org_new", name: "ada", role: "admin" } };
const INVENTORY: OrgInventory = {
  members: 2,
  repositories: 3,
  privateWikis: 1,
  chats: 9,
  llmConfiguration: true,
  githubAccounts: ["acme-inc"],
  generationRuns: 12,
  notifications: 4,
  pendingInvitations: 1,
};

function section(name: string): HTMLElement {
  return screen.getByRole("region", { name });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("OrganizationSettings, as an admin sees it", () => {
  it("renames the Organization, trimmed, and reads the page again", async () => {
    api.clientSend.mockResolvedValue(MOVED);
    render(<OrganizationSettings organization={ADMIN} leave={null} inventory={INVENTORY} />);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "  Acme Widgets " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(api.clientSend).toHaveBeenCalledWith("PATCH", "/api/orgs/org_b", {
        name: "Acme Widgets",
      }),
    );
    expect(await screen.findByText("Saved.")).toBeDefined();
    expect(router.refresh).toHaveBeenCalledOnce();
  });

  it("lists what deleting deletes, and deletes only once the name is typed", async () => {
    api.clientSend.mockResolvedValue(MOVED);
    render(<OrganizationSettings organization={ADMIN} leave={null} inventory={INVENTORY} />);
    const deletion = section("Delete the Organization");
    expect(
      within(deletion)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual([
      "3 repositories in its Workspace (their public wikis stay)",
      "1 private wiki",
      "9 chats",
      "Its LLM Configuration",
      "The GitHub App's link to acme-inc",
      "The record of 12 Generation Runs",
      "4 notifications",
      "1 pending invitation",
    ]);
    const button = within(deletion).getByRole<HTMLButtonElement>("button", {
      name: "Delete the Organization",
    });
    expect(button.disabled).toBe(true);
    fireEvent.change(within(deletion).getByLabelText("Type Acme to confirm"), {
      target: { value: "acme" },
    });
    expect(button.disabled).toBe(true);
    fireEvent.change(within(deletion).getByLabelText("Type Acme to confirm"), {
      target: { value: "Acme" },
    });
    fireEvent.click(button);
    await waitFor(() =>
      expect(api.clientSend).toHaveBeenCalledWith(
        "DELETE",
        "/api/orgs/org_b",
        { confirm: "Acme" },
        expect.anything(),
      ),
    );
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/workspace"));
  });

  it("says why deleting was refused, and stays", async () => {
    api.clientSend.mockRejectedValue(
      new ApiError(
        503,
        "generations_not_stopped",
        "Clavis could not stop this Organization's wiki generations, so nothing was deleted. Some may have been stopped. Try again in a moment.",
      ),
    );
    render(<OrganizationSettings organization={ADMIN} leave={null} inventory={INVENTORY} />);
    const deletion = section("Delete the Organization");
    fireEvent.change(within(deletion).getByLabelText("Type Acme to confirm"), {
      target: { value: "Acme" },
    });
    fireEvent.click(within(deletion).getByRole("button", { name: "Delete the Organization" }));
    expect((await within(deletion).findByRole("alert")).textContent).toContain(
      "could not stop this Organization's wiki generations",
    );
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("tells the last admin to promote someone before leaving", () => {
    render(<OrganizationSettings organization={ADMIN} leave="last_admin" inventory={INVENTORY} />);
    const leave = section("Leave the Organization");
    expect(leave.textContent).toContain(
      "You are its last admin: make another member an admin first, in Members.",
    );
    expect(within(leave).queryByRole("button")).toBeNull();
  });

  it("tells the only member to delete it instead of leaving", () => {
    render(<OrganizationSettings organization={ADMIN} leave="only_member" inventory={INVENTORY} />);
    expect(section("Leave the Organization").textContent).toContain(
      "You are its only member: delete it instead.",
    );
  });
});

describe("OrganizationSettings, as a member sees it", () => {
  it("shows the name as text and offers no deletion", () => {
    render(<OrganizationSettings organization={MEMBER} leave={null} inventory={null} />);
    expect(screen.queryByLabelText("Name")).toBeNull();
    expect(screen.getByText("Acme")).toBeDefined();
    expect(screen.queryByRole("region", { name: "Delete the Organization" })).toBeNull();
  });

  it("leaves after a second click that names the Organization, for a new one of their own", async () => {
    api.clientSend.mockResolvedValue(MOVED);
    render(<OrganizationSettings organization={MEMBER} leave={null} inventory={null} />);
    const leave = section("Leave the Organization");
    expect(leave.textContent).toContain(
      "Your chats here that you have not shared are deleted; the ones you shared stay",
    );
    fireEvent.click(within(leave).getByRole("button", { name: "Leave the Organization" }));
    expect(api.clientSend).not.toHaveBeenCalled();
    fireEvent.click(within(leave).getByRole("button", { name: "Leave Acme" }));
    await waitFor(() =>
      expect(api.clientSend).toHaveBeenCalledWith(
        "POST",
        "/api/orgs/org_b/leave",
        undefined,
        expect.anything(),
      ),
    );
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/workspace"));
  });
});

describe("OrganizationSettings, deliberate and stale", () => {
  it("moves focus to the confirming button and back to the first on Stay", () => {
    render(<OrganizationSettings organization={MEMBER} leave={null} inventory={null} />);
    const leave = section("Leave the Organization");
    fireEvent.click(within(leave).getByRole("button", { name: "Leave the Organization" }));
    const confirm = within(leave).getByRole("button", { name: "Leave Acme" });
    expect(document.activeElement).toBe(confirm);
    // The visible words keep their spaces, so the name heard is the label seen.
    expect(confirm.textContent).toBe("Leave Acme");
    fireEvent.click(within(leave).getByRole("button", { name: "Stay" }));
    expect(document.activeElement).toBe(
      within(leave).getByRole("button", { name: "Leave the Organization" }),
    );
  });

  it("keeps the confirming button focusable, and sends once, while leaving is pending", () => {
    api.clientSend.mockReturnValue(new Promise(() => {}));
    render(<OrganizationSettings organization={MEMBER} leave={null} inventory={null} />);
    const leave = section("Leave the Organization");
    fireEvent.click(within(leave).getByRole("button", { name: "Leave the Organization" }));
    const confirm = within(leave).getByRole<HTMLButtonElement>("button", { name: "Leave Acme" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(api.clientSend).toHaveBeenCalledOnce();
    expect(confirm.disabled).toBe(false);
    expect(confirm.getAttribute("aria-disabled")).toBe("true");
  });

  it("reads the page again on a stale refusal, and keeps saying it above the page", async () => {
    api.clientSend.mockRejectedValue(
      new ApiError(403, "forbidden_role", "Only an admin of this Organization can do this."),
    );
    const { rerender } = render(
      <OrganizationSettings organization={ADMIN} leave={null} inventory={INVENTORY} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Only an admin of this Organization",
    );
    expect(router.refresh).toHaveBeenCalledOnce();
    rerender(<OrganizationSettings organization={MEMBER} leave={null} inventory={null} />);
    expect(screen.getByRole("alert").textContent).toContain("Only an admin of this Organization");
  });
});

describe("OrganizationSettings, refusals", () => {
  it("refuses a blank name, or one with a tab, itself: its sentence, the field focused, no call", () => {
    render(<OrganizationSettings organization={ADMIN} leave={null} inventory={INVENTORY} />);
    const field = screen.getByLabelText("Name");
    fireEvent.change(field, { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("alert").textContent).toBe("Enter a name of 1 to 100 characters.");
    expect(document.activeElement).toBe(field);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    fireEvent.change(field, { target: { value: "Ac\tme" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("alert").textContent).toBe(
      "A name cannot hold a control character, such as a tab.",
    );
    expect(api.clientSend).not.toHaveBeenCalled();
  });

  it("does not fault the name for a failure that is not about it, and shows the saved name", async () => {
    api.clientSend.mockRejectedValueOnce(new ApiError(500, "http_500"));
    render(<OrganizationSettings organization={ADMIN} leave={null} inventory={INVENTORY} />);
    const field = screen.getByLabelText("Name");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("alert");
    expect(field.getAttribute("aria-invalid")).toBeNull();
    api.clientSend.mockResolvedValueOnce(MOVED);
    fireEvent.change(field, { target: { value: "  Acme Widgets " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Saved.");
    expect((field as HTMLInputElement).value).toBe("Acme Widgets");
  });

  it("shows a 409 last_admin in the Leave section and reads the page again", async () => {
    api.clientSend.mockRejectedValue(
      new ApiError(
        409,
        "last_admin",
        "An Organization always keeps an admin: make another member an admin first.",
      ),
    );
    render(<OrganizationSettings organization={ADMIN} leave={null} inventory={INVENTORY} />);
    const leave = section("Leave the Organization");
    fireEvent.click(within(leave).getByRole("button", { name: "Leave the Organization" }));
    fireEvent.click(within(leave).getByRole("button", { name: "Leave Acme" }));
    expect((await within(leave).findByRole("alert")).textContent).toContain(
      "always keeps an admin",
    );
    expect(router.refresh).toHaveBeenCalledOnce();
  });

  it("ignores the second click of a double-click, which lands on Leave {name}", () => {
    render(<OrganizationSettings organization={MEMBER} leave={null} inventory={null} />);
    const leave = section("Leave the Organization");
    fireEvent.click(within(leave).getByRole("button", { name: "Leave the Organization" }));
    fireEvent.click(within(leave).getByRole("button", { name: "Leave Acme" }), { detail: 2 });
    expect(api.clientSend).not.toHaveBeenCalled();
  });

  it("links Members from the last admin's sentence", () => {
    render(<OrganizationSettings organization={ADMIN} leave="last_admin" inventory={INVENTORY} />);
    expect(
      within(section("Leave the Organization"))
        .getByRole("link", { name: "Members" })
        .getAttribute("href"),
    ).toBe("/settings/members");
  });

  it("sends the reader home once they no longer belong to the Organization", async () => {
    // orgContext's refusal: another admin removed the reader, or deleted the Organization.
    api.clientSend.mockRejectedValue(new ApiError(403, "forbidden"));
    render(<OrganizationSettings organization={ADMIN} leave={null} inventory={INVENTORY} />);
    const leave = section("Leave the Organization");
    fireEvent.click(within(leave).getByRole("button", { name: "Leave the Organization" }));
    fireEvent.click(within(leave).getByRole("button", { name: "Leave Acme" }));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/"));
    expect(router.refresh).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("goes to the root when deleting answers with no new Organization", async () => {
    api.clientSend.mockResolvedValue({ organization: null });
    render(<OrganizationSettings organization={ADMIN} leave={null} inventory={INVENTORY} />);
    const deletion = section("Delete the Organization");
    fireEvent.change(within(deletion).getByLabelText("Type Acme to confirm"), {
      target: { value: "Acme" },
    });
    fireEvent.click(within(deletion).getByRole("button", { name: "Delete the Organization" }));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/"));
  });
});

describe("inventoryLines", () => {
  it("leaves out what the Organization holds none of, and says so when it holds nothing", () => {
    const empty: OrgInventory = {
      members: 1,
      repositories: 0,
      privateWikis: 0,
      chats: 0,
      llmConfiguration: false,
      githubAccounts: [],
      generationRuns: 0,
      notifications: 0,
      pendingInvitations: 0,
    };
    expect(inventoryLines(empty)).toEqual(["Nothing but the Organization itself"]);
    expect(inventoryLines({ ...empty, repositories: 1, chats: 1, generationRuns: 1 })).toEqual([
      "1 repository in its Workspace (their public wikis stay)",
      "1 chat",
      "The record of 1 Generation Run",
    ]);
  });
});
