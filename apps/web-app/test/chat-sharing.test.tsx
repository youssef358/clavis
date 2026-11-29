import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatFrame } from "@/components/chat/chat-frame";
import { ChatSession } from "@/components/chat/chat-session";
import { ShareControl } from "@/components/chat/share-control";
import {
  FULL_NAME,
  REPO_ID,
  SESSION_IDS,
  answer,
  detail,
  jsonBody,
  question,
  services,
  sessions,
  summary,
} from "./helpers/chat";
import { urlOf } from "./helpers/next";
import { ORG_ID, renderWithSwr } from "./helpers/workspace";

// Sharing a chat with the Organization, in the browser's components: the author's
// Share control, the rail's second list, and someone else's shared chat, read-only.

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
const params = vi.hoisted(() => ({ sessionId: undefined as string | undefined }));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  useParams: () => params,
  usePathname: () => "/",
}));

const fetchMock = vi.fn<typeof fetch>();
const BASE = `/api/orgs/${ORG_ID}/repos/${REPO_ID}/chat`;
const SESSION = `${BASE}/sessions/${SESSION_IDS.routing}`;
const SHARED_AT = "2026-11-15T10:00:00.000Z";
/** Charles shared his chat; Ada, the reader, did not start it. */
const CHARLES = { name: "Charles Babbage", you: false, former: false };
const MINE = { name: "Ada Lovelace", you: true, former: false };

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  params.sessionId = undefined;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

/** How many requests the test has made for `pathname`. */
function urlsFetched(pathname: string): number {
  return fetchMock.mock.calls.filter(
    ([input]) => new URL(urlOf(input), "http://localhost:3000").pathname === pathname,
  ).length;
}

/** Opens a Radix dropdown the way a keyboard user does (jsdom has no pointer events). */
function openMenu(trigger: HTMLElement): HTMLElement {
  fireEvent.keyDown(trigger, { key: "Enter" });
  return screen.getByRole("menu");
}

describe("ShareControl", () => {
  function renderControl(sharedAt: string | null) {
    const onChange = vi.fn();
    const onReport = vi.fn();
    renderWithSwr(
      <ShareControl
        orgId={ORG_ID}
        repoId={REPO_ID}
        session={summary({ sharedAt, author: MINE })}
        organizationName="Acme Widgets"
        onChange={onChange}
        onReport={onReport}
      />,
    );
    return { onChange, onReport };
  }

  it("shares a private chat with everyone in the Organization, at once, and says so", async () => {
    fetchMock.mockImplementation(
      services({
        [`PUT ${SESSION}/sharing`]: () =>
          Response.json(summary({ sharedAt: SHARED_AT, author: MINE })),
      }),
    );
    const { onChange, onReport } = renderControl(null);
    const trigger = screen.getByRole("button", { name: "Share" });
    const menu = openMenu(trigger);
    expect(within(menu).getByText("Who can read this chat")).toBeDefined();
    expect(within(menu).getByRole("group", { name: "Who can read this chat" })).toBeDefined();
    expect(
      within(menu)
        .getByRole("menuitemradio", { name: /Only you/ })
        .getAttribute("aria-checked"),
    ).toBe("true");
    // Not offered while no one else can open the chat.
    expect(within(menu).queryByRole("menuitem", { name: "Copy link" })).toBeNull();
    fireEvent.click(
      within(menu).getByRole("menuitemradio", {
        name: /Everyone in Acme Widgets.*Members read it; only you ask in it\./,
      }),
    );
    await waitFor(() => expect(onChange).toHaveBeenCalledOnce());
    expect(onChange.mock.calls[0]?.[0]).toMatchObject({ sharedAt: SHARED_AT });
    const [, init] = fetchMock.mock.calls[0] ?? [];
    expect(jsonBody(init)).toEqual({ shared: true });
    expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
    expect(onReport).toHaveBeenLastCalledWith({
      kind: "changed",
      text: "Everyone in Acme Widgets can read this chat.",
    });
    // The trigger gets the focus back once the menu closes.
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("keeps the trigger focusable while the change is in flight, and ignores a second choice", async () => {
    let answer: (response: Response) => void = () => undefined;
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => (answer = resolve)));
    const { onChange } = renderControl(null);
    const trigger = screen.getByRole("button", { name: "Share" });
    fireEvent.click(
      within(openMenu(trigger)).getByRole("menuitemradio", { name: /Everyone in Acme Widgets/ }),
    );
    await waitFor(() => expect(trigger.getAttribute("aria-disabled")).toBe("true"));
    expect(trigger.hasAttribute("disabled")).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    fireEvent.click(
      within(openMenu(trigger)).getByRole("menuitemradio", { name: /Everyone in Acme Widgets/ }),
    );
    expect(fetchMock).toHaveBeenCalledOnce();
    answer(Response.json(summary({ sharedAt: SHARED_AT, author: MINE })));
    await waitFor(() => expect(onChange).toHaveBeenCalledOnce());
  });

  it("reads Shared once the chat is shared, and stops sharing it", async () => {
    fetchMock.mockImplementation(
      services({
        [`PUT ${SESSION}/sharing`]: () => Response.json(summary({ sharedAt: null, author: MINE })),
      }),
    );
    const { onChange, onReport } = renderControl(SHARED_AT);
    const menu = openMenu(screen.getByRole("button", { name: "Shared" }));
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: /Only you/ }));
    await waitFor(() => expect(onChange).toHaveBeenCalledOnce());
    expect(jsonBody(fetchMock.mock.calls[0]?.[1])).toEqual({ shared: false });
    expect(onReport).toHaveBeenLastCalledWith({
      kind: "changed",
      text: "Only you can read this chat.",
    });
  });

  it("says why the chat service refused, in the chat's own words", async () => {
    fetchMock.mockImplementation(
      services({
        [`PUT ${SESSION}/sharing`]: () =>
          Response.json(
            { error: "no_session", message: "There is no chat by that id." },
            { status: 404 },
          ),
      }),
    );
    const { onChange, onReport } = renderControl(null);
    fireEvent.click(
      within(openMenu(screen.getByRole("button", { name: "Share" }))).getByRole("menuitemradio", {
        name: /Everyone in/,
      }),
    );
    await waitFor(() =>
      expect(onReport).toHaveBeenLastCalledWith({
        kind: "failed",
        text: "This chat could not be found.",
      }),
    );
    expect(onChange).not.toHaveBeenCalled();
  });

  it("sends the reader home once they no longer belong to the Organization", async () => {
    // orgContext's refusal: another admin removed the reader, or deleted the Organization.
    fetchMock.mockImplementation(
      services({
        [`PUT ${SESSION}/sharing`]: () => Response.json({ error: "forbidden" }, { status: 403 }),
      }),
    );
    const { onChange, onReport } = renderControl(null);
    fireEvent.click(
      within(openMenu(screen.getByRole("button", { name: "Share" }))).getByRole("menuitemradio", {
        name: /Everyone in/,
      }),
    );
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/"));
    expect(onChange).not.toHaveBeenCalled();
    expect(onReport).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "failed" }));
  });

  it("never gives a refusal about something else the words of a question's limit", async () => {
    fetchMock.mockImplementation(
      services({
        [`PUT ${SESSION}/sharing`]: () =>
          Response.json(
            { error: "invalid_body", message: "Send a JSON object with exactly one field." },
            { status: 400 },
          ),
      }),
    );
    const { onReport } = renderControl(null);
    fireEvent.click(
      within(openMenu(screen.getByRole("button", { name: "Share" }))).getByRole("menuitemradio", {
        name: /Everyone in/,
      }),
    );
    await waitFor(() =>
      expect(onReport).toHaveBeenLastCalledWith({
        kind: "failed",
        text: "Clavis could not change who reads this chat. Try again in a moment.",
      }),
    );
  });

  it("copies the chat's own address, once it is shared", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { onReport } = renderControl(SHARED_AT);
    fireEvent.click(
      within(openMenu(screen.getByRole("button", { name: "Shared" }))).getByRole("menuitem", {
        name: "Copy link",
      }),
    );
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(window.location.href));
    await waitFor(() =>
      expect(onReport).toHaveBeenLastCalledWith({ kind: "copied", text: "Link copied." }),
    );
  });

  it("says when the link could not be copied", async () => {
    vi.stubGlobal("navigator", {
      clipboard: { writeText: vi.fn(() => Promise.reject(new Error("denied"))) },
    });
    const { onReport } = renderControl(SHARED_AT);
    fireEvent.click(
      within(openMenu(screen.getByRole("button", { name: "Shared" }))).getByRole("menuitem", {
        name: "Copy link",
      }),
    );
    await waitFor(() =>
      expect(onReport).toHaveBeenLastCalledWith({
        kind: "failed",
        text: "Clavis could not copy the link. Copy it from the address bar.",
      }),
    );
  });

  it("takes back what it said as the menu opens again", () => {
    const { onReport } = renderControl(SHARED_AT);
    openMenu(screen.getByRole("button", { name: "Shared" }));
    expect(onReport).toHaveBeenCalledWith(null);
  });
});

describe("the rail's lists", () => {
  it("marks the member's shared chats, and lists the chats others shared, with their authors", async () => {
    fetchMock.mockImplementation((input) => {
      const { pathname } = new URL(urlOf(input), "http://localhost:3000");
      const list =
        pathname === `${BASE}/shared`
          ? sessions([
              summary({
                sessionId: SESSION_IDS.closed,
                title: "Why is the store a Map?",
                sharedAt: SHARED_AT,
                author: CHARLES,
              }),
              summary({
                sessionId: SESSION_IDS.started,
                title: "Who wrote the router?",
                sharedAt: SHARED_AT,
                author: { name: "Grace Hopper", you: false, former: true },
              }),
              summary({
                sessionId: SESSION_IDS.routing,
                title: "Where is the cache?",
                sharedAt: SHARED_AT,
                author: { name: null, you: false, former: true },
              }),
              summary({
                sessionId: "5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e0a",
                title: "Why a Map?",
                sharedAt: SHARED_AT,
                author: { name: "de Vries", you: false, former: false },
              }),
              summary({
                sessionId: "5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e09",
                title: null,
                sharedAt: SHARED_AT,
                author: CHARLES,
              }),
            ])
          : sessions([summary({ sharedAt: SHARED_AT, author: MINE })]);
      return Promise.resolve(Response.json(list));
    });
    renderWithSwr(
      <ChatFrame orgId={ORG_ID} repoId={REPO_ID} fullName={FULL_NAME}>
        <p>The chat</p>
      </ChatFrame>,
    );
    const rail = screen.getAllByRole("navigation", { name: "Chats" })[0]!;
    const yours = within(rail).getByRole("region", { name: "Your chats" });
    expect(await within(yours).findByText("Shared")).toBeDefined();
    const shared = within(rail).getByRole("region", { name: "Shared with the Organization" });
    const entries = await within(shared).findAllByRole("listitem");
    expect(entries.map((entry) => entry.textContent)).toEqual([
      "Why is the store a Map?Charles Babbage ·13 Nov 2026",
      "Who wrote the router?Grace Hopper (former member) ·13 Nov 2026",
      "Where is the cache?A former member ·13 Nov 2026",
      "Why a Map?de Vries ·13 Nov 2026",
    ]);
  });
});

describe("the rail's shared list", () => {
  it("says so when no one has shared a chat, and in its own words while it loads or fails", async () => {
    fetchMock.mockImplementation((input) => {
      const { pathname } = new URL(urlOf(input), "http://localhost:3000");
      return Promise.resolve(
        pathname === `${BASE}/shared`
          ? Response.json({ error: "invalid_query", message: "No." }, { status: 400 })
          : Response.json(sessions([])),
      );
    });
    renderWithSwr(
      <ChatFrame orgId={ORG_ID} repoId={REPO_ID} fullName={FULL_NAME}>
        <p>The chat</p>
      </ChatFrame>,
    );
    const rail = screen.getAllByRole("navigation", { name: "Chats" })[0]!;
    const shared = within(rail).getByRole("region", { name: "Shared with the Organization" });
    expect(within(shared).getByText("Loading the shared chats…")).toBeDefined();
    expect((await within(shared).findByRole("alert")).textContent).toBe(
      "Clavis could not read more chats. Reload the page.",
    );
    const yours = within(rail).getByRole("region", { name: "Your chats" });
    expect(await within(yours).findByText("No chats yet.")).toBeDefined();
  });

  it("says no one has shared a chat on the repository", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(Response.json(sessions([]))));
    renderWithSwr(
      <ChatFrame orgId={ORG_ID} repoId={REPO_ID} fullName={FULL_NAME}>
        <p>The chat</p>
      </ChatFrame>,
    );
    const rail = screen.getAllByRole("navigation", { name: "Chats" })[0]!;
    const shared = within(rail).getByRole("region", { name: "Shared with the Organization" });
    expect(
      await within(shared).findByText("No one has shared a chat on this repository."),
    ).toBeDefined();
  });
});

describe("someone else's shared chat", () => {
  const SHARED_CHAT = detail({
    session: summary({ sharedAt: SHARED_AT, author: CHARLES }),
    messages: [
      question("6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c01", "How are routes matched?"),
      answer("6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c02", "By the first matching pattern."),
    ],
  });

  /** The chat under a cache of its own, read again at once when the window regains focus. */
  function renderShared() {
    return render(
      <SWRConfig
        value={{ provider: () => new Map(), dedupingInterval: 0, focusThrottleInterval: 0 }}
      >
        <ChatSession
          orgId={ORG_ID}
          repoId={REPO_ID}
          fullName={FULL_NAME}
          sessionId={SESSION_IDS.routing}
          organizationName="Acme Widgets"
        />
      </SWRConfig>,
    );
  }

  it("opens read-only: who shared it and when, no Share, and no composer but a chat of one's own", async () => {
    fetchMock.mockImplementation(
      services({ [`GET ${SESSION}`]: () => Response.json(SHARED_CHAT) }),
    );
    renderShared();
    expect(await screen.findByText("By the first matching pattern.")).toBeDefined();
    expect(screen.getByText(/^Shared by Charles Babbage ·/).textContent).toContain("15 Nov 2026");
    expect(
      screen.getByText("Shared by Charles Babbage. Only Charles Babbage can ask here."),
    ).toBeDefined();
    expect(screen.getByRole("button", { name: "Start your own chat" })).toBeDefined();
    expect(screen.queryByRole("button", { name: /^Share/ })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("says a former member's chat is asked in no more", async () => {
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () =>
          Response.json(
            detail({
              session: summary({ sharedAt: SHARED_AT, author: { ...CHARLES, former: true } }),
            }),
          ),
      }),
    );
    renderShared();
    expect(
      await screen.findByText(
        "Shared by Charles Babbage, a former member. No one asks here any more.",
      ),
    ).toBeDefined();
  });

  it("words an author whose account no longer exists as a former member", async () => {
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () =>
          Response.json(
            detail({
              session: summary({
                sharedAt: SHARED_AT,
                author: { name: null, you: false, former: true },
              }),
            }),
          ),
      }),
    );
    renderShared();
    expect(
      await screen.findByText("Shared by a former member. No one asks here any more."),
    ).toBeDefined();
    expect(screen.getByText(/^Shared by a former member ·/).textContent).toContain("15 Nov 2026");
  });

  it("shows the author's newer messages when the chat is read again", async () => {
    let detailNow = SHARED_CHAT;
    fetchMock.mockImplementation(services({ [`GET ${SESSION}`]: () => Response.json(detailNow) }));
    renderShared();
    expect(await screen.findByText("By the first matching pattern.")).toBeDefined();
    detailNow = detail({
      session: summary({ sharedAt: SHARED_AT, author: CHARLES }),
      messages: [
        ...SHARED_CHAT.messages,
        question("6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c03", "And a tie?"),
        answer("6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c04", "The first one declared wins."),
      ],
    });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(await screen.findByText("The first one declared wins.")).toBeDefined();
  });

  it("says nothing has been asked yet in a chat shared before its first question", async () => {
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () =>
          Response.json(
            detail({ session: summary({ sharedAt: SHARED_AT, author: CHARLES, title: null }) }),
          ),
      }),
    );
    renderShared();
    expect(
      await screen.findByText(/Nothing has been asked about .* in this chat yet\./),
    ).toBeDefined();
    expect(screen.queryByText(/Ask anything about/)).toBeNull();
  });

  it("says it is no longer shared once its author stopped sharing it, at the next read", async () => {
    let shared = true;
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () =>
          shared
            ? Response.json(SHARED_CHAT)
            : Response.json(
                { error: "no_session", message: "There is no chat by that id." },
                { status: 404 },
              ),
      }),
    );
    renderShared();
    expect(await screen.findByText("By the first matching pattern.")).toBeDefined();
    shared = false;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(
      (await screen.findByRole("heading", { level: 1, name: "This chat is no longer shared." }))
        .textContent,
    ).toBe("This chat is no longer shared.");
    expect(screen.getByRole("button", { name: "Start your own chat" })).toBeDefined();
    expect(screen.queryByText("By the first matching pattern.")).toBeNull();
  });

  it("gives a chat with no question yet no Share control", async () => {
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () =>
          Response.json(detail({ session: summary({ title: null, author: MINE }) })),
      }),
    );
    renderShared();
    expect(await screen.findByRole("textbox")).toBeDefined();
    expect(screen.queryByRole("button", { name: /^Share/ })).toBeNull();
  });

  it("keeps the status region, and the Share control, in the author's closed chat", async () => {
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () =>
          Response.json(detail({ session: summary({ closed: true, author: MINE }) })),
      }),
    );
    renderShared();
    expect(await screen.findByRole("button", { name: "Share" })).toBeDefined();
    expect(screen.getByRole("status")).toBeDefined();
  });

  it("shares at once: the bar reads Shared, the status says so, and both rail lists are read again", async () => {
    params.sessionId = SESSION_IDS.routing;
    let reads = 0;
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => {
          reads += 1;
          return Response.json(detail({ session: summary({ sharedAt: null, author: MINE }) }));
        },
        [`GET ${BASE}/sessions`]: () => Response.json(sessions([summary({ author: MINE })])),
        [`GET ${BASE}/shared`]: () => Response.json(sessions([])),
        [`PUT ${SESSION}/sharing`]: () =>
          Response.json(summary({ sharedAt: SHARED_AT, author: MINE })),
      }),
    );
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ChatFrame orgId={ORG_ID} repoId={REPO_ID} fullName={FULL_NAME}>
          <ChatSession
            orgId={ORG_ID}
            repoId={REPO_ID}
            fullName={FULL_NAME}
            sessionId={SESSION_IDS.routing}
            organizationName="Acme Widgets"
          />
        </ChatFrame>
      </SWRConfig>,
    );
    const trigger = await screen.findByRole("button", { name: "Share" });
    await waitFor(() => expect(urlsFetched(`${BASE}/shared`)).toBe(1));
    expect(urlsFetched(`${BASE}/sessions`)).toBe(1);
    fireEvent.click(
      within(openMenu(trigger)).getByRole("menuitemradio", { name: /Everyone in Acme Widgets/ }),
    );
    expect(await screen.findByRole("button", { name: "Shared" })).toBeDefined();
    expect((await screen.findByRole("status")).textContent).toBe(
      "Everyone in Acme Widgets can read this chat.",
    );
    // Both lists are read again; the chat's own detail is not: the answer to the PUT is used.
    await waitFor(() => expect(urlsFetched(`${BASE}/shared`)).toBe(2));
    expect(urlsFetched(`${BASE}/sessions`)).toBe(2);
    expect(reads).toBe(1);
  });

  it("puts a refusal below the bar, as an alert", async () => {
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () =>
          Response.json(detail({ session: summary({ sharedAt: null, author: MINE }) })),
        [`PUT ${SESSION}/sharing`]: () =>
          Response.json({ error: "no_session", message: "Gone." }, { status: 404 }),
      }),
    );
    renderShared();
    fireEvent.click(
      within(openMenu(await screen.findByRole("button", { name: "Share" }))).getByRole(
        "menuitemradio",
        { name: /Everyone in/ },
      ),
    );
    expect((await screen.findByRole("alert")).textContent).toBe("This chat could not be found.");
  });

  it("gives its author the Share control and the composer", async () => {
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () =>
          Response.json(detail({ session: summary({ sharedAt: null, author: MINE }) })),
      }),
    );
    renderShared();
    expect(await screen.findByRole("button", { name: "Share" })).toBeDefined();
    expect(screen.getByRole("textbox")).toBeDefined();
  });
});
