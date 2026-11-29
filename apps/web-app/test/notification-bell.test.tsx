import {
  notificationList,
  notificationView,
  type NotificationList,
  type NotificationView,
} from "@clavis/shared";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardHeader } from "@/components/dashboard/header";
import { NotificationBell, bellLabel } from "@/components/dashboard/notification-bell";
import { ApiError } from "@/lib/api/errors";
import { INVITATION } from "./helpers/account";

// The bell reads and writes through the web-app's client; the fake answers as api-service's
// notification routes do, and SWR itself is real.
const api = vi.hoisted(() => ({ clientGet: vi.fn(), clientSend: vi.fn() }));
vi.mock("@/lib/api/client", () => api);

// The header around the bell needs a router and Better Auth's client; neither is used here.
vi.mock("next/navigation", () => ({
  usePathname: () => "/workspace",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/lib/auth-client", () => ({ authClient: { signOut: vi.fn() } }));

const LIST_PATH = "/api/orgs/org_b/notifications?limit=10";
const REPO_A = "6f1c2a4e-1d1b-4c55-9a0e-6a7f1f0f3b21";
const REPO_B = "9d3e8b70-2c4f-4b1a-8e6d-5f2a7c9b0e43";

function notification(
  id: string,
  overrides: { repoId?: string; repoFullName?: string; read?: boolean; failed?: boolean },
): NotificationView {
  const failed = overrides.failed ?? false;
  return notificationView.parse({
    id,
    type: failed ? "generation.failed" : "generation.succeeded",
    payload: {
      repoId: overrides.repoId ?? REPO_A,
      repoFullName: overrides.repoFullName ?? "acme/api",
      revisionId: failed ? null : "rev-1",
      outcome: failed ? "failed" : "published",
      failure: failed
        ? {
            kind: "user_fixable",
            reason: "llm_no_credits",
            message: "The OpenRouter account or key has run out of credits.",
          }
        : null,
    },
    readAt: overrides.read ? "2026-11-08T11:00:00.000Z" : null,
    createdAt: "2026-11-08T10:15:30.000Z",
  });
}

const PUBLISHED = notification("6b8f7a1e-0c2d-4e3f-9a8b-1c2d3e4f5a60", {});
const FAILED = notification("7c9a8b2f-1d3e-4f5a-8b9c-2d3e4f5a6b71", {
  repoId: REPO_B,
  repoFullName: "acme/web",
  failed: true,
});
const OLD = notification("8dab9c3a-2e4f-4a6b-9cad-3e4f5a6b7c82", { read: true });

function list(notifications: NotificationView[], unreadCount: number): NotificationList {
  return notificationList.parse({ notifications, unreadCount, nextCursor: null });
}

/** A cache of its own per test, and no deduping, so each test sees only its own requests. */
function fresh({ children }: { children: ReactNode }) {
  return (
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{children}</SWRConfig>
  );
}

function renderBell() {
  return render(<NotificationBell orgId="org_b" />, { wrapper: fresh });
}

/** Opens the bell's dropdown the way a keyboard user does (jsdom has no pointer events). */
function openMenu(trigger: HTMLElement): HTMLElement {
  fireEvent.keyDown(trigger, { key: "Enter" });
  return screen.getByRole("menu");
}

// A menu item is a Next <Link>: outside a Next app its click would ask jsdom to navigate,
// which it cannot. The tests check where each link points, then stop the browser default.
function stopNavigation(event: MouseEvent) {
  if ((event.target as Element | null)?.closest("a")) event.preventDefault();
}

beforeEach(() => {
  api.clientGet.mockReset();
  api.clientSend.mockReset();
  document.addEventListener("click", stopNavigation);
});

afterEach(() => {
  document.removeEventListener("click", stopNavigation);
  vi.useRealTimers();
});

describe("NotificationBell", () => {
  it("lists the invitations open to the member first, each leading to its review, in the badge", async () => {
    api.clientGet.mockResolvedValue(list([PUBLISHED, OLD], 1));
    render(<NotificationBell orgId="org_b" invitations={[INVITATION]} />, { wrapper: fresh });
    const bell = await screen.findByRole("button", {
      name: "Notifications: 1 invitation, 1 unread",
    });
    expect(bell.textContent).toBe("2");
    const menu = openMenu(bell);
    const [invitation] = within(menu).getAllByRole("menuitem");
    expect(invitation?.textContent).toBe(
      "Charles Babbage invited you to join Acme Widgets Research Laboratory as a member.Expires 28 Nov 2026.",
    );
    expect(invitation?.getAttribute("href")).toBe(`/invitations/${INVITATION.id}`);
    expect(within(menu).getByText("Invitations")).toBeDefined();
  });

  it("names its count in words: invitations, then unread notifications", () => {
    expect(bellLabel(0, 0)).toBe("Notifications");
    expect(bellLabel(0, 3)).toBe("Notifications: 3 unread");
    expect(bellLabel(2, 0)).toBe("Notifications: 2 invitations");
  });

  it("reads the member's newest ten notifications and badges the unread count", async () => {
    api.clientGet.mockResolvedValue(list([PUBLISHED, FAILED, OLD], 2));
    renderBell();
    const bell = await screen.findByRole("button", { name: "Notifications: 2 unread" });
    expect(bell.textContent).toBe("2");
    expect(api.clientGet).toHaveBeenCalledWith(LIST_PATH, notificationList);
  });

  it("shows no badge when everything is read", async () => {
    api.clientGet.mockResolvedValue(list([OLD], 0));
    renderBell();
    await waitFor(() => expect(api.clientGet).toHaveBeenCalledOnce());
    const bell = screen.getByRole("button", { name: "Notifications" });
    expect(bell.textContent).toBe("");
  });

  it("says an unread notification in words, and badges the count in ink", async () => {
    api.clientGet.mockResolvedValue(list([PUBLISHED, OLD], 1));
    renderBell();
    const bell = await screen.findByRole("button", { name: "Notifications: 1 unread" });
    const badge = bell.querySelector("span[aria-hidden]");
    expect(badge?.textContent).toBe("1");
    expect(badge?.classList.contains("bg-foreground")).toBe(true);
    expect(badge?.classList.contains("text-background")).toBe(true);
    expect(badge?.classList.contains("bg-primary")).toBe(false);
    const [unread, read] = within(openMenu(bell)).getAllByRole("menuitem");
    expect(within(unread!).getByText("Unread")).toBeDefined();
    expect(within(read!).queryByText("Unread")).toBeNull();
  });

  it("lists what happened, newest first, each linking to its repository", async () => {
    api.clientGet.mockResolvedValue(list([PUBLISHED, FAILED, OLD], 2));
    renderBell();
    const menu = openMenu(await screen.findByRole("button", { name: "Notifications: 2 unread" }));
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((item) => [item.textContent, item.getAttribute("href")])).toEqual([
      ["The wiki of acme/api was published.Unread · 8 Nov 2026, 10:15 UTC", "/repos/acme/api"],
      [
        "The wiki of acme/web could not be generated. The OpenRouter account or key has " +
          "run out of credits.Unread · 8 Nov 2026, 10:15 UTC",
        "/repos/acme/web",
      ],
      ["The wiki of acme/api was published.8 Nov 2026, 10:15 UTC", "/repos/acme/api"],
      ["Mark all as read", null],
    ]);
  });

  it("marks an unread notification read when it is opened, then reads the list again", async () => {
    api.clientGet
      .mockResolvedValueOnce(list([PUBLISHED, FAILED], 2))
      .mockResolvedValue(list([{ ...PUBLISHED, readAt: "2026-11-08T12:00:00.000Z" }, FAILED], 1));
    api.clientSend.mockResolvedValue(undefined);
    renderBell();
    const menu = openMenu(await screen.findByRole("button", { name: "Notifications: 2 unread" }));
    fireEvent.click(within(menu).getAllByRole("menuitem")[0]!);
    expect(await screen.findByRole("button", { name: "Notifications: 1 unread" })).toBeDefined();
    expect(api.clientSend).toHaveBeenCalledExactlyOnceWith(
      "POST",
      `/api/orgs/org_b/notifications/${PUBLISHED.id}/read`,
    );
    expect(api.clientGet).toHaveBeenCalledTimes(2);
  });

  it("sends nothing when a notification that is already read is opened", async () => {
    api.clientGet.mockResolvedValue(list([OLD], 0));
    renderBell();
    await waitFor(() => expect(api.clientGet).toHaveBeenCalledOnce());
    const menu = openMenu(screen.getByRole("button", { name: "Notifications" }));
    fireEvent.click(within(menu).getByRole("menuitem"));
    expect(api.clientSend).not.toHaveBeenCalled();
  });

  it("marks all read, keeping the list open", async () => {
    api.clientGet.mockResolvedValueOnce(list([PUBLISHED, FAILED], 2)).mockResolvedValue(
      list(
        [PUBLISHED, FAILED].map((n) => ({ ...n, readAt: "2026-11-08T12:00:00.000Z" })),
        0,
      ),
    );
    api.clientSend.mockResolvedValue(undefined);
    renderBell();
    const menu = openMenu(await screen.findByRole("button", { name: "Notifications: 2 unread" }));
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as read" }));
    // While the menu is open Radix hides everything else from assistive technology.
    expect(
      await screen.findByRole("button", { name: "Notifications", hidden: true }),
    ).toBeDefined();
    expect(api.clientSend).toHaveBeenCalledExactlyOnceWith(
      "POST",
      "/api/orgs/org_b/notifications/read-all",
    );
    const stillOpen = screen.getByRole("menu");
    expect(within(stillOpen).queryByText("Unread")).toBeNull();
    expect(within(stillOpen).queryByRole("menuitem", { name: "Mark all as read" })).toBeNull();
  });

  it("says so when marking all read failed, and shows the list as the API holds it", async () => {
    api.clientGet.mockResolvedValue(list([PUBLISHED], 1));
    api.clientSend.mockRejectedValue(new ApiError(503, "http_503"));
    renderBell();
    const menu = openMenu(await screen.findByRole("button", { name: "Notifications: 1 unread" }));
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as read" }));
    expect((await within(menu).findByRole("alert")).textContent).toBe(
      "Clavis could not complete the request. Try again in a moment.",
    );
    expect(api.clientGet).toHaveBeenCalledTimes(2);
    const bell = screen.getByRole("button", { name: "Notifications: 1 unread", hidden: true });

    // The failure belongs to that attempt: the next look at the list starts clean.
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(within(openMenu(bell)).queryByRole("alert")).toBeNull();
  });

  it("says when there is nothing yet", async () => {
    api.clientGet.mockResolvedValue(list([], 0));
    renderBell();
    await waitFor(() => expect(api.clientGet).toHaveBeenCalledOnce());
    const menu = openMenu(screen.getByRole("button", { name: "Notifications" }));
    expect(within(menu).getByText("No notifications yet.")).toBeDefined();
    expect(within(menu).queryAllByRole("menuitem")).toEqual([]);
  });

  it("says why the list could not be read", async () => {
    api.clientGet.mockRejectedValue(
      new ApiError(503, "api_unreachable", "Clavis cannot reach its API right now."),
    );
    renderBell();
    await waitFor(() => expect(api.clientGet).toHaveBeenCalled());
    const menu = openMenu(screen.getByRole("button", { name: "Notifications" }));
    expect((await within(menu).findByRole("alert")).textContent).toBe(
      "Clavis cannot reach its API right now.",
    );
  });

  it("reads the list again every 30 seconds and when the window regains focus", async () => {
    vi.useFakeTimers();
    api.clientGet.mockResolvedValue(list([PUBLISHED], 1));
    renderBell();
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(api.clientGet).toHaveBeenCalledTimes(1);

    await act(() => vi.advanceTimersByTimeAsync(29_000));
    expect(api.clientGet).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(api.clientGet).toHaveBeenCalledTimes(2);

    // SWR ignores a focus within 5 s of the last one, and joins a request still in flight.
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(api.clientGet).toHaveBeenCalledTimes(3);
  });
});

describe("DashboardHeader", () => {
  it("carries the bell for its Organization, left of the user menu", async () => {
    api.clientGet.mockResolvedValue(list([PUBLISHED], 1));
    render(
      <DashboardHeader
        organization={{ id: "org_b", name: "Acme", role: "admin" }}
        user={{ id: "user_1", name: "Ada Lovelace", email: "ada@example.com", image: null }}
      />,
      { wrapper: fresh },
    );
    const bell = await screen.findByRole("button", { name: "Notifications: 1 unread" });
    const account = screen.getByRole("button", { name: "Account: Ada Lovelace" });
    expect(bell.compareDocumentPosition(account) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(api.clientGet).toHaveBeenCalledWith(LIST_PATH, notificationList);
  });
});
