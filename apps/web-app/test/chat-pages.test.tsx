import { StrictMode } from "react";
import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ChatLayout from "@/app/(member)/repos/[owner]/[repo]/chat/layout";
import RepositoryChatPage from "@/app/(member)/repos/[owner]/[repo]/chat/page";
import RepositoryPage from "@/app/(member)/repos/[owner]/[repo]/page";
import {
  FULL_NAME,
  ACCOUNT,
  REPO_ID,
  SESSION_IDS,
  SIGNED_IN,
  services,
  sessions,
  summary,
} from "./helpers/chat";
import { incomingRequest, isNotFound, redirectOf, redirectStatusOf, urlOf } from "./helpers/next";
import { REPO_IDS, list, lookup, renderWithSwr, repo } from "./helpers/workspace";

// The pages are Server Components, awaited as Next does against fakes of api-service (what the
// server reads) and the chat service (what the browser reads); the Client Components they
// return render in jsdom. redirect() and notFound() are Next's own.
vi.mock("next/headers", () => ({ headers: vi.fn() }));

const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => router,
  useParams: () => ({}),
}));

const WORKSPACE = list(
  repo(),
  repo({
    repoId: REPO_IDS.secret,
    fullName: "acme/secret",
    visibility: "private",
    wiki: null,
  }),
);

const fetchMock = vi.fn<typeof fetch>();

function serve(extra: Parameters<typeof services>[0] = {}) {
  fetchMock.mockImplementation(
    services({
      "GET /api/auth/get-session": () => Response.json(SIGNED_IN),
      "GET /api/account": () => Response.json(ACCOUNT),
      "GET /api/orgs/org_a/repos": () => Response.json(WORKSPACE),
      ...lookup(FULL_NAME, REPO_ID),
      ...lookup("acme/secret", REPO_IDS.secret),
      ...lookup(FULL_NAME, REPO_ID, "SindreSorhus/IS"),
      [`GET /api/orgs/org_a/repos/${REPO_ID}/chat/sessions`]: () =>
        Response.json(sessions([summary()])),
      ...extra,
    }),
  );
}

/** Every path the fakes were asked for, in order. */
function requested(): string[] {
  return fetchMock.mock.calls.map(
    ([input]) => new URL(urlOf(input), "http://localhost:3000").pathname,
  );
}

function props(owner: string, repo: string) {
  return { params: Promise.resolve({ owner, repo }), searchParams: Promise.resolve({}) };
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  incomingRequest("better-auth.session_token=t.sig");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const SESSIONS = `/api/orgs/org_a/repos/${REPO_ID}/chat/sessions`;

/** The layout around a chat page, as Next renders it. */
function layout(owner: string, repo: string) {
  return ChatLayout({
    children: <p>The chat page</p>,
    params: Promise.resolve({ owner, repo }),
  });
}

describe("/repos/[owner]/[repo]/chat (the layout)", () => {
  it("puts the page beside the rail of the member's chats, named from the Workspace", async () => {
    serve();
    renderWithSwr(await layout("sindresorhus", "is"));
    const rail = screen.getByRole("navigation", { name: "Chats" });
    expect(within(rail).getByText(FULL_NAME)).toBeDefined();
    expect(
      await within(rail).findByRole("link", { name: /^How are routes matched\?/ }),
    ).toBeDefined();
    expect(screen.getByText("The chat page")).toBeDefined();
    // The server looked the repository up with the member's cookie; the browser read the chats.
    const [, workspaceInit] =
      fetchMock.mock.calls.find(([input]) =>
        urlOf(input).endsWith(`/api/orgs/org_a/workspace/${FULL_NAME}`),
      ) ?? [];
    expect(new Headers(workspaceInit?.headers).get("cookie")).toBe(
      "better-auth.session_token=t.sig",
    );
  });

  it("is not found for a repository outside the Workspace", async () => {
    serve();
    expect(await isNotFound(layout("acme", "gone"))).toBe(true);
  });

  it("is not found, without a lookup, for a name a URL parser would collapse", async () => {
    serve();
    expect(await isNotFound(layout("..", "is"))).toBe(true);
    expect(requested().filter((path) => path.startsWith("/api/orgs/"))).toEqual([]);
  });

  it("renders the page alone for a name spelt in another case, which the page moves", async () => {
    serve();
    renderWithSwr(await layout("SindreSorhus", "IS"));
    expect(screen.getByText("The chat page")).toBeDefined();
    expect(screen.queryByRole("navigation", { name: "Chats" })).toBeNull();
  });

  it("renders the page alone for a signed-out visitor, whom the page sends to sign in", async () => {
    serve({ "GET /api/auth/get-session": () => Response.json(null) });
    renderWithSwr(await layout("sindresorhus", "is"));
    expect(screen.getByText("The chat page")).toBeDefined();
    expect(screen.queryByRole("navigation", { name: "Chats" })).toBeNull();
  });
});

describe("/repos/[owner]/[repo]/chat", () => {
  it("opens the member's most recent chat with the repository, in place of this address", async () => {
    serve();
    renderWithSwr(await RepositoryChatPage(props("sindresorhus", "is")));
    expect(screen.getByRole("heading", { level: 1, name: "Chat" })).toBeDefined();
    expect(screen.getByText("Opening your latest chat…")).toBeDefined();
    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledExactlyOnceWith(
        `/repos/${FULL_NAME}/chat/${SESSION_IDS.routing}`,
      ),
    );
    // It asked for one chat, the most recent.
    expect(
      fetchMock.mock.calls.map(([input]) => urlOf(input)).filter((url) => url.includes(SESSIONS)),
    ).toEqual([`${SESSIONS}?limit=1`]);
  });

  it("starts a chat when the member has none, and opens it", async () => {
    serve({
      [`GET ${SESSIONS}`]: () => Response.json(sessions([])),
      [`POST ${SESSIONS}`]: () =>
        Response.json(summary({ sessionId: SESSION_IDS.started, title: null }), { status: 201 }),
    });
    renderWithSwr(await RepositoryChatPage(props("sindresorhus", "is")));
    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledExactlyOnceWith(
        `/repos/${FULL_NAME}/chat/${SESSION_IDS.started}`,
      ),
    );
  });

  it("opens one chat, reading the list once, when mounted twice as in development", async () => {
    serve();
    renderWithSwr(<StrictMode>{await RepositoryChatPage(props("sindresorhus", "is"))}</StrictMode>);
    await waitFor(() => expect(router.replace).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(router.replace).toHaveBeenCalledTimes(1);
    expect(
      fetchMock.mock.calls.map(([input]) => urlOf(input)).filter((url) => url.includes(SESSIONS)),
    ).toEqual([`${SESSIONS}?limit=1`]);
  });

  it("starts exactly one chat when there is none, mounted twice as in development", async () => {
    serve({
      [`GET ${SESSIONS}`]: () => Response.json(sessions([])),
      [`POST ${SESSIONS}`]: () =>
        Response.json(summary({ sessionId: SESSION_IDS.started, title: null }), { status: 201 }),
    });
    renderWithSwr(<StrictMode>{await RepositoryChatPage(props("sindresorhus", "is"))}</StrictMode>);
    await waitFor(() => expect(router.replace).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(router.replace).toHaveBeenCalledTimes(1);
    const posts = fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(posts).toHaveLength(1);
  });

  it("says there is nothing to chat with while the repository serves no wiki", async () => {
    serve({ [`GET ${SESSIONS}`]: () => Response.json(sessions([], null)) });
    renderWithSwr(await RepositoryChatPage(props("sindresorhus", "is")));
    expect(
      await screen.findByText(
        "This repository has no wiki yet. Chat opens once its first wiki is published.",
      ),
    ).toBeDefined();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("says why a chat could not be started", async () => {
    serve({
      [`GET ${SESSIONS}`]: () => Response.json(sessions([])),
      [`POST ${SESSIONS}`]: () =>
        Response.json({ error: "refresh_required", message: "Refresh it first." }, { status: 409 }),
    });
    renderWithSwr(await RepositoryChatPage(props("sindresorhus", "is")));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This repository reads as public on GitHub now. Refresh it, then start a new chat.",
    );
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("is not found for a repository outside the Workspace, before reading anything of it", async () => {
    serve();
    expect(await isNotFound(RepositoryChatPage(props("acme", "gone")))).toBe(true);
    expect(requested().filter((path) => path.startsWith("/api/orgs/"))).toEqual([
      "/api/orgs/org_a/workspace/acme/gone",
    ]);
  });

  it("moves a name spelt in another case permanently to the stored spelling", async () => {
    serve();
    expect(await redirectStatusOf(RepositoryChatPage(props("SindreSorhus", "IS")))).toEqual({
      url: `/repos/${FULL_NAME}/chat`,
      status: 308,
    });
  });

  it("sends a signed-out visitor to sign in, and back here after", async () => {
    serve({ "GET /api/auth/get-session": () => Response.json(null) });
    expect(await redirectOf(RepositoryChatPage(props("sindresorhus", "is")))).toBe(
      `/sign-in?next=${encodeURIComponent(`/repos/${FULL_NAME}/chat`)}`,
    );
  });
});

describe("/repos/[owner]/[repo]", () => {
  it("links the repository to its chat when it serves a wiki", async () => {
    serve();
    renderWithSwr(await RepositoryPage(props("sindresorhus", "is")));
    expect(screen.getByRole("link", { name: "Chat" }).getAttribute("href")).toBe(
      `/repos/${FULL_NAME}/chat`,
    );
  });

  it("offers no chat while the repository has no wiki", async () => {
    serve();
    renderWithSwr(await RepositoryPage(props("acme", "secret")));
    expect(screen.getByRole("heading", { level: 1, name: "acme/secret" })).toBeDefined();
    expect(screen.queryByRole("link", { name: "Chat" })).toBeNull();
  });
});
