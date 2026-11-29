import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { BRAND_HEX } from "../../lib/brand/identity";
import {
  CHAT_QUESTION,
  CHAT_SESSION_IDS,
  INVITATION,
  INVITATIONS,
  ORG,
  WIKI,
  type Persona,
} from "./fixtures";
import {
  collectErrors,
  expectFocusVisible,
  expectNoAxeViolations,
  expectNoHorizontalScroll,
  isPhone,
  prefersDark,
  saveScreenshot,
  signIn,
} from "./helpers";

// The pages a new member meets first, in every project of playwright.config.ts (a desktop whose
// system prefers light and a 360 px phone whose system prefers dark): each renders in the right
// mode without an error, passes axe at WCAG 2.2 AA, shows the focus ring at every Tab stop, never
// scrolls sideways on the phone, and leaves a screenshot for review.

interface Target {
  name: string;
  path: string;
  /** Who is signed in (fixtures.ts PERSONAS), or null for a visitor. */
  as: Persona | null;
  /** The page holds a Mermaid diagram. */
  wiki: boolean;
  /** What the page shows once the browser has read what it needs (the chat pages). */
  ready?: (page: Page) => Locator;
  /** The page holds the chat's rail, a column of its own on a desktop. */
  rail?: boolean;
}

const REPO = "/repos/acme/widgets";
/** A repository the Workspace does not hold. */
const MISSING_REPO = "/repos/acme/missing";

const PAGES: readonly Target[] = [
  { name: "landing", path: "/", as: null, wiki: false },
  { name: "sign-in", path: "/sign-in", as: null, wiki: false },
  {
    name: "public-wiki",
    path: "/wiki/acme/widgets/architecture",
    as: null,
    wiki: true,
    ready: (page) => page.getByRole("button", { name: "Sign in to ask" }),
  },
  { name: "public-wikis", path: "/wiki", as: null, wiki: false },
  { name: "public-wikis-no-match", path: "/wiki?q=fastify", as: null, wiki: false },
  { name: "public-wikis-member", path: "/wiki", as: "ada", wiki: false },
  { name: "privacy", path: "/privacy", as: null, wiki: false },
  { name: "terms", path: "/terms", as: null, wiki: false },
  // A member reads them under the Organization's header.
  { name: "privacy-member", path: "/privacy", as: "ada", wiki: false },
  // A member whose Workspace lacks acme/widgets reads it here, and asking adds it.
  {
    name: "public-wiki-member",
    path: "/wiki/acme/widgets/architecture",
    as: "nora",
    wiki: true,
    ready: (page) => page.getByText("Asking adds acme/widgets to your Workspace", { exact: true }),
  },
  { name: "workspace", path: "/workspace", as: "ada", wiki: false },
  {
    name: "first-run",
    path: "/workspace",
    as: "nora",
    wiki: false,
    ready: (page) => page.getByText("Add your first repository", { exact: true }).first(),
  },
  { name: "repository", path: REPO, as: "ada", wiki: false },
  { name: "org-wiki", path: `${REPO}/wiki/architecture`, as: "ada", wiki: true },
  { name: "settings", path: "/settings", as: "ada", wiki: false },
  { name: "settings-members", path: "/settings/members", as: "ada", wiki: false },
  { name: "settings-members-member", path: "/settings/members", as: "charles", wiki: false },
  { name: "settings-organization", path: "/settings/organization", as: "ada", wiki: false },
  {
    name: "settings-organization-member",
    path: "/settings/organization",
    as: "charles",
    wiki: false,
  },
  { name: "workspace-member", path: "/workspace", as: "charles", wiki: false },
  { name: "settings-member", path: "/settings", as: "charles", wiki: false },
  {
    name: "workspace-invited",
    path: "/workspace",
    as: "grace",
    wiki: false,
    ready: (page) => page.getByRole("link", { name: "Review and accept" }).first(),
  },
  { name: "invitation-review", path: `/invitations/${INVITATION.id}`, as: "grace", wiki: false },
  {
    name: "invitation-review-join",
    path: `/invitations/${INVITATIONS.alan.id}`,
    as: "alan",
    wiki: false,
  },
  {
    name: "invitation-review-delete",
    path: `/invitations/${INVITATIONS.dana.id}`,
    as: "dana",
    wiki: false,
  },
  {
    name: "invitation-review-last-admin",
    path: `/invitations/${INVITATIONS.lars.id}`,
    as: "lars",
    wiki: false,
  },
  {
    name: "invitation-review-leave",
    path: `/invitations/${INVITATIONS.lee.id}`,
    as: "lee",
    wiki: false,
  },
  { name: "invitations-first-sign-in", path: "/invitations", as: "alan", wiki: false },
  {
    name: "chat-new",
    path: `${REPO}/chat/${CHAT_SESSION_IDS.started}`,
    as: "ada",
    wiki: false,
    ready: (page) => page.getByRole("list", { name: "Ask about…" }),
    rail: true,
  },
  {
    name: "chat-session",
    path: `${REPO}/chat/${CHAT_SESSION_IDS.routing}`,
    as: "ada",
    wiki: false,
    ready: (page) => page.getByRole("heading", { level: 1, name: CHAT_QUESTION }),
    rail: true,
  },
  {
    name: "chat-shared-by-former-member",
    path: `${REPO}/chat/${CHAT_SESSION_IDS.former}`,
    as: "ada",
    wiki: false,
    ready: (page) =>
      page.getByText("Shared by Grace Hopper, a former member. No one asks here any more.", {
        exact: true,
      }),
    rail: true,
  },
  {
    name: "chat-shared-read-only",
    path: `${REPO}/chat/${CHAT_SESSION_IDS.shared}`,
    as: "ada",
    wiki: false,
    ready: (page) =>
      page.getByText("Shared by Charles Babbage. Only Charles Babbage can ask here.", {
        exact: true,
      }),
    rail: true,
  },
];

/** `<html>` is dark exactly when the project's system prefers dark. */
async function expectSystemMode(page: Page, info: TestInfo): Promise<void> {
  await expect(page.locator("html")).toHaveClass(
    prefersDark(info) ? /\bdark\b/ : /^(?!.*\bdark\b)/,
  );
}

/** "#rrggbb" as getComputedStyle gives it: "rgb(r, g, b)". */
function rgb(hex: string): string {
  const [red, green, blue] = [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
  return `rgb(${red}, ${green}, ${blue})`;
}

for (const target of PAGES) {
  test(target.name, async ({ page, context }, info) => {
    if (target.as) await signIn(context, target.as);
    const errors = collectErrors(page);

    const response = await page.goto(target.path);
    expect(response?.status()).toBe(200);
    await expect(page.locator("main#main")).toBeVisible();
    if (target.ready) await expect(target.ready(page)).toBeVisible();
    // The rail's chats, read apart from the chat; a phone keeps the rail in a closed sheet.
    if (target.rail && !isPhone(info)) {
      await expect(
        page.getByRole("list", { name: "Your chats" }).getByRole("link").first(),
      ).toBeVisible();
      await expect(
        page.getByRole("list", { name: "Shared with the Organization" }).getByRole("link").first(),
      ).toBeVisible();
    }
    // The system's mode, as the inline theme script draws it before the body is parsed.
    await expectSystemMode(page, info);
    if (target.wiki) {
      // Mermaid rendered in the browser: the source <pre> became an SVG, laid out at its own
      // size (four nodes in a row are wider than 200 px and well under 1,500 px). A cold
      // runner takes a while to import mermaid.
      const diagram = page.locator(".wiki-prose svg[id^='mermaid-']");
      await expect(diagram).toBeVisible({ timeout: 15_000 });
      const width = Number(((await diagram.getAttribute("viewBox")) ?? "").split(" ")[2]);
      expect(width).toBeGreaterThan(200);
      expect(width).toBeLessThan(1_500);
      // Drawn in the mode shown: a node takes the brand's muted surface for that mode.
      const muted = rgb(BRAND_HEX[prefersDark(info) ? "dark" : "light"].muted);
      await expect
        .poll(() =>
          diagram
            .locator(".node")
            .first()
            .locator("rect, path, polygon")
            .first()
            .evaluate((shape) => getComputedStyle(shape).fill),
        )
        .toBe(muted);
    }
    if (isPhone(info)) await expectNoHorizontalScroll(page);

    await expectNoAxeViolations(page);
    await expectFocusVisible(page);
    await saveScreenshot(page, info, target.name);
    // Hydrated by now: the theme store kept the script's mode.
    await expectSystemMode(page, info);
    expect(errors).toEqual([]);
  });
}

// One page of each frame: the site's (signed out) and the Organization's (signed in).
const FRAMES = [
  { name: "the site's frame", path: "/", as: null },
  { name: "the Organization's frame", path: "/workspace", as: "ada" },
] as const;

for (const frame of FRAMES) {
  test(`the first Tab stop skips to the content, in ${frame.name}`, async ({ page, context }) => {
    if (frame.as) await signIn(context, frame.as);
    await page.goto(frame.path);
    await page.keyboard.press("Tab");
    const skip = page.getByRole("link", { name: "Skip to content" });
    await expect(skip).toBeFocused();
    // Shown once focused: wider than the 1 px box that hides it otherwise.
    expect((await skip.boundingBox())?.width ?? 0).toBeGreaterThan(1);
    await page.keyboard.press("Enter");
    await expect(page.locator("main#main")).toBeFocused();
  });
}

test("the public wiki has the site's header, with a way to sign in", async ({ page }) => {
  await page.goto("/wiki/acme/widgets/architecture");
  const header = page.getByRole("banner");
  await expect(header.getByRole("link", { name: "Clavis" })).toHaveAttribute("href", "/");
  await expect(header.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/sign-in");
});

test("on a phone the wiki's page list unfolds from its button", async ({ page }, info) => {
  test.skip(!isPhone(info), "the page list folds below md only");
  await page.goto("/wiki/acme/widgets/architecture");
  const pages = page.getByRole("navigation", { name: "Pages" });
  const button = page.getByRole("button", { name: `Pages (${WIKI.pages.length})` });
  await expect(pages).toBeHidden();
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await button.click();
  await expect(button).toHaveAttribute("aria-expanded", "true");
  await expect(pages).toBeVisible();
  await expect(page.getByRole("navigation", { name: "For coding agents" })).toBeVisible();
});

test("the Organization's sections are reachable at every width", async ({
  page,
  context,
}, info) => {
  await signIn(context);
  await page.goto("/workspace");
  if (isPhone(info)) {
    await page.getByRole("button", { name: "Menu" }).click();
    await page
      .getByRole("dialog", { name: ORG.name })
      .getByRole("link", { name: "Settings" })
      .click();
  } else {
    await page
      .getByRole("navigation", { name: "Organization" })
      .getByRole("link", { name: "Settings" })
      .click();
  }
  await expect(page).toHaveURL("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
});

test("a missing page inside an Organization keeps the Organization's frame", async ({
  page,
  context,
}, info) => {
  await signIn(context);
  const response = await page.goto(MISSING_REPO);
  expect(response?.status()).toBe(404);
  await expect(page.getByRole("heading", { level: 1, name: "Page not found" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Back to the Workspace" })).toHaveAttribute(
    "href",
    "/workspace",
  );
  // The Organization's header, with the member's account, never the site's "Sign in".
  await expect(page.getByRole("button", { name: "Account: Ada Lovelace" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in" })).toHaveCount(0);
  await expect(page.locator("main#main")).toHaveCount(1);
  if (isPhone(info)) await expectNoHorizontalScroll(page);
  await expectNoAxeViolations(page);
  await expectFocusVisible(page);
  await saveScreenshot(page, info, "org-not-found");
});

test("the public wiki asks a reader to sign in before asking about a page", async ({ page }) => {
  await page.goto("/wiki/acme/widgets/architecture");
  // A signed-out reader has the question box, whose button signs in first.
  await expect(page.getByRole("textbox", { name: "Your question" })).toBeVisible();
  const button = page.getByRole("button", { name: "Sign in to ask" });
  // Never off, even with nothing typed: it leads to sign-in, back to this page.
  await expect(button).toBeEnabled();
  await expect(page.getByRole("button", { name: "Ask", exact: true })).toHaveCount(0);
  await button.click();
  await expect(page).toHaveURL("/sign-in?next=%2Fwiki%2Facme%2Fwidgets%2Farchitecture");
});

test("a wiki page says under its title which files it was written from", async ({ page }, info) => {
  await page.goto("/wiki/acme/widgets/architecture");
  const box = page.locator("article details");
  const summary = box.locator("summary");
  await expect(summary).toHaveText("Written from 4 source files, 4 ranges");
  // Closed until the reader opens it.
  await expect(box.locator("a").first()).toBeHidden();
  await summary.click();
  await expect(box).toHaveAttribute("open", "");
  await expect(box.getByRole("link", { name: "src/router.ts, lines 12–40" })).toHaveAttribute(
    "href",
    `https://github.com/acme/widgets/blob/${WIKI.revision.commitSha}/src/router.ts#L12-L40`,
  );
  await expect(box.getByRole("link", { name: "src/store.ts, lines 1–28" })).toHaveText("1–28");
  if (isPhone(info)) {
    // On a phone a file's ranges sit under its path.
    const path = box.getByText("src/router.ts", { exact: true });
    const range = box.getByRole("link", { name: "src/router.ts, lines 12–40" });
    const [pathBox, rangeBox] = [await path.boundingBox(), await range.boundingBox()];
    expect(rangeBox?.y ?? 0).toBeGreaterThanOrEqual((pathBox?.y ?? 0) + (pathBox?.height ?? 0) - 1);
  }
  // A long path wraps inside the box instead of widening it.
  const boxList = box.locator("ul");
  expect(await boxList.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
    true,
  );
  if (!isPhone(info)) {
    // A medium path has room on one line at desktop width.
    const medium = box.getByText("src/handlers/widgets/create-widget-handler.ts", { exact: true });
    const lines = await medium.evaluate((element) =>
      Math.round(
        element.getBoundingClientRect().height / parseFloat(getComputedStyle(element).lineHeight),
      ),
    );
    expect(lines).toBe(1);
  }
  // The same list at the foot, for a reader who reaches the end.
  const foot = page.locator("article section").filter({ hasText: "Sources" });
  await expect(foot.getByRole("link", { name: "src/store.ts, lines 1–28" })).toBeVisible();
  const footList = foot.locator("ul");
  expect(await footList.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
    true,
  );
  if (isPhone(info)) await expectNoHorizontalScroll(page);
  await expectNoAxeViolations(page);
});

test("a wiki page's sections have anchors and contents, and its code is highlighted", async ({
  page,
  context,
}, info) => {
  await signIn(context);
  await page.goto(`${REPO}/wiki/architecture`);
  await expect(page.locator("h2#components")).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Link to this section: Components" }),
  ).toHaveAttribute("href", "#components");

  const contents = page.getByRole("navigation", { name: "On this page" });
  if (isPhone(info)) {
    // Below 1,280 px the layout has no column for it.
    await expect(contents).toBeHidden();
  } else {
    await expect(contents.getByRole("link", { name: "Components" })).toHaveAttribute(
      "href",
      "#components",
    );
    await contents.getByRole("link", { name: "Start-up" }).click();
    await expect(page).toHaveURL(/#start-up$/);
    await expect(page.locator("h2#start-up")).toBeInViewport();
  }

  // The TypeScript block, in the brand's code colours for the mode shown.
  const keyword = page.locator(".wiki-prose pre code.hljs .hljs-keyword").first();
  await expect(keyword).toHaveText("export");
  const colours = await keyword.evaluate((element) => {
    const probe = document.createElement("span");
    probe.style.color = "var(--code-keyword)";
    element.parentElement?.appendChild(probe);
    const token = getComputedStyle(probe).color;
    probe.remove();
    return { drawn: getComputedStyle(element).color, token };
  });
  expect(colours.drawn).toBe(colours.token);
});
