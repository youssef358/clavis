import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import OrgWikiPage, {
  generateMetadata as orgWikiMetadata,
} from "@/app/(member)/repos/[owner]/[repo]/wiki/[[...slug]]/page";
import PublicWikiPage, {
  generateMetadata as publicWikiMetadata,
} from "@/app/wiki/[owner]/[repo]/[[...slug]]/page";
import { ApiError } from "@/lib/api/errors";
import {
  apiRoutes,
  incomingRequest,
  isNotFound,
  redirectOf,
  redirectStatusOf,
  urlOf,
} from "./helpers/next";
import { accountOf, invitedAccount } from "./helpers/account";
import { workspaceEntry } from "./helpers/workspace";

// Both routes are Server Components: each test awaits one, as Next does, against a fake
// api-service reached through the real apiGet, and renders what it returns. notFound(),
// redirect() and permanentRedirect() are Next's own.
vi.mock("next/headers", () => ({ headers: vi.fn() }));
// The question box starts a chat through the router; notFound() and redirect() stay Next's.
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
}));

const COOKIE = "better-auth.session_token=t.sig";
const SHA = "3f786850e387550fdab836ed7e6dc881de23001b";
const REPO_ID = "4f1c2b9e-0d3a-4c55-9e1f-6a7b8c9d0e1f";
const PUBLIC_API = "/api/public/wiki/acme/widgets";
const ORG_API = `/api/orgs/org_a/repos/${REPO_ID}/wiki`;
/** api-service's lookup of the Workspace entry a member's wiki address names. */
const LOOKUP = "/api/orgs/org_a/workspace/acme/widgets";

const SESSION = {
  session: { id: "s", token: "t", userId: "user_1", expiresAt: "2026-11-15T10:00:00.000Z" },
  user: { id: "user_1", name: "Ada Lovelace", email: "ada@example.com", image: null },
};
const ACCOUNT = accountOf({ id: "org_a", name: "Acme" });

/** api-service's wiki view and two of its pages, as its wiki routes send them. */
function wiki(fullName = "acme/widgets", scope: "public" | "org" = "public") {
  const view = {
    repo: { repoId: REPO_ID, fullName },
    revision: {
      revisionId: "9b2f6a1e-3c4d-4e5f-8a9b-0c1d2e3f4a5b",
      commitSha: SHA,
      publishedAt: "2026-11-08T10:15:00.000Z",
      scope,
    },
    pages: [
      {
        slug: "overview",
        title: "Overview",
        summary: "What it is.",
        kind: "overview",
        position: 0,
      },
      {
        slug: "architecture",
        title: "Architecture",
        summary: "How it fits.",
        kind: "architecture",
        position: 1,
      },
    ],
  };
  const page = (slug: string, position: number) => ({
    wiki: view,
    page: {
      slug,
      title: view.pages[position]?.title ?? slug,
      markdown: `# ${view.pages[position]?.title ?? slug}\n\nThe ${slug} page.\n`,
      citations: [{ path: "src/index.ts", startLine: 1, endLine: 5 }],
      position,
    },
  });
  return { view, overview: page("overview", 0), architecture: page("architecture", 1) };
}

const NO_WIKI = { error: "no_wiki", message: "This repository has no published wiki yet." };

const fetchMock = vi.fn<typeof fetch>();

function api(routes: Parameters<typeof apiRoutes>[0]) {
  fetchMock.mockImplementation(apiRoutes(routes));
}

/** The api-service paths requested, in order, and whether each carried the cookie. */
function requests() {
  return fetchMock.mock.calls.map(([input, init]) => ({
    path: new URL(urlOf(input)).pathname,
    cookie: new Headers(init?.headers).get("cookie"),
  }));
}

/** The requests for the wiki itself: neither the session nor the account. */
function wikiRequests() {
  return requests().filter(({ path }) => !path.startsWith("/api/auth/") && path !== "/api/account");
}

function publicProps(owner: string, repo: string, slug?: string[]) {
  return {
    params: Promise.resolve({ owner, repo, ...(slug ? { slug } : {}) }),
    searchParams: Promise.resolve({}),
  };
}

function orgProps(owner: string, repo: string, slug?: string[]) {
  return {
    params: Promise.resolve({ owner, repo, ...(slug ? { slug } : {}) }),
    searchParams: Promise.resolve({}),
  };
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  // A signed-in reader: the public routes must not pass this cookie on.
  incomingRequest(COOKIE);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("/wiki/[owner]/[repo]/[[...slug]]", () => {
  it("renders the first page of the TOC at the base URL, without the reader's cookie", async () => {
    const { view, overview } = wiki();
    api({
      [PUBLIC_API]: () => Response.json(view),
      [`${PUBLIC_API}/pages/overview`]: () => Response.json(overview),
    });
    render(await PublicWikiPage(publicProps("acme", "widgets")));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Overview");
    expect(screen.getByRole("link", { current: "page" }).getAttribute("href")).toBe(
      "/wiki/acme/widgets/overview",
    );
    expect(wikiRequests()).toEqual([
      { path: PUBLIC_API, cookie: null },
      { path: `${PUBLIC_API}/pages/overview`, cookie: null },
    ]);
    // The cookie goes only to the session read, which decides the page's frame and offer.
    expect(requests().filter(({ cookie }) => cookie !== null)).toEqual([
      { path: "/api/auth/get-session", cookie: COOKIE },
    ]);
  });

  it("renders a page by its slug with one request", async () => {
    api({ [`${PUBLIC_API}/pages/architecture`]: () => Response.json(wiki().architecture) });
    render(await PublicWikiPage(publicProps("acme", "widgets", ["architecture"])));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Architecture");
    expect(wikiRequests()).toEqual([{ path: `${PUBLIC_API}/pages/architecture`, cookie: null }]);
  });

  /** A signed-in member of org_a reading the public wiki; `routes` add or replace answers. */
  function member(routes: Parameters<typeof apiRoutes>[0]) {
    const { view, overview, architecture } = wiki();
    api({
      "/api/auth/get-session": () => Response.json(SESSION),
      "/api/account": () => Response.json(ACCOUNT),
      [PUBLIC_API]: () => Response.json(view),
      [`${PUBLIC_API}/pages/overview`]: () => Response.json(overview),
      [`${PUBLIC_API}/pages/architecture`]: () => Response.json(architecture),
      ...routes,
    });
  }

  /** The question box, offered with the line saying asking adds the repository. */
  function expectAddingBox() {
    const box = screen.getByRole("textbox", { name: "Your question" });
    const hint = screen.getByText("Asking adds acme/widgets to your Workspace");
    expect(hint.id).not.toBe("");
    expect(box.getAttribute("aria-describedby")?.split(" ")).toContain(hint.id);
    expect(screen.getByRole("button", { name: "Ask" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Sign in to ask" })).toBeNull();
  }

  it("sends a member whose Workspace holds the repository to their own address with a temporary redirect", async () => {
    member({ [LOOKUP]: () => Response.json(workspaceEntry("acme/widgets", REPO_ID)) });
    expect(
      await redirectStatusOf(PublicWikiPage(publicProps("acme", "widgets", ["architecture"]))),
    ).toEqual({ url: "/repos/acme/widgets/wiki/architecture", status: 307 });
    expect(await redirectStatusOf(PublicWikiPage(publicProps("acme", "widgets")))).toEqual({
      url: "/repos/acme/widgets/wiki",
      status: 307,
    });
    // The lookup, after the page is read, carries the member's cookie; the wiki's reads never do.
    expect(wikiRequests()).toEqual([
      { path: `${PUBLIC_API}/pages/architecture`, cookie: null },
      { path: LOOKUP, cookie: COOKIE },
      { path: PUBLIC_API, cookie: null },
      { path: `${PUBLIC_API}/pages/overview`, cookie: null },
      { path: LOOKUP, cookie: COOKIE },
    ]);
  });

  it("sends that member to the name as their Workspace stores it", async () => {
    member({ [LOOKUP]: () => Response.json(workspaceEntry("Acme/Widgets", REPO_ID)) });
    expect(
      await redirectStatusOf(PublicWikiPage(publicProps("acme", "widgets", ["architecture"]))),
    ).toEqual({ url: "/repos/Acme/Widgets/wiki/architecture", status: 307 });
  });

  it("offers a member whose Workspace lacks the repository to ask, which adds it", async () => {
    member({});
    render(await PublicWikiPage(publicProps("acme", "widgets", ["architecture"])));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Architecture");
    expectAddingBox();
    expect(screen.getByRole("button", { name: "Ask without the page Architecture" })).toBeDefined();
    expect(wikiRequests()).toEqual([
      { path: `${PUBLIC_API}/pages/architecture`, cookie: null },
      { path: LOOKUP, cookie: COOKIE },
    ]);
  });

  it("offers the same to a member whose Workspace holds another repository under that name", async () => {
    const other = "0b6c3d1e-6f1a-4f43-9a4e-0d2a7c1b9e02";
    member({ [LOOKUP]: () => Response.json(workspaceEntry("acme/widgets", other)) });
    render(await PublicWikiPage(publicProps("acme", "widgets", ["architecture"])));
    expectAddingBox();
  });

  it("reads a lookup that fails as not in the Workspace: the page renders, with the box", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    onTestFinished(() => log.mockRestore());
    member({ [LOOKUP]: () => new Response("upstream", { status: 500 }) });
    render(await PublicWikiPage(publicProps("acme", "widgets", ["architecture"])));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Architecture");
    expectAddingBox();
    expect(log).toHaveBeenCalledExactlyOnceWith(
      "Could not read the reader's Workspace entry: http_500 (500)",
    );
  });

  it("offers an account with no Organization yet nothing: no box, no sign-in", async () => {
    member({ "/api/account": () => Response.json(invitedAccount([])) });
    render(await PublicWikiPage(publicProps("acme", "widgets", ["architecture"])));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Architecture");
    expect(screen.queryByRole("textbox", { name: "Your question" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Sign in to ask" })).toBeNull();
    expect(wikiRequests()).toEqual([{ path: `${PUBLIC_API}/pages/architecture`, cookie: null }]);
  });

  it("offers a visitor the question box, whose Ask signs in first, with no breadcrumbs", async () => {
    api({ [`${PUBLIC_API}/pages/architecture`]: () => Response.json(wiki().architecture) });
    render(await PublicWikiPage(publicProps("acme", "widgets", ["architecture"])));
    expect(screen.getByRole("textbox", { name: "Your question" }).getAttribute("placeholder")).toBe(
      "Ask about acme/widgets",
    );
    expect(screen.getByRole("button", { name: "Ask without the page Architecture" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Sign in to ask" })).toHaveProperty(
      "disabled",
      false,
    );
    expect(screen.queryByRole("link", { name: "Sign in to ask" })).toBeNull();
    expect(screen.queryByText(/Asking adds/)).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Breadcrumb" })).toBeNull();
    expect(document.body.textContent).toContain("Generated from 3f78685");
  });

  it("moves a name in another case to the repository's own, permanently", async () => {
    const { view, overview, architecture } = wiki("Acme/Widgets");
    api({
      "/api/public/wiki/acme/WIDGETS": () => Response.json(view),
      "/api/public/wiki/acme/WIDGETS/pages/overview": () => Response.json(overview),
      "/api/public/wiki/acme/WIDGETS/pages/architecture": () => Response.json(architecture),
    });
    expect(await redirectOf(PublicWikiPage(publicProps("acme", "WIDGETS")))).toBe(
      "/wiki/Acme/Widgets",
    );
    const page = PublicWikiPage(publicProps("acme", "WIDGETS", ["architecture"]));
    expect(await redirectOf(page)).toBe("/wiki/Acme/Widgets/architecture");
    expect(await redirectStatusOf(PublicWikiPage(publicProps("acme", "WIDGETS")))).toEqual({
      url: "/wiki/Acme/Widgets",
      status: 308,
    });
  });

  it("is not found when api-service serves nothing there", async () => {
    api({
      [PUBLIC_API]: () => Response.json(NO_WIKI, { status: 404 }),
      [`${PUBLIC_API}/pages/overview`]: () => Response.json(NO_WIKI, { status: 404 }),
    });
    expect(await isNotFound(PublicWikiPage(publicProps("acme", "widgets")))).toBe(true);
    const page = PublicWikiPage(publicProps("acme", "widgets", ["overview"]));
    expect(await isNotFound(page)).toBe(true);
  });

  it("is not found, without asking api-service, for a URL that cannot name a page", async () => {
    api({});
    for (const slug of [["overview", "extra"], ["Overview"], ["llms.txt"]]) {
      const page = PublicWikiPage(publicProps("acme", "widgets", slug));
      expect(await isNotFound(page), slug.join("/")).toBe(true);
    }
    expect(await isNotFound(PublicWikiPage(publicProps("acme", "..")))).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails, rather than reads as missing, when api-service fails", async () => {
    api({ [`${PUBLIC_API}/pages/overview`]: () => new Response("upstream", { status: 500 }) });
    await expect(
      PublicWikiPage(publicProps("acme", "widgets", ["overview"])),
    ).rejects.toBeInstanceOf(ApiError);
  });

  it("titles the page '<title> · <owner>/<repo>' with its TOC summary", async () => {
    api({ [`${PUBLIC_API}/pages/architecture`]: () => Response.json(wiki().architecture) });
    expect(await publicWikiMetadata(publicProps("acme", "widgets", ["architecture"]))).toEqual({
      title: "Architecture · acme/widgets",
      description: "How it fits.",
    });
  });
});

describe("/repos/[owner]/[repo]/wiki/[[...slug]]", () => {
  function signedIn(routes: Parameters<typeof apiRoutes>[0]) {
    api({
      "/api/auth/get-session": () => Response.json(SESSION),
      "/api/account": () => Response.json(ACCOUNT),
      [LOOKUP]: () => Response.json(workspaceEntry("acme/widgets", REPO_ID)),
      ...routes,
    });
  }

  it("renders the first page for a member, forwarding the cookie to every request", async () => {
    const { view, overview } = wiki("acme/widgets", "org");
    signedIn({
      [ORG_API]: () => Response.json(view),
      [`${ORG_API}/pages/overview`]: () => Response.json(overview),
    });
    render(await OrgWikiPage(orgProps("acme", "widgets")));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Overview");
    // A member's raw files keep the ids' address, which next.config.ts rewrites.
    expect(screen.getByRole("link", { name: "llms.txt" }).getAttribute("href")).toBe(
      `/orgs/org_a/repos/${REPO_ID}/wiki/llms.txt`,
    );
    expect(requests()).toEqual([
      { path: "/api/auth/get-session", cookie: COOKIE },
      { path: "/api/account", cookie: COOKIE },
      { path: LOOKUP, cookie: COOKIE },
      { path: ORG_API, cookie: COOKIE },
      { path: `${ORG_API}/pages/overview`, cookie: COOKIE },
    ]);
  });

  it("renders a page by its slug", async () => {
    signedIn({ [`${ORG_API}/pages/architecture`]: () => Response.json(wiki().architecture) });
    render(await OrgWikiPage(orgProps("acme", "widgets", ["architecture"])));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Architecture");
    expect(requests().at(-1)).toEqual({ path: `${ORG_API}/pages/architecture`, cookie: COOKIE });
  });

  it("sets the page under its breadcrumbs, says which wiki it is, and offers to ask", async () => {
    signedIn({
      [`${ORG_API}/pages/architecture`]: () =>
        Response.json(wiki("acme/widgets", "org").architecture),
    });
    render(await OrgWikiPage(orgProps("acme", "widgets", ["architecture"])));
    const trail = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(
      ["Workspace", "acme/widgets", "Wiki"].map((name) =>
        within(trail).getByRole("link", { name }).getAttribute("href"),
      ),
    ).toEqual(["/workspace", "/repos/acme/widgets", "/repos/acme/widgets/wiki"]);
    const current = within(trail).getByText("Architecture");
    expect(current.closest("[aria-current=page]")).not.toBeNull();
    expect(current.closest("a")).toBeNull();
    expect(document.body.textContent).toContain(
      "This Organization's own wiki: only its members can read it.",
    );
    // The page ends with the question box, about this page.
    expect(screen.getByRole("textbox", { name: "Your question" }).getAttribute("placeholder")).toBe(
      "Ask about acme/widgets",
    );
    expect(screen.getByRole("button", { name: "Ask without the page Architecture" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Sign in to ask" })).toBeNull();
  });

  it("sends a signed-out reader to sign in, and back to this page", async () => {
    api({ "/api/auth/get-session": () => Response.json(null) });
    expect(await redirectOf(OrgWikiPage(orgProps("acme", "widgets", ["architecture"])))).toBe(
      `/sign-in?next=${encodeURIComponent("/repos/acme/widgets/wiki/architecture")}`,
    );
  });

  it("sends a signed-out reader to sign in before reading the slug, whatever it is", async () => {
    api({ "/api/auth/get-session": () => Response.json(null) });
    expect(await redirectOf(OrgWikiPage(orgProps("acme", "widgets", ["a b", "Up"])))).toBe(
      `/sign-in?next=${encodeURIComponent("/repos/acme/widgets/wiki/a%20b/Up")}`,
    );
  });

  it("is not found for a repository outside the Workspace, before any wiki request", async () => {
    signedIn({});
    expect(await isNotFound(OrgWikiPage(orgProps("acme", "gone")))).toBe(true);
    expect(requests().map((request) => request.path)).toEqual([
      "/api/auth/get-session",
      "/api/account",
      "/api/orgs/org_a/workspace/acme/gone",
    ]);
  });

  it("moves a name spelt in another case permanently to the stored spelling, keeping the page", async () => {
    signedIn({
      "/api/orgs/org_a/workspace/ACME/Widgets": () =>
        Response.json(workspaceEntry("acme/widgets", REPO_ID)),
    });
    expect(
      await redirectStatusOf(OrgWikiPage(orgProps("ACME", "Widgets", ["architecture"]))),
    ).toEqual({ url: "/repos/acme/widgets/wiki/architecture", status: 308 });
    expect(await redirectStatusOf(OrgWikiPage(orgProps("ACME", "Widgets")))).toEqual({
      url: "/repos/acme/widgets/wiki",
      status: 308,
    });
    expect(wikiRequests().some(({ path }) => path.startsWith(ORG_API))).toBe(false);
  });

  it("is not found when the repository is outside the Workspace or has no wiki", async () => {
    signedIn({
      [ORG_API]: () =>
        Response.json(
          { error: "not_in_workspace", message: "This repository is not in the Workspace." },
          { status: 404 },
        ),
      [`${ORG_API}/pages/overview`]: () => Response.json(NO_WIKI, { status: 404 }),
    });
    expect(await isNotFound(OrgWikiPage(orgProps("acme", "widgets")))).toBe(true);
    expect(await isNotFound(OrgWikiPage(orgProps("acme", "widgets", ["overview"])))).toBe(true);
    expect(await isNotFound(OrgWikiPage(orgProps("acme", "widgets", ["a", "b"])))).toBe(true);
  });

  it("titles the page like a public one", async () => {
    signedIn({ [`${ORG_API}/pages/architecture`]: () => Response.json(wiki().architecture) });
    expect(await orgWikiMetadata(orgProps("acme", "widgets", ["architecture"]))).toEqual({
      title: "Architecture · acme/widgets",
      description: "How it fits.",
    });
  });
});
