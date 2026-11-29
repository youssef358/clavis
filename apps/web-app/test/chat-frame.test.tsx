import { CHAT_SESSION_LIST_MAX, chatSessionList, type ChatSessionSummary } from "@clavis/shared";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatFrame, RAIL_FIRST_PAGE, useChatFrame } from "@/components/chat/chat-frame";
import { ChatSession } from "@/components/chat/chat-session";
import {
  FULL_NAME,
  PINNED_SHA,
  REPO_ID,
  REVISION_IDS,
  SESSION_IDS,
  detail,
  summary,
} from "./helpers/chat";
import { urlOf } from "./helpers/next";
import { ORG_ID, renderWithSwr } from "./helpers/workspace";
import { SWRConfig } from "swr";

// The rail reads the member's chats from a fake chat service behind fetch, page by page, as the
// browser does through the web-app's rewrite. The open chat comes from the address's params.

const params = vi.hoisted((): { current: Record<string, string> } => ({ current: {} }));
const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useParams: () => params.current,
  useRouter: () => router,
}));

const SESSIONS = `/api/orgs/org_a/repos/${REPO_ID}/chat/sessions`;
const SHARED = `/api/orgs/org_a/repos/${REPO_ID}/chat/shared`;
const CURRENT = { revisionId: REVISION_IDS.pinned, commitSha: PINNED_SHA };

const fetchMock = vi.fn<typeof fetch>();

/** `count` titled chats, newest activity first, a minute apart. */
function chats(count: number, from = 0): ChatSessionSummary[] {
  return Array.from({ length: count }, (_, index) =>
    summary({
      sessionId: `5f0c1d2e-3a4b-4c5d-8e6f-${String(from + index).padStart(12, "0")}`,
      title: `Question ${from + index + 1}`,
      lastMessageAt: new Date(
        Date.UTC(2026, 10, 20, 12, 0) - (from + index) * 60_000,
      ).toISOString(),
    }),
  );
}

/**
 * The chat service's list in pages: `limit` chats after the cursor, which is the index of the
 * next one here; the list ends after `all`.
 */
function serveList(
  all: ChatSessionSummary[],
  current: typeof CURRENT | null = CURRENT,
  shared: ChatSessionSummary[] = [],
) {
  fetchMock.mockImplementation((input) => {
    const url = new URL(urlOf(input), "http://localhost:3000");
    // The chats others shared, in one page.
    if (url.pathname === SHARED) {
      return Promise.resolve(
        Response.json(chatSessionList.parse({ sessions: shared, current, nextCursor: null })),
      );
    }
    if (url.pathname !== SESSIONS) {
      return Promise.resolve(Response.json({ error: "not_found" }, { status: 404 }));
    }
    const limit = Number(url.searchParams.get("limit") ?? CHAT_SESSION_LIST_MAX);
    const from = Number(url.searchParams.get("cursor") ?? 0);
    const page = all.slice(from, from + limit);
    const next = from + limit < all.length ? String(from + limit) : null;
    return Promise.resolve(
      Response.json(chatSessionList.parse({ sessions: page, current, nextCursor: next })),
    );
  });
}

/** The pages of the member's own list the rail asked for, as `limit` and `cursor`. */
function asked(): Array<[string | null, string | null]> {
  return fetchMock.mock.calls
    .map(([input]) => new URL(urlOf(input), "http://localhost:3000"))
    .filter((url) => url.pathname === SESSIONS)
    .map((url) => [url.searchParams.get("limit"), url.searchParams.get("cursor")]);
}

function renderFrame(child: React.ReactNode = <p>The chat</p>) {
  return renderWithSwr(
    <ChatFrame orgId={ORG_ID} repoId={REPO_ID} fullName={FULL_NAME}>
      {child}
    </ChatFrame>,
  );
}

/** What `renderWithSwr` wraps a page in, for a `rerender` that keeps the frame mounted. */
function withSwr(ui: React.ReactNode) {
  return <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{ui}</SWRConfig>;
}

/** The rail beside the chat: the column, or the sheet once it is open. */
function rail(): HTMLElement {
  return screen.getAllByRole("navigation", { name: "Chats" })[0]!;
}

/** The chats the rail lists, by their titles. */
async function listed(): Promise<string[]> {
  const list = await within(rail()).findByRole("list", { name: "Your chats" });
  return within(list)
    .getAllByRole("link")
    .map((link) => link.querySelector("span")?.textContent ?? "");
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  params.current = { orgId: ORG_ID, repoId: REPO_ID };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ChatFrame", () => {
  it("puts the rail beside the chat, as tall as the window under the header", async () => {
    serveList(chats(2));
    const { container } = renderFrame();
    const frame = container.querySelector("[data-pane=full]");
    expect(frame?.className).toContain("h-[calc(100dvh-var(--org-header-height))]");
    expect(frame?.className).toContain("lg:grid-cols-[17rem_minmax(0,1fr)]");
    expect(within(frame as HTMLElement).getByText("The chat")).toBeDefined();
    // The rail is a column of its own from 1,024 px only.
    expect(rail().className).toContain("hidden");
    expect(rail().className).toContain("lg:block");

    expect(within(rail()).getByText(FULL_NAME)).toBeDefined();
    expect(within(rail()).getByRole("link", { name: "Read the wiki" }).getAttribute("href")).toBe(
      `/repos/${FULL_NAME}/wiki`,
    );
    // New chat is an outline button: the page's oxblood is Send.
    const newChat = within(rail()).getByRole("button", { name: "New chat" });
    expect(newChat.getAttribute("data-variant")).toBe("outline");
    expect(await listed()).toEqual(["Question 1", "Question 2"]);
  });

  it("lists the member's chats newest first: title, day, Closed or Stale, the open one current", async () => {
    params.current = { orgId: ORG_ID, repoId: REPO_ID, sessionId: SESSION_IDS.routing };
    serveList([
      summary({ sessionId: SESSION_IDS.routing, lastMessageAt: "2026-11-14T09:00:00.000Z" }),
      summary({
        sessionId: SESSION_IDS.closed,
        title: "What did the old wiki say?",
        lastMessageAt: "2026-11-12T09:00:00.000Z",
        closed: true,
      }),
      summary({
        sessionId: SESSION_IDS.started,
        title: "Where are widgets stored?",
        lastMessageAt: "2026-11-11T09:00:00.000Z",
        stale: true,
      }),
    ]);
    renderFrame();
    const list = await within(rail()).findByRole("list", { name: "Your chats" });
    const [open, closed, stale] = within(list).getAllByRole("link");
    expect(open?.textContent).toBe("How are routes matched?14 Nov 2026");
    expect(open?.getAttribute("aria-current")).toBe("page");
    expect(open?.getAttribute("href")).toBe(`/repos/${FULL_NAME}/chat/${SESSION_IDS.routing}`);
    expect(closed?.textContent).toBe("What did the old wiki say?12 Nov 2026Closed");
    expect(closed?.hasAttribute("aria-current")).toBe(false);
    expect(stale?.textContent).toBe("Where are widgets stored?11 Nov 2026Stale");
  });

  it("leaves out a chat with no question yet, except the open one", async () => {
    params.current = { orgId: ORG_ID, repoId: REPO_ID, sessionId: SESSION_IDS.started };
    serveList([
      summary({ sessionId: SESSION_IDS.started, title: null }),
      summary({ sessionId: SESSION_IDS.untitled, title: null }),
      summary({ sessionId: SESSION_IDS.routing }),
    ]);
    renderFrame();
    expect(await listed()).toEqual(["New chat", "How are routes matched?"]);
  });

  it("shows the first chats, then more on asking, and moves the focus to the first it adds", async () => {
    serveList(chats(RAIL_FIRST_PAGE + CHAT_SESSION_LIST_MAX + 1));
    renderFrame();
    expect(await listed()).toHaveLength(RAIL_FIRST_PAGE);

    fireEvent.click(within(rail()).getByRole("button", { name: "Show more" }));
    await waitFor(async () =>
      expect(await listed()).toHaveLength(RAIL_FIRST_PAGE + CHAT_SESSION_LIST_MAX),
    );
    await waitFor(() =>
      expect(document.activeElement?.textContent).toContain(`Question ${RAIL_FIRST_PAGE + 1}`),
    );

    fireEvent.click(within(rail()).getByRole("button", { name: "Show more" }));
    await waitFor(async () =>
      expect(await listed()).toHaveLength(RAIL_FIRST_PAGE + CHAT_SESSION_LIST_MAX + 1),
    );
    expect(within(rail()).queryByRole("button", { name: "Show more" })).toBeNull();
    // The first read is the first page; each "Show more" reads the next page with its cursor
    // (and the first page again, which is how a list stays current).
    const reads = asked();
    expect(reads[0]).toEqual(["20", null]);
    expect(reads.filter(([, cursor]) => cursor !== null)).toEqual([
      ["50", "20"],
      ["50", "70"],
    ]);
  });

  it("does not say there are no chats while a page of untitled ones may be followed by more", async () => {
    serveList(
      Array.from({ length: RAIL_FIRST_PAGE + 1 }, (_, index) =>
        summary({
          sessionId: `5f0c1d2e-3a4b-4c5d-8e6f-${String(index).padStart(12, "0")}`,
          title: null,
        }),
      ),
    );
    renderFrame();
    await within(rail()).findByRole("button", { name: "Show more" });
    expect(within(rail()).queryByText("No chats yet.")).toBeNull();
  });

  it("does not move the focus to a chat that shows up after a page that added none", async () => {
    serveList(chats(RAIL_FIRST_PAGE + CHAT_SESSION_LIST_MAX + 1));
    const serveGet = fetchMock.getMockImplementation()!;
    let titled = false;
    // The chats after the first page have no question yet, until `titled`.
    fetchMock.mockImplementation(async (input, init) => {
      const page = chatSessionList.parse(await (await serveGet(input, init)).json());
      const later = new URL(urlOf(input), "http://localhost:3000").searchParams.has("cursor");
      return Response.json({
        ...page,
        sessions: page.sessions.map((session) =>
          later && !titled ? { ...session, title: null } : session,
        ),
      });
    });
    function Refresh() {
      const { refreshRail } = useChatFrame();
      return (
        <button type="button" onClick={refreshRail}>
          Refresh the rail
        </button>
      );
    }
    renderFrame(<Refresh />);
    expect(await listed()).toHaveLength(RAIL_FIRST_PAGE);

    const more = within(rail()).getByRole("button", { name: "Show more" });
    more.focus();
    fireEvent.click(more);
    await waitFor(() => expect(asked().some(([, cursor]) => cursor !== null)).toBe(true));
    await waitFor(() =>
      expect(
        within(rail()).getByRole("button", { name: "Show more" }).hasAttribute("disabled"),
      ).toBe(false),
    );
    expect(await listed()).toHaveLength(RAIL_FIRST_PAGE);

    titled = true;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh the rail" }));
      await Promise.resolve();
    });
    await waitFor(async () =>
      expect(await listed()).toHaveLength(RAIL_FIRST_PAGE + CHAT_SESSION_LIST_MAX),
    );
    expect(document.activeElement?.textContent).not.toContain(`Question ${RAIL_FIRST_PAGE + 1}`);
    expect(document.activeElement).toBe(
      within(rail()).queryByRole("button", { name: "Show more" }),
    );
  });

  it("reads the first page again when the window regains focus", async () => {
    serveList(chats(2));
    // SWR ignores a focus in the seconds after a mount; the test lifts that throttle.
    render(
      <SWRConfig
        value={{ provider: () => new Map(), dedupingInterval: 0, focusThrottleInterval: 0 }}
      >
        <ChatFrame orgId={ORG_ID} repoId={REPO_ID} fullName={FULL_NAME}>
          <p>The chat</p>
        </ChatFrame>
      </SWRConfig>,
    );
    await listed();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const before = asked().length;

    await act(async () => {
      fireEvent.focus(window);
      await Promise.resolve();
    });
    await waitFor(() => expect(asked().length).toBeGreaterThan(before));
    expect(asked().at(-1)).toEqual(["20", null]);
  });

  it("reads the list again when a frame mounts over a cached list", async () => {
    serveList(chats(2));
    const cache = new Map();
    const shared = (
      <SWRConfig value={{ provider: () => cache, dedupingInterval: 0 }}>
        <ChatFrame orgId={ORG_ID} repoId={REPO_ID} fullName={FULL_NAME}>
          <p>The chat</p>
        </ChatFrame>
      </SWRConfig>
    );
    const first = render(shared);
    await listed();
    first.unmount();
    const before = asked().length;

    render(shared);
    // The cached list shows at once, and the read behind it brings the current one.
    expect(await listed()).toEqual(["Question 1", "Question 2"]);
    await waitFor(() => expect(asked().length).toBeGreaterThan(before));
  });

  it("offers no new chat while the repository serves no wiki", async () => {
    serveList([], null);
    renderFrame();
    expect(await within(rail()).findByText("No chats yet.")).toBeDefined();
    expect(within(rail()).getByRole("button", { name: "New chat" }).hasAttribute("disabled")).toBe(
      true,
    );
  });

  it("says why it could not read the chats, in each list", async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        Response.json({ error: "not_in_workspace", message: "Not here." }, { status: 404 }),
      ),
    );
    renderFrame();
    const alerts = await within(rail()).findAllByRole("alert");
    expect(alerts.map((alert) => alert.textContent)).toEqual([
      "This repository is not in the organization's Workspace.",
      "This repository is not in the organization's Workspace.",
    ]);
  });

  it("opens the rail as a sheet from the chat, and reads the chats again when the chat asks", async () => {
    serveList(chats(1));
    function Chat() {
      const { openRail, refreshRail } = useChatFrame();
      return (
        <>
          <button type="button" onClick={() => openRail?.()}>
            Open the rail
          </button>
          <button type="button" onClick={refreshRail}>
            Refresh the rail
          </button>
        </>
      );
    }
    renderFrame(<Chat />);
    await listed();
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Open the rail" }));
    const sheet = await screen.findByRole("dialog", { name: "Chats" });
    expect(within(sheet).getByRole("navigation", { name: "Chats" })).toBeDefined();
    expect(within(sheet).getByRole("link", { name: /^Question 1/ })).toBeDefined();

    const reads = fetchMock.mock.calls.length;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh the rail", hidden: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(reads));
  });

  it("reads the chats again when a new chat starts, so the rail lists it", async () => {
    const started = summary({ sessionId: SESSION_IDS.started, title: null });
    let begun = false;
    serveList(chats(2));
    const serveGet = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => {
      if (init?.method === "POST") {
        begun = true;
        return Promise.resolve(Response.json(started, { status: 201 }));
      }
      if (!begun) return serveGet(input, init);
      serveList([started, ...chats(2)]);
      return fetchMock.getMockImplementation()!(input, init);
    });
    const { rerender } = renderFrame();
    expect(await listed()).toEqual(["Question 1", "Question 2"]);

    fireEvent.click(within(rail()).getByRole("button", { name: "New chat" }));
    await waitFor(() =>
      expect(router.push).toHaveBeenCalledWith(`/repos/${FULL_NAME}/chat/${SESSION_IDS.started}`),
    );
    const methods = fetchMock.mock.calls.map(([, init]) => init?.method ?? "GET");
    expect(methods.lastIndexOf("GET")).toBeGreaterThan(methods.indexOf("POST"));

    params.current = { orgId: ORG_ID, repoId: REPO_ID, sessionId: SESSION_IDS.started };
    rerender(
      withSwr(
        <ChatFrame orgId={ORG_ID} repoId={REPO_ID} fullName={FULL_NAME}>
          <p>The chat</p>
        </ChatFrame>,
      ),
    );
    await waitFor(async () =>
      expect(await listed()).toEqual(["New chat", "Question 1", "Question 2"]),
    );
    const current = within(rail()).getByRole("link", { name: /^New chat/ });
    expect(current.getAttribute("aria-current")).toBe("page");
  });

  it("enables the rail's New chat again once the new chat is open", async () => {
    const started = summary({ sessionId: SESSION_IDS.started, title: null });
    serveList(chats(2));
    const serveGet = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) =>
      init?.method === "POST"
        ? Promise.resolve(Response.json(started, { status: 201 }))
        : serveGet(input, init),
    );
    const { rerender } = renderFrame();
    await listed();

    fireEvent.click(within(rail()).getByRole("button", { name: "New chat" }));
    await waitFor(() => expect(router.push).toHaveBeenCalled());
    expect(within(rail()).getByRole("button", { name: "New chat" }).hasAttribute("disabled")).toBe(
      true,
    );

    params.current = { orgId: ORG_ID, repoId: REPO_ID, sessionId: SESSION_IDS.started };
    rerender(
      withSwr(
        <ChatFrame orgId={ORG_ID} repoId={REPO_ID} fullName={FULL_NAME}>
          <p>The chat</p>
        </ChatFrame>,
      ),
    );
    await waitFor(() =>
      expect(
        within(rail()).getByRole("button", { name: "New chat" }).hasAttribute("disabled"),
      ).toBe(false),
    );
  });

  describe("between chats", () => {
    const TITLES: Record<string, string> = {
      [SESSION_IDS.routing]: "How are routes matched?",
      [SESSION_IDS.closed]: "Where are widgets stored?",
    };

    /** The list as `chats(2)` and each chat's detail, titled by `TITLES`. */
    function serveChats() {
      serveList(chats(2));
      const serveGet = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation((input, init) => {
        const { pathname } = new URL(urlOf(input), "http://localhost:3000");
        const id = pathname.slice(SESSIONS.length + 1);
        if (id === "" || !(id in TITLES)) return serveGet(input, init);
        return Promise.resolve(
          Response.json(detail({ session: summary({ sessionId: id, title: TITLES[id] }) })),
        );
      });
    }

    const chatIn = (sessionId: string) => (
      <ChatFrame orgId={ORG_ID} repoId={REPO_ID} fullName={FULL_NAME}>
        <button type="button">Elsewhere</button>
        <ChatSession
          orgId={ORG_ID}
          repoId={REPO_ID}
          fullName={FULL_NAME}
          sessionId={sessionId}
          organizationName="Acme"
        />
      </ChatFrame>
    );

    /** Opens the first chat, as the first page load does. */
    async function openFirst() {
      serveChats();
      params.current = { orgId: ORG_ID, repoId: REPO_ID, sessionId: SESSION_IDS.routing };
      const view = renderWithSwr(chatIn(SESSION_IDS.routing));
      await screen.findByRole("heading", { level: 1, name: TITLES[SESSION_IDS.routing] });
      return view;
    }

    /** Moves the frame to the second chat, as picking it in the rail does. */
    function openSecond(view: { rerender: (ui: React.ReactNode) => void }) {
      params.current = { orgId: ORG_ID, repoId: REPO_ID, sessionId: SESSION_IDS.closed };
      view.rerender(withSwr(chatIn(SESSION_IDS.closed)));
    }

    it("leaves the focus alone on the first load", async () => {
      await openFirst();
      expect(document.activeElement).toBe(document.body);
    });

    it("gives the new chat's heading the focus when the focus was lost", async () => {
      const view = await openFirst();
      openSecond(view);
      const heading = await screen.findByRole("heading", {
        level: 1,
        name: TITLES[SESSION_IDS.closed],
      });
      await waitFor(() => expect(document.activeElement).toBe(heading));
    });

    it("does not take the focus from an element that has it", async () => {
      const view = await openFirst();
      const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
      elsewhere.focus();
      openSecond(view);
      await screen.findByRole("heading", { level: 1, name: TITLES[SESSION_IDS.closed] });
      expect(document.activeElement).toBe(elsewhere);
    });
  });

  describe("on a phone", () => {
    const OpenRail = () => {
      const { openRail } = useChatFrame();
      return (
        <button type="button" onClick={() => openRail?.()}>
          Open the rail
        </button>
      );
    };
    const frame = () => (
      <ChatFrame orgId={ORG_ID} repoId={REPO_ID} fullName={FULL_NAME}>
        <OpenRail />
      </ChatFrame>
    );

    it("closes the sheet when the open chat changes, and keeps it closed on coming back", async () => {
      serveList(chats(2));
      params.current = { orgId: ORG_ID, repoId: REPO_ID, sessionId: SESSION_IDS.routing };
      const { rerender } = renderWithSwr(frame());
      await listed();
      fireEvent.click(screen.getByRole("button", { name: "Open the rail" }));
      await screen.findByRole("dialog", { name: "Chats" });

      params.current = { orgId: ORG_ID, repoId: REPO_ID, sessionId: SESSION_IDS.closed };
      rerender(withSwr(frame()));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

      params.current = { orgId: ORG_ID, repoId: REPO_ID, sessionId: SESSION_IDS.routing };
      rerender(withSwr(frame()));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("gives the focus back to the button that opened the sheet when it closes", async () => {
      serveList(chats(2));
      renderWithSwr(frame());
      await listed();
      const opener = screen.getByRole("button", { name: "Open the rail" });
      opener.focus();
      fireEvent.click(opener);
      const sheet = await screen.findByRole("dialog", { name: "Chats" });

      fireEvent.keyDown(sheet, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(document.activeElement).toBe(opener);
    });

    it("closes the sheet when a chat in it is picked", async () => {
      serveList(chats(2));
      renderWithSwr(frame());
      await listed();
      fireEvent.click(screen.getByRole("button", { name: "Open the rail" }));
      const sheet = await screen.findByRole("dialog", { name: "Chats" });
      fireEvent.click(await within(sheet).findByRole("link", { name: /^Question 1/ }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });
  });

  it("is inert outside a frame", () => {
    function Probe() {
      const { openRail, refreshRail } = useChatFrame();
      refreshRail();
      return <p>{openRail === null ? "no rail" : "a rail"}</p>;
    }
    renderWithSwr(<Probe />);
    expect(screen.getByText("no rail")).toBeDefined();
  });
});
