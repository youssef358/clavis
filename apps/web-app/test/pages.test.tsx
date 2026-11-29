import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import HomePage from "@/app/page";
import SignInPage from "@/app/sign-in/page";
import { apiRoutes, incomingRequest, redirectOf, urlOf } from "./helpers/next";
import { INVITATION, accountOf, invitedAccount } from "./helpers/account";

// These pages are Server Components: each test awaits one, as Next does, against a fake
// api-service, and renders what it returns. redirect() is Next's real one; the site's header
// reads the router's pathname, which outside Next is this one.
vi.mock("next/headers", () => ({ headers: vi.fn() }));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  usePathname: () => "/",
}));

const SESSION = {
  session: { id: "s", token: "t", userId: "user_1", expiresAt: "2026-11-15T10:00:00.000Z" },
  user: { id: "user_1", name: "Ada Lovelace", email: "ada@example.com", image: null },
};
/** The account's one Organization, and an account whose invitations wait for its answer. */
const ACCOUNT = accountOf({ id: "org_a", name: "Acme" });
const INVITED = invitedAccount([INVITATION]);

const SHA = "ef35cc3a1b2c3d4e5f60718293a4b5c6d7e8f901";
const REPO_ID = "4f1c2b9e-0d3a-4c55-9e1f-6a7b8c9d0e1f";

/** The listing's first page as the landing reads it: six of 48 public wikis, newest first. */
const SHELF = {
  wikis: [
    "sindresorhus/is",
    "expressjs/express",
    "pallets/flask",
    "vercel/ms",
    "chalk/chalk",
    "tj/commander.js",
  ].map((fullName, index) => ({
    fullName,
    description: `What ${fullName} is for.`,
    language: "TypeScript",
    stars: 1_000 * (index + 1),
    pageCount: 10 + index,
    publishedAt: `2026-11-${18 - index}T09:00:00.000Z`,
  })),
  total: 48,
  nextCursor: "next-page",
};

/** The newest wiki's view, and its first topic page. */
const VIEW = {
  repo: { repoId: REPO_ID, fullName: "sindresorhus/is" },
  revision: {
    revisionId: "9b2f6a1e-3c4d-4e5f-8a9b-0c1d2e3f4a5b",
    commitSha: SHA,
    publishedAt: "2026-11-18T09:00:00.000Z",
    scope: "public",
  },
  pages: [
    { slug: "overview", title: "Overview", summary: "", kind: "overview", position: 0 },
    { slug: "architecture", title: "Architecture", summary: "", kind: "architecture", position: 1 },
    { slug: "type-guards", title: "Type guards", summary: "", kind: "topic", position: 2 },
  ],
};
const TOPIC = {
  wiki: VIEW,
  page: {
    slug: "type-guards",
    title: "Type guards",
    markdown:
      "# Type guards\n\nEvery check narrows its type, so `is.string(x)` lets TypeScript treat `x` as a string.\n\nMore.\n",
    citations: [
      { path: "source/index.ts", startLine: 142, endLine: 188 },
      { path: "source/types.ts", startLine: 1, endLine: 40 },
      { path: "source/utilities.ts", startLine: 5, endLine: 9 },
    ],
    position: 2,
  },
};

/** api-service with public wikis to show: the shelf, the newest wiki and its topic page. */
const PUBLIC = {
  "/api/auth/get-session": () => Response.json(null),
  "/api/public/wikis": () => Response.json(SHELF),
  "/api/public/wiki/sindresorhus/is": () => Response.json(VIEW),
  "/api/public/wiki/sindresorhus/is/pages/type-guards": () => Response.json(TOPIC),
};

/** A card's heading as its text reads, the owner's two-letter tile first. */
const cardHeading = (fullName: string) => `${fullName.slice(0, 2).toUpperCase()}${fullName}`;

const fetchMock = vi.fn<typeof fetch>();

function api(routes: Parameters<typeof apiRoutes>[0]) {
  fetchMock.mockImplementation(apiRoutes(routes));
}

function props(searchParams: Record<string, string | string[]> = {}) {
  return { params: Promise.resolve({}), searchParams: Promise.resolve(searchParams) };
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  incomingRequest("better-auth.session_token=t.sig");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("/", () => {
  it("sends a signed-in user to their Organization's Workspace", async () => {
    api({
      "/api/auth/get-session": () => Response.json(SESSION),
      "/api/account": () => Response.json(ACCOUNT),
    });
    expect(await redirectOf(HomePage(props()))).toBe("/workspace");
  });

  it("sends someone new whose invitations wait for an answer to them, before any Organization", async () => {
    api({
      "/api/auth/get-session": () => Response.json(SESSION),
      "/api/account": () => Response.json(INVITED),
    });
    expect(await redirectOf(HomePage(props()))).toBe("/invitations");
  });

  it("carries the repository to add on to the invitations, for the Workspace after them", async () => {
    api({
      "/api/auth/get-session": () => Response.json(SESSION),
      "/api/account": () => Response.json(INVITED),
    });
    expect(await redirectOf(HomePage(props({ add: " fastify/fastify " })))).toBe(
      "/invitations?add=fastify%2Ffastify",
    );
  });

  it("carries GitHub's update redirect on to the Organization, and nothing else", async () => {
    api({
      "/api/auth/get-session": () => Response.json(SESSION),
      "/api/account": () => Response.json(ACCOUNT),
    });
    expect(await redirectOf(HomePage(props({ github: "updated" })))).toBe(
      "/workspace?github=updated",
    );
    expect(await redirectOf(HomePage(props({ github: "installed", next: "//evil" })))).toBe(
      "/workspace",
    );
  });

  it("carries a repository to add on to the Workspace, beside GitHub's flag", async () => {
    api({
      "/api/auth/get-session": () => Response.json(SESSION),
      "/api/account": () => Response.json(ACCOUNT),
    });
    expect(await redirectOf(HomePage(props({ add: " fastify/fastify " })))).toBe(
      "/workspace?add=fastify%2Ffastify",
    );
    expect(await redirectOf(HomePage(props({ github: "updated", add: "flask" })))).toBe(
      "/workspace?github=updated&add=flask",
    );
    expect(await redirectOf(HomePage(props({ add: "   " })))).toBe("/workspace");
  });

  it("shows a signed-out visitor the landing: the pitch, a search, a real page, the shelf", async () => {
    api(PUBLIC);
    render(await HomePage(props()));
    expect(
      screen.getAllByRole("heading").map((heading) => [heading.tagName, heading.textContent]),
    ).toEqual([
      ["H1", "A wiki for every repository, cited line by line."],
      ["H2", "Public wikis"],
      ...SHELF.wikis.map(({ fullName }) => ["H3", cardHeading(fullName)]),
      ["H2", "How it works"],
      ["H3", "Add a repository"],
      ["H3", "Clavis writes its wiki"],
      ["H3", "Read, follow, ask"],
    ]);
    const main = screen.getByRole("main");
    // The one oxblood element: signing in.
    expect(
      within(main)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Sign in with GitHub"]);
    expect(screen.getByText("to add your own repositories, public or private")).toBeDefined();
    expectSignInAgreement(main);
    expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe("/sign-in");
    expect(main.textContent).toContain(
      "For coding agents, each wiki also publishes llms.txt (at /wiki/<owner>/<repo>/llms.txt), llms-full.txt and every page as markdown.",
    );
  });

  it("carries oxblood on the sign-in button alone", async () => {
    api(PUBLIC);
    render(await HomePage(props()));
    const main = screen.getByRole("main");
    const signIn = within(main).getByRole("button", { name: "Sign in with GitHub" });
    const oxblood = [...main.querySelectorAll("*")]
      .filter((element) =>
        /(^|\s)(text|bg|border)-primary(\s|$)/.test(element.getAttribute("class") ?? ""),
      )
      .filter((element) => !signIn.contains(element));
    expect(oxblood.map((element) => element.outerHTML.slice(0, 80))).toEqual([]);
  });

  it("sends a search to the listing, as /wiki?q=", async () => {
    api(PUBLIC);
    render(await HomePage(props()));
    const search = screen.getByRole("search");
    expect(search.getAttribute("action")).toBe("/wiki");
    const box = within(search).getByRole("searchbox", { name: "Search the public wikis" });
    expect(box.getAttribute("name")).toBe("q");
  });

  it("shows the newest wiki's first topic page: its title, first paragraph and two Citations", async () => {
    api(PUBLIC);
    render(await HomePage(props()));
    const example = screen.getByRole("figure", { name: /newest public wiki/ });
    expect(example.textContent).toContain("sindresorhus/is › Type guards");
    expect(example.querySelector("[aria-hidden]")?.textContent).toBe("›");
    expect(within(example).getByRole("link", { name: "Type guards" }).getAttribute("href")).toBe(
      "/wiki/sindresorhus/is/type-guards",
    );
    expect(example.textContent).toContain(
      "Every check narrows its type, so is.string(x) lets TypeScript treat x as a string.",
    );
    expect(example.textContent).not.toContain("More.");
    expect(example.querySelector("code")?.textContent).toBe("is.string(x)");
    const sources = within(example)
      .getAllByRole("link")
      .filter((link) => link.getAttribute("href")?.startsWith("https://github.com/"));
    expect(sources.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      [
        "source/index.ts:142-188",
        `https://github.com/sindresorhus/is/blob/${SHA}/source/index.ts#L142-L188`,
      ],
      [
        "source/types.ts:1-40",
        `https://github.com/sindresorhus/is/blob/${SHA}/source/types.ts#L1-L40`,
      ],
    ]);
    expect(within(example).getByRole("link", { name: "Read this wiki" }).getAttribute("href")).toBe(
      "/wiki/sindresorhus/is",
    );
  });

  it("wraps a long repository name in the example's breadcrumb instead of widening a phone", async () => {
    // One word too long for a phone's column, with nowhere to break it.
    const fullName = "contoso/an_exceptionally_long_repository_name_without_spaces_at_all";
    const view = { ...VIEW, repo: { ...VIEW.repo, fullName } };
    const newest = { ...SHELF.wikis[0], fullName };
    api({
      "/api/auth/get-session": () => Response.json(null),
      "/api/public/wikis": () =>
        Response.json({ ...SHELF, wikis: [newest, ...SHELF.wikis.slice(1)] }),
      [`/api/public/wiki/${fullName}`]: () => Response.json(view),
      [`/api/public/wiki/${fullName}/pages/type-guards`]: () =>
        Response.json({ ...TOPIC, wiki: view }),
    });
    render(await HomePage(props()));
    const example = screen.getByRole("figure", { name: /newest public wiki/ });
    const breadcrumb = within(example).getByText(fullName, { exact: false });
    expect(breadcrumb.textContent).toBe(`${fullName} › Type guards`);
    expect(breadcrumb.classList.contains("wrap-anywhere")).toBe(true);
  });

  it("puts six public wikis on the shelf, three on a phone, and links to all of them", async () => {
    api(PUBLIC);
    render(await HomePage(props()));
    const shelf = screen.getByRole("region", { name: "Public wikis" });
    const cards = within(shelf).getAllByRole("listitem");
    expect(cards.map((card) => card.className.includes("max-md:hidden"))).toEqual([
      false,
      false,
      false,
      true,
      true,
      true,
    ]);
    expect(within(shelf).getByRole("link", { name: "Browse all 48" }).getAttribute("href")).toBe(
      "/wiki",
    );
  });

  it("reads the public wikis with no session, and only the shelf's six", async () => {
    api(PUBLIC);
    render(await HomePage(props()));
    const publicReads = fetchMock.mock.calls
      .map(([input, init]) => ({
        url: new URL(urlOf(input)),
        cookie: new Headers(init?.headers).get("cookie"),
      }))
      .filter(({ url }) => url.pathname.startsWith("/api/public/"))
      .map(({ url, cookie }) => [`${url.pathname}${url.search}`, cookie]);
    expect(publicReads).toEqual([
      ["/api/public/wikis?limit=6", null],
      ["/api/public/wiki/sindresorhus/is", null],
      ["/api/public/wiki/sindresorhus/is/pages/type-guards", null],
    ]);
  });

  it("shows the illustration and no shelf while there is no public wiki", async () => {
    api({ ...PUBLIC, "/api/public/wikis": () => Response.json({ ...SHELF, wikis: [], total: 0 }) });
    render(await HomePage(props()));
    expect(screen.getByRole("figure", { name: /example page/i })).toBeDefined();
    expect(screen.queryByRole("region", { name: "Public wikis" })).toBeNull();
    expect(screen.getByRole("search")).toBeDefined();
  });

  it.each([
    ["the view read fails", "/api/public/wiki/sindresorhus/is"],
    ["the page read fails", "/api/public/wiki/sindresorhus/is/pages/type-guards"],
  ])("keeps the shelf and shows the illustration when %s", async (_name, path) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    api({ ...PUBLIC, [path]: () => Response.json({ error: "boom" }, { status: 500 }) });
    render(await HomePage(props()));
    expect(screen.getByRole("figure", { name: /example page/i })).toBeDefined();
    expect(screen.getByRole("region", { name: "Public wikis" })).toBeDefined();
    expect(error).toHaveBeenCalledWith(
      expect.stringMatching(/^Could not read the landing's example page: \w+ \(500\)$/),
    );
    error.mockRestore();
  });

  it("keeps the shelf and shows the illustration when the listed page is gone", async () => {
    api({
      ...PUBLIC,
      "/api/public/wiki/sindresorhus/is/pages/type-guards": () =>
        Response.json({ error: "not_found" }, { status: 404 }),
    });
    render(await HomePage(props()));
    expect(screen.getByRole("figure", { name: /example page/i })).toBeDefined();
    expect(screen.getByRole("region", { name: "Public wikis" })).toBeDefined();
  });

  it("keeps the shelf but shows the illustration when the newest wiki has no topic page", async () => {
    api({
      ...PUBLIC,
      "/api/public/wiki/sindresorhus/is": () =>
        Response.json({ ...VIEW, pages: VIEW.pages.slice(0, 2) }),
    });
    render(await HomePage(props()));
    expect(screen.getByRole("figure", { name: /example page/i })).toBeDefined();
    expect(screen.getByRole("region", { name: "Public wikis" })).toBeDefined();
  });

  it("shows the landing, not an error, when the API is down", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    render(await HomePage(props()));
    expect(screen.getByRole("button", { name: "Sign in with GitHub" })).toBeDefined();
    expect(screen.getByRole("figure", { name: /example page/i })).toBeDefined();
    expect(screen.queryByRole("region", { name: "Public wikis" })).toBeNull();
  });
});

/** The sentence beside a sign-in button, with its two links, inside `within`. */
function expectSignInAgreement(scope: HTMLElement): void {
  const sentence = within(scope).getByText(/By signing in you agree to/);
  expect(sentence.textContent).toBe("By signing in you agree to the Terms and the Privacy policy.");
  expect(
    within(sentence)
      .getAllByRole("link")
      .map((link) => [link.textContent, link.getAttribute("href")]),
  ).toEqual([
    ["Terms", "/terms"],
    ["Privacy policy", "/privacy"],
  ]);
}

describe("/sign-in", () => {
  it("offers GitHub sign-in to a signed-out visitor", async () => {
    api({ "/api/auth/get-session": () => Response.json(null) });
    render(await SignInPage(props({ next: "/workspace" })));
    expect(screen.getByRole("heading", { name: "Sign in to Clavis" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Sign in with GitHub" })).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText(/Signing in creates your account/).textContent).toContain(
      "creates your account and its Organization, whose Workspace you add repositories to",
    );
    expectSignInAgreement(document.body);
    expect(document.querySelector('[aria-hidden="true"] svg')).not.toBeNull();
  });

  it("sends a user who is already signed in where they were going", async () => {
    api({ "/api/auth/get-session": () => Response.json(SESSION) });
    expect(await redirectOf(SignInPage(props({ next: "/settings" })))).toBe("/settings");
  });

  it("never redirects off the site, whatever next says", async () => {
    api({ "/api/auth/get-session": () => Response.json(SESSION) });
    for (const next of ["https://evil.example/", "//evil.example", "/\\evil.example"]) {
      expect(await redirectOf(SignInPage(props({ next }))), next).toBe("/");
    }
    expect(await redirectOf(SignInPage(props({ next: ["/orgs/a", "/orgs/b"] })))).toBe("/");
  });

  it("says that the last attempt failed, without repeating what GitHub sent", async () => {
    api({ "/api/auth/get-session": () => Response.json(null) });
    render(
      await SignInPage(
        props({ error: "access_denied", error_description: "<b>The user denied</b>" }),
      ),
    );
    expect(screen.getByRole("alert").textContent).toBe(
      "Signing in with GitHub did not complete. Try again.",
    );
    expect(document.body.textContent).not.toContain("The user denied");
  });
});
