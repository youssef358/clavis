import { expect, test, type Page, type TestInfo } from "@playwright/test";
import {
  ASKING_ORG,
  CHAT_QUESTION,
  CHAT_SESSION_IDS,
  EMPTY_ORG,
  NEW_QUESTION,
  ORG,
  PUBLIC_WIKIS,
  REPO_IDS,
  WIKI,
} from "./fixtures";
import {
  collectErrors,
  expectFocusVisible,
  expectNoAxeViolations,
  expectNoHorizontalScroll,
  isPhone,
  saveScreenshot,
  signIn,
} from "./helpers";
import { FAILING_SEARCH } from "./stub-api";

// The public listing and the landing that leads to it, for a visitor and for a member, in both
// projects of playwright.config.ts (a desktop in light, a 360 px phone in dark); then, on the
// desktop alone, the member's addresses (an old one, one spelt in another case, a public wiki's
// for a member whose Workspace holds it) and asking from a public wiki, for a visitor who signs
// in and for a member whose Workspace lacks the repository.

const SEARCH = { name: "Search the public wikis" } as const;

/** A public wiki page, and the same page at a member's own address. */
const PUBLIC_PAGE = "/wiki/acme/widgets/architecture";
const OWN_PAGE = "/repos/acme/widgets/wiki/architecture";

/** What the box says to a member whose Workspace lacks the repository. */
const ADDS = "Asking adds acme/widgets to your Workspace";

/** Why the addresses' and the asking flows run on the desktop alone: neither depends on width. */
const DESKTOP_ONLY = "the flows run once, on the desktop";

/**
 * The Organization's sections: in the header or, on a phone, in its menu (opened here), which
 * is headed by the Organization's name.
 */
async function organizationSections(page: Page, info: TestInfo, name: string = ORG.name) {
  if (!isPhone(info)) return page.getByRole("navigation", { name: "Organization" });
  await page.getByRole("button", { name: "Menu" }).click();
  return page.getByRole("dialog", { name }).getByRole("navigation", { name: "Organization" });
}

test("the listing filters as you type and keeps the words in the address, in place", async ({
  page,
}) => {
  const errors = collectErrors(page);
  await page.goto("/wiki");
  const cards = page.getByRole("main").getByRole("listitem");
  await expect(cards).toHaveCount(30);
  await expect(page.getByRole("status")).toHaveText(`${PUBLIC_WIKIS.length} wikis`);
  const entries = await page.evaluate(() => window.history.length);

  // Typed key by key, so the box has the focus while the server renders the search.
  const box = page.getByRole("searchbox", SEARCH);
  await box.pressSequentially("widgets", { delay: 40 });
  await expect(page).toHaveURL(/\/wiki\?q=widgets$/);
  await expect(cards).toHaveCount(1);
  await expect(box).toBeFocused();
  await expect(page.getByRole("status")).toHaveText("1 wiki");
  await expect(page.getByRole("link", { name: WIKI.repo.fullName, exact: true })).toHaveAttribute(
    "href",
    "/wiki/acme/widgets",
  );
  expect(await page.evaluate(() => window.history.length)).toBe(entries);

  // The address holds the search: a reload shows it again.
  await page.reload();
  await expect(page.getByRole("searchbox", SEARCH)).toHaveValue("widgets");
  await expect(cards).toHaveCount(1);
  expect(errors).toEqual([]);
});

test("a search that finds nothing offers a visitor to sign in and add the repository", async ({
  page,
}) => {
  await page.goto("/wiki?q=fastify");
  await expect(
    page.getByRole("heading", { level: 2, name: "No public wiki matches “fastify”" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in to add it" })).toBeVisible();
});

test("a pasted address that matches nothing wraps inside a phone's width", async ({
  page,
}, info) => {
  test.skip(!isPhone(info), "the page scrolls sideways only where it is narrow");
  await page.goto("/wiki?q=https://github.com/facebookresearch/segment-anything");
  await expect(
    page.getByRole("heading", {
      level: 2,
      name: "No public wiki matches “https://github.com/facebookresearch/segment-anything”",
    }),
  ).toBeVisible();
  await expectNoHorizontalScroll(page);
});

test("Show more adds the next wikis and moves focus to the first one it added", async ({
  page,
}) => {
  const errors = collectErrors(page);
  await page.goto("/wiki");
  const cards = page.getByRole("main").getByRole("listitem");
  await expect(cards).toHaveCount(30);
  await page.getByRole("button", { name: "Show more" }).click();
  await expect(cards).toHaveCount(PUBLIC_WIKIS.length);
  await expect(
    page.getByRole("link", { name: PUBLIC_WIKIS[30]!.fullName, exact: true }),
  ).toBeFocused();
  await expect(page.getByRole("button", { name: "Show more" })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("Show more keeps a search", async ({ page }) => {
  const errors = collectErrors(page);
  // "a" is in every wiki's name or description, so the search has a second page.
  await page.goto("/wiki?q=a");
  const matching = PUBLIC_WIKIS.filter((wiki) =>
    `${wiki.fullName} ${wiki.description ?? ""}`.toLowerCase().includes("a"),
  );
  expect(matching.length).toBeGreaterThan(30);
  const cards = page.getByRole("main").getByRole("listitem");
  await expect(cards).toHaveCount(30);
  // The browser's own request for the next page carries the search.
  const asked = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return (
      url.pathname === "/api/public/wikis" &&
      url.searchParams.get("cursor") !== null &&
      url.searchParams.get("q") === "a"
    );
  });
  await page.getByRole("button", { name: "Show more" }).click();
  await asked;
  await expect(cards).toHaveCount(matching.length);
  await expect(page).toHaveURL(/\/wiki\?q=a$/);
  await expect(page.getByRole("searchbox", SEARCH)).toHaveValue("a");
  expect(errors).toEqual([]);
});

test("the landing's search opens the listing with its words", async ({ page }) => {
  await page.goto("/");
  const box = page.getByRole("searchbox", SEARCH);
  await box.fill("widgets");
  await box.press("Enter");
  await expect(page).toHaveURL(/\/wiki\?q=widgets$/);
  await expect(page.getByRole("heading", { level: 1, name: "Public wikis" })).toBeVisible();
  await expect(page.getByRole("searchbox", SEARCH)).toHaveValue("widgets");
});

test("the landing shows a real wiki page and the newest public wikis", async ({ page }, info) => {
  await page.goto("/");
  const example = page.getByRole("figure", { name: /newest public wiki/ });
  await expect(example.getByRole("link", { name: "Request routing" })).toHaveAttribute(
    "href",
    "/wiki/acme/widgets/request-routing",
  );
  await expect(example.getByRole("link", { name: "src/router.ts:12-40" })).toBeVisible();
  const shelf = page.getByRole("region", { name: "Public wikis" });
  await expect(shelf.locator("li")).toHaveCount(6);
  // A phone shows three of them.
  await expect(shelf.getByRole("listitem")).toHaveCount(isPhone(info) ? 3 : 6);
  await expect(
    shelf.getByRole("link", { name: `Browse all ${PUBLIC_WIKIS.length}` }),
  ).toBeVisible();
});

test("a member reads the listing and a public wiki under their Organization's header", async ({
  page,
  context,
}, info) => {
  const errors = collectErrors(page);
  // Nora's Workspace lacks acme/widgets, so its public wiki is where she reads it.
  await signIn(context, "nora");
  await page.goto("/wiki");
  await expect(page.getByRole("button", { name: "Account: Nora Northwind" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in" })).toHaveCount(0);

  const sections = await organizationSections(page, info, EMPTY_ORG.name);
  await expect(sections.getByRole("link", { name: "Public wikis" })).toHaveAttribute(
    "aria-current",
    "page",
  );

  // The Organization's "Public wikis" clears a search, as the site's does.
  await page.goto("/wiki?q=widgets");
  const cards = page.getByRole("main").getByRole("listitem");
  await expect(page.getByRole("searchbox", SEARCH)).toHaveValue("widgets");
  await expect(cards).toHaveCount(1);
  const again = await organizationSections(page, info, EMPTY_ORG.name);
  await again.getByRole("link", { name: "Public wikis" }).click();
  await expect(page).toHaveURL(/\/wiki$/);
  await expect(page.getByRole("searchbox", SEARCH)).toHaveValue("");
  await expect(cards).toHaveCount(30);

  await page.goto(PUBLIC_PAGE);
  await expect(page).toHaveURL(PUBLIC_PAGE);
  await expect(page.getByRole("heading", { level: 1, name: "Architecture" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Account: Nora Northwind" })).toBeVisible();
  // A member asks here, and is told the Ask adds the repository: no sign-in is asked of her.
  await expect(page.getByRole("button", { name: "Ask", exact: true })).toBeVisible();
  await expect(page.getByText(ADDS, { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in to ask" })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("a member adds a repository no wiki matches", async ({ page, context }) => {
  await signIn(context);
  await page.goto("/wiki?q=fastify");
  await page.getByRole("link", { name: "Add it to your Workspace" }).click();
  // The add form is filled in, not submitted: the stub serves no add that generates.
  await expect(page).toHaveURL("/workspace?add=fastify");
  await expect(page.getByRole("textbox", { name: "Repository" })).toHaveValue("fastify");
});

test("after a search, a card and Back, the box, the list and the address agree", async ({
  page,
}) => {
  const errors = collectErrors(page);
  await page.goto("/wiki");
  const cards = page.getByRole("main").getByRole("listitem");
  await page.getByRole("searchbox", SEARCH).fill("widgets");
  await expect(page).toHaveURL(/\/wiki\?q=widgets$/);
  await expect(cards).toHaveCount(1);

  await page.getByRole("link", { name: WIKI.repo.fullName, exact: true }).click();
  await expect(page).toHaveURL(/\/wiki\/acme\/widgets$/);
  await page.goBack();

  await expect(page).toHaveURL(/\/wiki\?q=widgets$/);
  await expect(page.getByRole("searchbox", SEARCH)).toHaveValue("widgets");
  await expect(cards).toHaveCount(1);
  expect(errors).toEqual([]);
});

test("the header's Public wikis link clears a search", async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto("/wiki");
  const cards = page.getByRole("main").getByRole("listitem");
  await page.getByRole("searchbox", SEARCH).fill("widgets");
  await expect(page).toHaveURL(/\/wiki\?q=widgets$/);
  await expect(cards).toHaveCount(1);

  await page.getByRole("banner").getByRole("link", { name: "Public wikis" }).click();

  await expect(page).toHaveURL(/\/wiki$/);
  await expect(page.getByRole("searchbox", SEARCH)).toHaveValue("");
  await expect(cards).toHaveCount(30);
  expect(errors).toEqual([]);
});

for (const reader of [
  { name: "a visitor", signedIn: false },
  { name: "a member", signedIn: true },
] as const) {
  test(`a missing public wiki keeps the reader's frame, for ${reader.name}`, async ({
    page,
    context,
  }, info) => {
    if (reader.signedIn) await signIn(context);
    const response = await page.goto("/wiki/acme/other");
    expect(response?.status()).toBe(404);
    await expect(page.getByRole("heading", { level: 1, name: "Page not found" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Browse the public wikis" })).toHaveAttribute(
      "href",
      "/wiki",
    );
    const header = page.getByRole("banner");
    if (reader.signedIn) {
      await expect(page.getByRole("button", { name: "Account: Ada Lovelace" })).toBeVisible();
      await expect(page.getByRole("link", { name: "Sign in" })).toHaveCount(0);
    } else {
      await expect(header.getByRole("link", { name: "Sign in" })).toHaveAttribute(
        "href",
        "/sign-in",
      );
    }
    await expect(page.locator("main#main")).toHaveCount(1);
    if (isPhone(info)) await expectNoHorizontalScroll(page);
    await expectNoAxeViolations(page);
    await expectFocusVisible(page);
    await saveScreenshot(
      page,
      info,
      reader.signedIn ? "public-not-found-member" : "public-not-found",
    );
  });
}

test("a failed search recovers from the header's link", async ({ page }) => {
  // The stub fails the listing's call on purpose. The call that fails is the server's, made
  // while it renders the page; the server logs it and the browser may report the failed render.
  // This case asserts its own steps, not an empty console.
  await page.goto("/wiki");
  await page.getByRole("searchbox", SEARCH).pressSequentially(FAILING_SEARCH, { delay: 40 });
  const heading = page.getByRole("heading", { level: 1, name: "Something went wrong" });
  await expect(heading).toBeVisible();
  await expect(heading).toBeFocused();

  await page.getByRole("banner").getByRole("link", { name: "Public wikis" }).click();

  await expect(page).toHaveURL(/\/wiki$/);
  await expect(page.getByRole("main").getByRole("listitem")).toHaveCount(30);
});

test("an old address moves to the page's new one, for its Organization's member alone", async ({
  page,
  context,
}, info) => {
  test.skip(isPhone(info), DESKTOP_ONLY);
  const errors = collectErrors(page);
  await signIn(context);
  // A wiki page named by the Organization's and the repository's ids moves, permanently.
  const moved = await page.goto(`/orgs/${ORG.id}/repos/${REPO_IDS.widgets}/wiki/architecture`);
  expect((await moved?.request().redirectedFrom()?.response())?.status()).toBe(308);
  await expect(page).toHaveURL(OWN_PAGE);
  await expect(page.getByRole("heading", { level: 1, name: "Architecture" })).toBeVisible();

  await page.goto(`/orgs/${ORG.id}`);
  await expect(page).toHaveURL("/workspace");
  await expect(page.getByRole("heading", { level: 1, name: ORG.name })).toBeVisible();

  // Another Organization's address is not found: it never says whose it is.
  const other = await page.goto(`/orgs/${EMPTY_ORG.id}`);
  expect(other?.status()).toBe(404);
  await expect(page.getByRole("heading", { level: 1, name: "Page not found" })).toBeVisible();
  // The browser logs the refused page's 404, which is the case.
  const refused = "Failed to load resource: the server responded with a status of 404 (Not Found)";
  expect(errors.filter((message) => message !== refused)).toEqual([]);
});

test("a repository's name spelt in another case moves to the stored spelling", async ({
  page,
  context,
}, info) => {
  test.skip(isPhone(info), DESKTOP_ONLY);
  await signIn(context);
  const moved = await page.goto("/repos/ACME/Widgets/wiki/architecture");
  expect((await moved?.request().redirectedFrom()?.response())?.status()).toBe(308);
  await expect(page).toHaveURL(OWN_PAGE);
  await expect(page.getByRole("heading", { level: 1, name: "Architecture" })).toBeVisible();
});

test("a member whose Workspace holds a public wiki's repository is sent to their own address", async ({
  page,
  context,
}, info) => {
  test.skip(isPhone(info), DESKTOP_ONLY);
  const errors = collectErrors(page);
  await signIn(context);
  await page.goto(PUBLIC_PAGE);
  await expect(page).toHaveURL(OWN_PAGE);
  // Her own page: the box that asks in her Workspace, adding nothing, and the public address.
  await expect(page.getByText(ADDS)).toHaveCount(0);
  await expect(page.getByRole("link", { name: PUBLIC_PAGE, exact: true })).toHaveAttribute(
    "href",
    PUBLIC_PAGE,
  );
  await expect(page.getByRole("button", { name: "Copy the public address" })).toBeVisible();

  // Its Ask opens a chat beside her own chats on the repository.
  await page.getByRole("textbox", { name: "Your question" }).fill("How is it layered?");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(page).toHaveURL(`/repos/acme/widgets/chat/${CHAT_SESSION_IDS.started}`);
  await expect(
    page.getByRole("list", { name: "Your chats" }).getByRole("link", { name: CHAT_QUESTION }),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Messages" }).getByRole("button", { name: "Sources (2)" }),
  ).toBeVisible();
  expect(errors).toEqual([]);
});

test("a visitor's question waits through sign-in, and nothing is sent until Ask", async ({
  page,
  context,
}, info) => {
  test.skip(isPhone(info), DESKTOP_ONLY);
  const errors = collectErrors(page);
  // What the browser sends an Organization's routes (an add, a chat started, a question) and
  // anything it asks the chat service; the header's bell reads the notifications, which is not.
  const sent: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (!pathname.startsWith("/api/orgs/")) return;
    if (request.method() !== "GET" || pathname.includes("/chat/")) {
      sent.push(`${request.method()} ${pathname}`);
    }
  });
  const question = "Which handler answers a request for a widget?";
  await page.goto(PUBLIC_PAGE);
  await page.getByRole("textbox", { name: "Your question" }).fill(question);
  await page.getByRole("button", { name: "Sign in to ask" }).click();
  await expect(page).toHaveURL(`/sign-in?next=${encodeURIComponent(PUBLIC_PAGE)}`);

  // Signed in as the stubs' sign-in does, as a member whose Workspace lacks acme/widgets, the
  // reader comes back to the page sign-in was told to.
  await signIn(context, "nora");
  const next = new URL(page.url()).searchParams.get("next");
  expect(next).toBe(PUBLIC_PAGE);
  await page.goto(next ?? "/");
  await expect(page).toHaveURL(PUBLIC_PAGE);
  await expect(page.getByRole("textbox", { name: "Your question" })).toHaveValue(question);
  await expect(
    page.getByRole("button", { name: "Ask without the page Architecture" }),
  ).toBeVisible();
  await expect(page.getByText(ADDS, { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Ask", exact: true })).toBeEnabled();
  expect(sent).toEqual([]);
  expect(errors).toEqual([]);
});

test("a member's Ask on a public wiki adds the repository, then the answer streams", async ({
  page,
  context,
}, info) => {
  test.skip(isPhone(info), DESKTOP_ONLY);
  const errors = collectErrors(page);
  // Barbara's Workspace lacks acme/widgets, and no other case signs in as her: the add this
  // case makes stays hers until the stub restarts.
  await signIn(context, "barbara");
  await page.goto(PUBLIC_PAGE);
  await expect(page.getByText(ADDS, { exact: true })).toBeVisible();
  await page.getByRole("textbox", { name: "Your question" }).fill(NEW_QUESTION);
  const add = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      new URL(request.url()).pathname === `/api/orgs/${ASKING_ORG.id}/repos`,
  );
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  const request = await add;
  expect(request.postDataJSON()).toEqual({ ref: WIKI.repo.fullName, generate: false });
  expect((await request.response())?.status()).toBe(201);

  await expect(page).toHaveURL(`/repos/acme/widgets/chat/${CHAT_SESSION_IDS.asked}`);
  const log = page.getByRole("region", { name: "Messages" }).getByRole("log");
  await expect(log).toContainText(`About the page "Architecture": ${NEW_QUESTION}`);
  // The answer streams in, its Sources after it.
  await expect(log.getByRole("button", { name: "Sources (2)" })).toBeVisible();

  // The Workspace lists the repository with its public wiki, which no Generation wrote.
  await page.goto("/workspace");
  const entry = page
    .getByRole("region", { name: "Repositories" })
    .getByRole("listitem")
    .filter({ has: page.getByRole("link", { name: WIKI.repo.fullName, exact: true }) });
  await expect(entry).toContainText("Wiki published");
  expect(errors).toEqual([]);
});
