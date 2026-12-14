import { wikiView } from "@clavis/shared";
import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import RepositoryPage from "@/app/(member)/repos/[owner]/[repo]/page";
import WorkspacePage from "@/app/(member)/workspace/page";
import {
  apiRoutes,
  incomingRequest,
  isNotFound,
  redirectOf,
  redirectStatusOf,
  urlOf,
} from "./helpers/next";
import {
  ORG_ID,
  REPO_IDS,
  T0,
  T1,
  list,
  renderWithSwr,
  repo,
  running,
  status,
  workspaceEntry,
} from "./helpers/workspace";
import { INVITATION, accountOf } from "./helpers/account";

// The pages are Server Components, awaited as Next does against a fake api-service; the
// Client Components they return render in jsdom. redirect() and notFound() are Next's own.
vi.mock("next/headers", () => ({ headers: vi.fn() }));

const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => router,
}));

// The browser's own re-reads never answer here: the tests look at what the server rendered.
vi.mock("@/lib/api/client", () => ({
  clientGet: vi.fn(() => new Promise(() => undefined)),
  clientSend: vi.fn(),
}));

const SESSION = {
  session: { id: "s", token: "t", userId: "user_1", expiresAt: "2026-11-15T10:00:00.000Z" },
  user: { id: "user_1", name: "Ada Lovelace", email: "ada@example.com", image: null },
};
const ACCOUNT = accountOf({ id: ORG_ID, name: "Acme" });
const INSTALL = "https://github.com/apps/clavis-dev/installations/new?state=org_a";
/** What the first run says of who pays when it cannot say whether a key is saved. */
const WHO_PAYS =
  "Private repositories are generated and answered on Clavis's key within its daily limits, " +
  "or on the Organization's own key once an admin saves one.";

const WORKSPACE = list(
  repo(),
  repo({
    repoId: REPO_IDS.secret,
    fullName: "acme/secret",
    visibility: "private",
    wiki: null,
    generation: status({ running: running("preparing", null, "add") }),
  }),
);

const WIKI = wikiView.parse({
  repo: { repoId: REPO_IDS.is, fullName: "sindresorhus/is" },
  revision: {
    revisionId: "rev_1",
    commitSha: "4fd3b9a1c2",
    publishedAt: "2026-11-08T09:00:00.000Z",
    scope: "public",
  },
  pages: [
    {
      slug: "overview",
      title: "Overview",
      summary: "What is checks.",
      kind: "overview",
      position: 0,
    },
    {
      slug: "architecture",
      title: "Architecture",
      summary: "",
      kind: "architecture",
      position: 1,
    },
  ],
});

const fetchMock = vi.fn<typeof fetch>();

function api(extra: Parameters<typeof apiRoutes>[0] = {}) {
  fetchMock.mockImplementation(
    apiRoutes({
      "/api/auth/get-session": () => Response.json(SESSION),
      "/api/account": () => Response.json(ACCOUNT),
      "/api/orgs/org_a/repos": () => Response.json(WORKSPACE),
      "/api/orgs/org_a/github/install-url": () => Response.json({ url: INSTALL }),
      "/api/orgs/org_a/llm-config": () => Response.json({ config: null, canManage: true }),
      [`/api/orgs/org_a/repos/${REPO_IDS.is}/wiki`]: () => Response.json(WIKI),
      // api-service's lookup of the Workspace entry a repository page's address names.
      "/api/orgs/org_a/workspace/sindresorhus/is": () =>
        Response.json(workspaceEntry("sindresorhus/is", REPO_IDS.is)),
      "/api/orgs/org_a/workspace/SindreSorhus/IS": () =>
        Response.json(workspaceEntry("sindresorhus/is", REPO_IDS.is)),
      "/api/orgs/org_a/workspace/acme/secret": () =>
        Response.json(workspaceEntry("acme/secret", REPO_IDS.secret)),
      ...extra,
    }),
  );
}

/** Every path the fake api-service was asked for, in order. */
function requested(): string[] {
  return fetchMock.mock.calls.map(([input]) => new URL(urlOf(input)).pathname);
}

function workspaceProps(searchParams: Record<string, string | string[]> = {}) {
  return { params: Promise.resolve({}), searchParams: Promise.resolve(searchParams) };
}

function repoProps(owner: string, repo: string) {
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

describe("/workspace", () => {
  it("renders the Workspace the API lists, with the add form and the install link", async () => {
    api();
    renderWithSwr(await WorkspacePage(workspaceProps()));
    expect(screen.getByRole("heading", { level: 1, name: "Acme" })).toBeDefined();
    const rows = within(screen.getByRole("list")).getAllByRole("listitem");
    expect(rows.map((row) => within(row).getAllByRole("link")[0]?.textContent)).toEqual([
      "sindresorhus/is",
      "acme/secret",
    ]);
    expect(within(rows[1]!).getByText("Generating the wiki")).toBeDefined();
    expect(screen.getByLabelText("Repository")).toBeDefined();
    expect(screen.getByRole("link", { name: "Install the GitHub App" }).getAttribute("href")).toBe(
      INSTALL,
    );
    expect(screen.queryByRole("alert")).toBeNull();
    // Each read carried the member's cookie (apiGet with session: true).
    for (const [, init] of fetchMock.mock.calls) {
      expect(new Headers(init?.headers).get("cookie")).toBe("better-auth.session_token=t.sig");
    }
    expect(requested()).toContain("/api/orgs/org_a/github/install-url");
    expect(requested()).toContain("/api/orgs/org_a/llm-config");
  });

  it("says a repository added from its public wiki, which no run wrote, has its wiki published", async () => {
    const added = repo({
      wiki: { revisionId: "rev_1", commitSha: "4fd3b9a1c2", publishedAt: T1, scope: "public" },
      generation: status(),
    });
    api({ "/api/orgs/org_a/repos": () => Response.json(list(added)) });
    renderWithSwr(await WorkspacePage(workspaceProps()));
    const [row] = within(screen.getByRole("list")).getAllByRole("listitem");
    expect(within(row!).getByText("Wiki published")).toBeDefined();
    expect(within(row!).getByText("8 Nov 2026, 09:05 UTC").getAttribute("datetime")).toBe(T1);
    expect(within(row!).queryByText("No wiki yet")).toBeNull();
  });

  it("shows each invitation open to the member as a banner, above the Workspace", async () => {
    api({
      "/api/account": () =>
        Response.json(accountOf({ id: ORG_ID, name: "Acme" }, "admin", [INVITATION])),
    });
    renderWithSwr(await WorkspacePage(workspaceProps()));
    const banner = screen.getByRole("region", {
      name: "Invitation to Acme Widgets Research Laboratory",
    });
    expect(banner.textContent).toContain(
      "Charles Babbage invited you to join Acme Widgets Research Laboratory as a member.",
    );
    expect(within(banner).getByRole("link", { name: "Review and accept" })).toBeDefined();
  });

  it("keeps the repository to add through the invitation's review", async () => {
    api({
      "/api/account": () =>
        Response.json(accountOf({ id: ORG_ID, name: "Acme" }, "admin", [INVITATION])),
    });
    renderWithSwr(await WorkspacePage(workspaceProps({ add: "fastify/fastify" })));
    expect(screen.getByRole("link", { name: "Review and accept" }).getAttribute("href")).toBe(
      `/invitations/${INVITATION.id}?add=fastify%2Ffastify`,
    );
  });

  it("tells a member that an admin installs the GitHub App, and never asks for its link", async () => {
    api({
      "/api/account": () => Response.json(accountOf({ id: ORG_ID, name: "Acme" }, "member")),
      "/api/orgs/org_a/repos": () => Response.json(list()),
    });
    renderWithSwr(await WorkspacePage(workspaceProps()));
    const panel = screen.getByRole("region", { name: "Add your first repository" });
    expect(panel.textContent).toContain("An admin of this Organization installs it.");
    expect(screen.queryByRole("link", { name: "Install the GitHub App" })).toBeNull();
    // api-service refuses a member the link (403): it is not asked for.
    expect(requested()).not.toContain("/api/orgs/org_a/github/install-url");
  });

  it("shows an empty Workspace's first-run panel, with what the LLM Configuration holds", async () => {
    api({
      "/api/orgs/org_a/repos": () => Response.json(list()),
      "/api/orgs/org_a/llm-config": () =>
        Response.json({
          config: {
            provider: "openrouter",
            model: "qwen/qwen3-235b-a22b-2507",
            updatedAt: "2026-11-08T10:15:30.000Z",
          },
          canManage: false,
        }),
    });
    renderWithSwr(await WorkspacePage(workspaceProps()));
    const panel = screen.getByRole("region", { name: "Add your first repository" });
    expect(panel.textContent).toContain("Saved, with the model qwen/qwen3-235b-a22b-2507.");
    expect(within(panel).getByLabelText("Repository")).toBeDefined();
  });

  it("says only who pays when api-service cannot hold an LLM Configuration or fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    api({
      "/api/orgs/org_a/repos": () => Response.json(list()),
      "/api/orgs/org_a/llm-config": () =>
        Response.json(
          { error: "llm_config_unavailable", message: "Not on this server." },
          { status: 503 },
        ),
    });
    const { unmount } = renderWithSwr(await WorkspacePage(workspaceProps()));
    let panel = screen.getByRole("region", { name: "Add your first repository" });
    expect(panel.textContent).not.toContain("Saved, with the model");
    expect(panel.textContent).not.toContain("No LLM Configuration is saved");
    expect(panel.textContent).toContain(WHO_PAYS);
    // A server that cannot hold one is no failure: nothing is logged.
    expect(log).not.toHaveBeenCalled();
    unmount();

    // Any other failure of that read leaves the Workspace standing, and is logged.
    api({
      "/api/orgs/org_a/repos": () => Response.json(list()),
      "/api/orgs/org_a/llm-config": () => Response.json({ error: "internal" }, { status: 500 }),
    });
    renderWithSwr(await WorkspacePage(workspaceProps()));
    panel = screen.getByRole("region", { name: "Add your first repository" });
    expect(panel.textContent).not.toContain("No LLM Configuration is saved");
    expect(panel.textContent).toContain(WHO_PAYS);
    expect(log).toHaveBeenCalledExactlyOnceWith(
      "Could not read the LLM Configuration: internal (500)",
    );
    log.mockRestore();
  });

  it("shows what GitHub's redirect back reported, and nothing for an unknown value", async () => {
    api();
    const { unmount } = renderWithSwr(await WorkspacePage(workspaceProps({ github: "claimed" })));
    expect(screen.getByRole("alert").textContent).toContain("Installation not connected");
    unmount();

    renderWithSwr(await WorkspacePage(workspaceProps({ github: "<b>pwned</b>" })));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.body.textContent).not.toContain("pwned");
  });

  it("fills the add form with the repository ?add= names, and nothing else", async () => {
    api();
    const { unmount } = renderWithSwr(
      await WorkspacePage(workspaceProps({ add: "  fastify/fastify " })),
    );
    expect(screen.getByLabelText("Repository")).toHaveProperty("value", "fastify/fastify");
    unmount();

    renderWithSwr(await WorkspacePage(workspaceProps()));
    expect(screen.getByLabelText("Repository")).toHaveProperty("value", "");
  });

  it("leaves the install link out when api-service has no GitHub App", async () => {
    api({ "/api/orgs/org_a/github/install-url": () => new Response("Not Found", { status: 404 }) });
    renderWithSwr(await WorkspacePage(workspaceProps()));
    expect(screen.queryByRole("link", { name: "Install the GitHub App" })).toBeNull();
    expect(screen.getByRole("link", { name: "sindresorhus/is" })).toBeDefined();
  });

  it("reads the Workspace of the Organization the session's account belongs to, and no other", async () => {
    api({
      "/api/account": () => Response.json(accountOf({ id: "org_x", name: "Initech" })),
      "/api/orgs/org_x/repos": () => Response.json(list()),
    });
    renderWithSwr(await WorkspacePage(workspaceProps()));
    expect(screen.getByRole("heading", { level: 1, name: "Initech" })).toBeDefined();
    expect(requested()).toContain("/api/orgs/org_x/repos");
    expect(requested().some((path) => path.includes("/org_a/"))).toBe(false);
  });

  it("sends a signed-out visitor to sign in, and back here after", async () => {
    api({ "/api/auth/get-session": () => Response.json(null) });
    expect(await redirectOf(WorkspacePage(workspaceProps()))).toBe("/sign-in?next=%2Fworkspace");
  });
});

describe("/repos/[owner]/[repo]", () => {
  it("shows the repository under its breadcrumbs: which wiki, its status and contents", async () => {
    api();
    renderWithSwr(await RepositoryPage(repoProps("sindresorhus", "is")));
    expect(screen.getByRole("heading", { level: 1, name: "sindresorhus/is" })).toBeDefined();
    expect(screen.getByText("Public")).toBeDefined();

    const trail = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(within(trail).getByRole("link", { name: "Workspace" }).getAttribute("href")).toBe(
      "/workspace",
    );
    expect(trail.querySelector('[aria-current="page"]')?.textContent).toBe("sindresorhus/is");
    expect(screen.queryByRole("link", { name: "← Workspace" })).toBeNull();

    expect(
      screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent),
    ).toEqual(["Wiki", "Generation", "Automatic refresh", "Contents"]);

    const wiki = screen.getByRole("region", { name: "Wiki" });
    expect(within(wiki).getByText("The public wiki: anyone can read it.")).toBeDefined();
    expect(
      within(wiki).getByRole("link", { name: "/wiki/sindresorhus/is" }).getAttribute("href"),
    ).toBe("/wiki/sindresorhus/is");
    expect(within(wiki).getByRole("button", { name: "Copy the public address" })).toBeDefined();
    expect(within(wiki).getByText(/Generated from/).textContent).toBe(
      "Generated from 4fd3b9a · published 8 Nov 2026, 09:00 UTC",
    );
    expect(within(wiki).getByRole("link", { name: "Read the wiki" }).getAttribute("href")).toBe(
      "/repos/sindresorhus/is/wiki",
    );
    expect(within(wiki).getByRole("link", { name: "Chat" }).getAttribute("href")).toBe(
      "/repos/sindresorhus/is/chat",
    );

    const generation = screen.getByRole("region", { name: "Generation" });
    expect(within(generation).getByText("Wiki published")).toBeDefined();
    expect(
      within(generation).getByRole("button", { name: "Refresh sindresorhus/is" }),
    ).toBeDefined();

    const contents = screen.getByRole("region", { name: "Contents" });
    expect(
      within(contents)
        .getAllByRole("link")
        .map((link) => [link.textContent, link.getAttribute("href")]),
    ).toEqual([
      ["Overview", "/repos/sindresorhus/is/wiki/overview"],
      ["Architecture", "/repos/sindresorhus/is/wiki/architecture"],
    ]);
    expect(within(contents).getByText("What is checks.")).toBeDefined();

    const automatic = screen.getByRole("region", { name: "Automatic refresh" });
    expect(automatic.textContent).toBe(
      "Automatic refreshClavis checks this repository for new commits every 7 days.",
    );
  });

  it("lets an admin set a private repository's automatic refresh, and shows a member it", async () => {
    const ledger = repo({
      visibility: "private",
      refreshSchedule: {
        kind: "private",
        intervalHours: 48,
        nextDueAt: T1,
        lastCheckedAt: T0,
        pausedReason: null,
      },
    });
    api({ "/api/orgs/org_a/repos": () => Response.json(list(ledger)) });
    renderWithSwr(await RepositoryPage(repoProps("sindresorhus", "is")));
    const automatic = screen.getByRole("region", { name: "Automatic refresh" });
    expect(within(automatic).getByLabelText("Current automatic refresh").textContent).toBe(
      "ScheduleEvery 2 daysNext check8 Nov 2026, 09:05 UTCLast check8 Nov 2026, 09:00 UTC",
    );
    expect(within(automatic).getByRole("button", { name: "Save" })).toBeDefined();
    cleanup();

    api({
      "/api/account": () => Response.json(accountOf({ id: ORG_ID, name: "Acme" }, "member")),
      "/api/orgs/org_a/repos": () => Response.json(list(ledger)),
    });
    renderWithSwr(await RepositoryPage(repoProps("sindresorhus", "is")));
    const readOnly = screen.getByRole("region", { name: "Automatic refresh" });
    expect(within(readOnly).getByText("Only admins can change it.")).toBeDefined();
    expect(within(readOnly).queryByRole("button")).toBeNull();
  });

  it("gives no public address for a repository whose name is not owner/name", async () => {
    api({ "/api/orgs/org_a/repos": () => Response.json(list(repo({ fullName: "is" }))) });
    renderWithSwr(await RepositoryPage(repoProps("sindresorhus", "is")));
    const wiki = screen.getByRole("region", { name: "Wiki" });
    expect(within(wiki).getByText("The public wiki: anyone can read it.")).toBeDefined();
    expect(within(wiki).queryByText("Public address:")).toBeNull();
    expect(within(wiki).queryByRole("button", { name: "Copy the public address" })).toBeNull();
  });

  it("says when the wiki read is the Organization's own, with no public address", async () => {
    api({
      "/api/orgs/org_a/repos": () =>
        Response.json(
          list(
            repo({
              wiki: { revisionId: "rev_2", commitSha: "9a8b7c6d5e", publishedAt: T0, scope: "org" },
            }),
          ),
        ),
    });
    renderWithSwr(await RepositoryPage(repoProps("sindresorhus", "is")));
    const wiki = screen.getByRole("region", { name: "Wiki" });
    expect(
      within(wiki).getByText("This Organization's own wiki: only its members can read it."),
    ).toBeDefined();
    expect(within(wiki).queryByRole("link", { name: /^\/wiki\// })).toBeNull();
    expect(within(wiki).queryByRole("button", { name: "Copy the public address" })).toBeNull();
    expect(within(wiki).getByText(/Generated from/).textContent).toBe(
      "Generated from 9a8b7c6 · published 8 Nov 2026, 09:00 UTC",
    );
  });

  it("says a wiki added from its public wiki, which no run wrote, is published, and when", async () => {
    const added = repo({
      wiki: { revisionId: "rev_1", commitSha: "4fd3b9a1c2", publishedAt: T1, scope: "public" },
      generation: status(),
    });
    api({ "/api/orgs/org_a/repos": () => Response.json(list(added)) });
    renderWithSwr(await RepositoryPage(repoProps("sindresorhus", "is")));
    const generation = screen.getByRole("region", { name: "Generation" });
    expect(within(generation).getByText("Wiki published")).toBeDefined();
    expect(within(generation).getByText("8 Nov 2026, 09:05 UTC").getAttribute("datetime")).toBe(T1);
  });

  it("says when no wiki is served yet, and offers neither the wiki nor a chat", async () => {
    api();
    renderWithSwr(await RepositoryPage(repoProps("acme", "secret")));
    expect(screen.getByRole("heading", { level: 1, name: "acme/secret" })).toBeDefined();
    expect(screen.getByText("Reading the repository and planning the pages.")).toBeDefined();
    const wiki = screen.getByRole("region", { name: "Wiki" });
    expect(within(wiki).getByText("No wiki is published yet.")).toBeDefined();
    expect(screen.queryByRole("link", { name: "Read the wiki" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Chat" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Contents" })).toBeNull();
  });

  it("is not found for a name the Workspace does not hold, before reading anything of it", async () => {
    api();
    expect(await isNotFound(RepositoryPage(repoProps("acme", "gone")))).toBe(true);
    expect(requested().filter((path) => path.startsWith("/api/orgs/"))).toEqual([
      "/api/orgs/org_a/workspace/acme/gone",
    ]);
  });

  it("is not found, without a lookup, for a name a URL parser would collapse", async () => {
    api();
    expect(await isNotFound(RepositoryPage(repoProps("..", "is")))).toBe(true);
    expect(requested().filter((path) => path.startsWith("/api/orgs/"))).toEqual([]);
  });

  it("moves a name spelt in another case permanently to the stored spelling", async () => {
    api();
    expect(await redirectStatusOf(RepositoryPage(repoProps("SindreSorhus", "IS")))).toEqual({
      url: "/repos/sindresorhus/is",
      status: 308,
    });
  });

  it("sends a signed-out visitor to sign in, and back here after", async () => {
    api({ "/api/auth/get-session": () => Response.json(null) });
    expect(await redirectOf(RepositoryPage(repoProps("sindresorhus", "is")))).toBe(
      "/sign-in?next=%2Frepos%2Fsindresorhus%2Fis",
    );
  });
});
