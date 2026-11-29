import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  CHAT_QUESTION,
  CHAT_SESSION_IDS,
  LONG_EXCHANGES,
  NEW_QUESTION,
  ORG,
  REPO_IDS,
  SHARED_QUESTION,
  SLOW_DELTA,
  SLOW_QUESTION,
  STEPS_QUESTION,
  WIKI,
} from "./fixtures";
import {
  collectErrors,
  expectFocusVisible,
  expectNoAxeViolations,
  expectNoHorizontalScroll,
  expectRing,
  isPhone,
  saveScreenshot,
  signIn,
} from "./helpers";

// The chat in a real browser, against the stub chat service (test/browser/stub-chat.ts) behind
// the web-app's rewrite, in both projects: a question streams its answer into the pane and the
// composer comes back, the steps show what the answer reads in its place, Stop ends an answer,
// the pane and its rail fill the window and only its messages scroll, the rail lists the
// member's chats (a sheet on a phone), an empty chat offers the wiki's pages, the chat address
// opens the latest chat, and a wiki page's question box asks in a new chat. The chats others
// shared show in the rail and open read-only (one its author stopped sharing says so), and a
// chat's author shares it, or stops sharing it, from its bar.

const REPO = "/repos/acme/widgets";

test.beforeEach(async ({ context }) => {
  await signIn(context);
});

/** The chat a new chat starts, nothing asked yet: its composer, once it can be used. */
async function openNewChat(page: Page): Promise<Locator> {
  await page.goto(`${REPO}/chat/${CHAT_SESSION_IDS.started}`);
  const composer = page.getByRole("textbox", { name: "Your question" });
  await expect(composer).toBeEnabled();
  return composer;
}

/** The conversation: the log inside the scroller's region. */
function conversation(page: Page): Locator {
  return page.getByRole("region", { name: "Messages" }).getByRole("log");
}

/**
 * Room on both sides of `target` for its focus ring (2 px wide, 2 px off its edge) inside the
 * message that holds it, whose box clips what it paints (content-visibility), and inside the
 * scroller's viewport, which clips what overflows it. A ring drawn past either is cut.
 */
async function expectRingRoom(target: Locator): Promise<void> {
  const room = await target.evaluate((element) => {
    const RING = 4;
    const box = element.getBoundingClientRect();
    const item = element.closest("[data-slot=message-scroller-item]")?.getBoundingClientRect();
    const viewport = element.closest("[data-slot=message-scroller-viewport]");
    const port = viewport?.getBoundingClientRect();
    const portLeft = (port?.left ?? Number.NaN) + (viewport?.clientLeft ?? 0);
    const portRight = portLeft + (viewport?.clientWidth ?? Number.NaN);
    return {
      "message, left": box.left - RING - (item?.left ?? Number.NaN),
      "message, right": (item?.right ?? Number.NaN) - box.right - RING,
      "scroller, left": box.left - RING - portLeft,
      "scroller, right": portRight - box.right - RING,
    };
  });
  for (const [side, px] of Object.entries(room)) {
    expect(px, `room for ${target.toString()}'s ring, ${side}`).toBeGreaterThanOrEqual(0);
  }
}

test("a question streams its answer into the conversation, with its Sources", async ({
  page,
}, info) => {
  const errors = collectErrors(page);
  const composer = await openNewChat(page);
  await composer.fill(NEW_QUESTION);
  await composer.press("Enter");

  const log = conversation(page);
  await expect(log).toContainText(NEW_QUESTION);
  // Every piece arrives: the last one, just before the finish part that carries the Sources,
  // links the wiki's Storage page.
  await expect(log.locator(".wiki-prose").getByRole("link", { name: "Storage" })).toHaveAttribute(
    "href",
    `${REPO}/wiki/storage`,
  );
  const sources = log.getByRole("button", { name: "Sources (2)" });
  await expect(sources).toHaveAttribute("aria-expanded", "false");
  // The trigger reaches 8 px out of the answer's column, and its ring 4 px further; a code block
  // or a table spans the answer's text, so the room around the text is the room around them.
  const answer = log.locator(".wiki-prose").last();
  await expectRingRoom(sources);
  await expectRingRoom(answer);
  // The answer's 14 px text is set on 24 px lines, not the wiki page's 28.
  expect(await answer.evaluate((prose) => getComputedStyle(prose).lineHeight)).toBe("24px");
  await sources.click();
  await expect(sources).toHaveAttribute("aria-expanded", "true");
  await expect(log.getByRole("link", { name: "src/store.ts, lines 1–28" })).toHaveAttribute(
    "href",
    `https://github.com/acme/widgets/blob/${WIKI.revision.commitSha}/src/store.ts#L1-L28`,
  );
  await expect(
    log.getByRole("navigation", { name: "Wiki pages read" }).getByRole("link", { name: "Storage" }),
  ).toHaveAttribute("href", `${REPO}/wiki/storage`);

  // The composer is back, empty, for the next question.
  await expect(composer).toBeEnabled();
  await expect(composer).toHaveValue("");
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
  if (isPhone(info)) await expectNoHorizontalScroll(page);
  await saveScreenshot(page, info, "chat-answered");
  expect(errors).toEqual([]);
});

test("the steps show what the answer reads in its place, fold into one line, then give way", async ({
  page,
}, info) => {
  const errors = collectErrors(page);
  const composer = await openNewChat(page);
  await composer.fill(STEPS_QUESTION);
  await composer.press("Enter");

  const log = conversation(page);
  const answer = log.locator("[data-slot=message][data-align=start]");
  // Each read done stays listed; the step under way is the last row, and a search leaves no row
  // once it is done.
  await expect(answer.getByText("Read the wiki page Request routing")).toBeVisible({
    timeout: 10_000,
  });
  // A search is the step under way for one chunk only: looked for every 50 ms, not at expect's
  // slower pace, which could step over it.
  await expect
    .poll(() => answer.getByText("Searching the code…").isVisible(), { intervals: [50] })
    .toBe(true);
  await expect(
    answer.locator("li").filter({ hasText: "Read src/router.ts, lines 1–80" }),
  ).toBeVisible();
  await expect(answer.getByText("Reading src/table.ts…")).toBeVisible();
  await expect(answer.getByText("Searching the code…")).toHaveCount(0);
  // The status region says the step under way, out of sight.
  const status = page.getByRole("status");
  await expect(status).toHaveText("Reading src/table.ts…");
  expect(
    await status.evaluate((region) => region.getBoundingClientRect().width),
  ).toBeLessThanOrEqual(1);
  if (isPhone(info)) await expectNoHorizontalScroll(page);
  await saveScreenshot(page, info, "chat-steps");

  // The answer's first words fold the steps into one closed line.
  const fold = answer.getByRole("button", { name: "Read 2 files and 1 wiki page" });
  await expect(fold).toBeVisible();
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await saveScreenshot(page, info, "chat-steps-folded");
  // Once the answer is complete, its Sources take the line's place.
  await expect(answer.getByRole("button", { name: "Sources (2)" })).toBeVisible();
  await expect(fold).toHaveCount(0);
  await expect(status).toHaveText("");
  expect(errors).toEqual([]);
});

test("a stored answer shows what it relied on, and everything it read folded under it", async ({
  page,
}, info) => {
  const errors = collectErrors(page);
  await page.goto(`${REPO}/chat/${CHAT_SESSION_IDS.routing}`);
  const log = conversation(page);
  const sources = log.getByRole("region", { name: "Sources" });
  const cited = sources.getByRole("link", { name: "src/router.ts, lines 20–31" });
  await expect(cited).toHaveText("20–31");
  await expect(cited).toHaveAttribute(
    "href",
    `https://github.com/acme/widgets/blob/${WIKI.revision.commitSha}/src/router.ts#L20-L31`,
  );
  await expect(sources.getByRole("link", { name: "Request routing" })).toHaveAttribute(
    "href",
    `${REPO}/wiki/request-routing`,
  );
  await expectRingRoom(cited);
  // Everything read, folded: the one range and the one page.
  const everything = log.getByRole("button", { name: "Everything read (2)" });
  await expect(everything).toHaveAttribute("aria-expanded", "false");
  await everything.click();
  await expect(log.getByRole("link", { name: "src/router.ts, lines 12–40" })).toBeVisible();
  if (isPhone(info)) await expectNoHorizontalScroll(page);
  expect(errors).toEqual([]);
});

test("Stop ends an answer that is still streaming and gives the composer back", async ({
  page,
}) => {
  const errors = collectErrors(page);
  const composer = await openNewChat(page);
  await composer.fill(SLOW_QUESTION);
  await composer.press("Enter");
  // Stop is pressed once the answer has started to arrive.
  await expect(conversation(page)).toContainText(SLOW_DELTA.trim());
  const stop = page.getByRole("button", { name: "Stop" });
  await stop.click();
  // Said in the answer's place, where its Sources would have been.
  await expect(conversation(page).getByText("You stopped this answer.")).toBeVisible();
  await expect(stop).toHaveCount(0);
  await expect(composer).toBeEnabled();
  expect(errors).toEqual([]);
});

test("the pane and its rail fill the window under the header, and only its messages scroll", async ({
  page,
}, info) => {
  // A conversation longer than the window.
  await page.goto(`${REPO}/chat/${CHAT_SESSION_IDS.long}`);
  const messages = page.getByRole("region", { name: "Messages" });
  await expect(messages.getByRole("log")).toContainText(LONG_EXCHANGES.at(-1)?.[0] ?? "");
  await expect(messages).toBeInViewport();
  await expect(page.getByRole("textbox", { name: "Your question" })).toBeInViewport({ ratio: 1 });

  // The pane reaches the bottom of the window, and spans it.
  const { left, width, bottom, innerHeight, innerWidth } = await page
    .locator("[data-pane='full']")
    .evaluate((pane) => {
      const box = pane.getBoundingClientRect();
      return {
        left: box.left,
        width: box.width,
        bottom: box.bottom,
        innerHeight: window.innerHeight,
        innerWidth: document.documentElement.clientWidth,
      };
    });
  expect(
    Math.abs(bottom - innerHeight),
    `pane bottom ${bottom} in a ${innerHeight} px window`,
  ).toBeLessThanOrEqual(1);
  expect(left).toBe(0);
  expect(width).toBe(innerWidth);
  // The rail is a column of its own on a desktop, 272 px wide, as tall as the pane.
  const rail = page.getByRole("navigation", { name: "Chats" });
  if (isPhone(info)) {
    await expect(rail).toBeHidden();
  } else {
    const box = await rail.boundingBox();
    expect(box?.width).toBe(272);
    expect(Math.abs((box?.y ?? 0) + (box?.height ?? 0) - innerHeight)).toBeLessThanOrEqual(1);
  }

  // The messages overflow their region, which scrolls; the document is no taller than the window.
  const region = await messages.evaluate((viewport) => ({
    scrollHeight: viewport.scrollHeight,
    clientHeight: viewport.clientHeight,
  }));
  expect(region.scrollHeight, "the messages' height").toBeGreaterThan(region.clientHeight);
  const { scrollHeight, clientHeight } = await page.evaluate(() => ({
    scrollHeight: document.documentElement.scrollHeight,
    clientHeight: document.documentElement.clientHeight,
  }));
  expect(scrollHeight, `document height in a ${clientHeight} px window`).toBeLessThanOrEqual(
    clientHeight,
  );
  if (isPhone(info)) await expectNoHorizontalScroll(page);
  await saveScreenshot(page, info, "chat-pane");
});

test("the rail lists the member's chats beside the chat, a sheet on a phone", async ({
  page,
}, info) => {
  const errors = collectErrors(page);
  await page.goto(`${REPO}/chat/${CHAT_SESSION_IDS.routing}`);
  await expect(page.getByRole("heading", { level: 1, name: CHAT_QUESTION })).toBeVisible();
  let rail = page.getByRole("navigation", { name: "Chats" });
  if (isPhone(info)) {
    await expect(rail).toBeHidden();
    await page.getByRole("button", { name: "Chats" }).click();
    rail = page.getByRole("dialog", { name: "Chats" }).getByRole("navigation", { name: "Chats" });
  }
  await expect(rail.getByText("acme/widgets", { exact: true })).toBeVisible();
  await expect(rail.getByRole("link", { name: "Read the wiki" })).toHaveAttribute(
    "href",
    `${REPO}/wiki`,
  );
  const chats = rail.getByRole("list", { name: "Your chats" }).getByRole("link");
  await expect(chats).toHaveCount(2);
  await expect(chats.first()).toHaveAttribute("aria-current", "page");
  await expect(chats.first()).toContainText(CHAT_QUESTION);
  if (!isPhone(info)) {
    await expect(rail.getByRole("list", { name: "Shared with the Organization" })).toBeVisible();
  }
  await saveScreenshot(page, info, "chat-rail");

  // Another chat opens from the rail; on a phone the sheet goes with it.
  await chats.nth(1).click();
  await expect(page).toHaveURL(`${REPO}/chat/${CHAT_SESSION_IDS.long}`);
  await expect(page.getByRole("heading", { level: 1, name: LONG_EXCHANGES[0][0] })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // The chat now open is the rail's current one.
  if (isPhone(info)) await page.getByRole("button", { name: "Chats" }).click();
  await expect(chats.nth(1)).toHaveAttribute("aria-current", "page");
  await expect(chats.first()).not.toHaveAttribute("aria-current");
  expect(errors).toEqual([]);
});

test("an empty chat offers the wiki's pages to ask about", async ({ page }, info) => {
  const errors = collectErrors(page);
  const composer = await openNewChat(page);
  await expect(page.getByRole("heading", { level: 1, name: "New chat" })).toBeVisible();
  const chips = conversation(page).getByRole("list", { name: "Ask about…" });
  await expect(chips.getByRole("button")).toHaveText(WIKI.pages.map((entry) => entry.title));
  await expectNoAxeViolations(page);
  await saveScreenshot(page, info, "chat-empty");
  await chips.getByRole("button", { name: "Architecture" }).click();
  await expect(composer).toHaveValue('About the page "Architecture": ');
  await expect(composer).toBeFocused();
  expect(errors).toEqual([]);
});

test("a repository's chat address opens the member's latest chat", async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto(`${REPO}/chat`);
  await expect(page).toHaveURL(`${REPO}/chat/${CHAT_SESSION_IDS.routing}`);
  await expect(page.getByRole("heading", { level: 1, name: CHAT_QUESTION })).toBeVisible();
  expect(errors).toEqual([]);
});

test("a wiki page's question box stays in view, and asks in a new chat", async ({ page }, info) => {
  const errors = collectErrors(page);
  await page.goto(`${REPO}/wiki/architecture`);
  const box = page.getByRole("textbox", { name: "Your question" });
  // Pinned to the bottom of the window while the page scrolls under it.
  await expect(box).toBeInViewport({ ratio: 1 });
  await page.mouse.wheel(0, 600);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await expect(box).toBeInViewport({ ratio: 1 });
  const group = page.locator("[data-slot=input-group]").filter({ has: box });
  const chip = page.getByRole("button", { name: "Ask without the page Architecture" });
  await saveScreenshot(page, info, "wiki-ask-box");
  if (isPhone(info)) {
    // One line, Ask an icon, until it takes the focus; then the page's chip shows.
    expect((await group.boundingBox())?.height).toBeLessThanOrEqual(56);
    await expect(chip).toBeHidden();
    await box.focus();
    await expect(chip).toBeVisible();
    expect((await group.boundingBox())?.height).toBeGreaterThan(56);
  } else {
    await expect(chip).toBeVisible();
    await expect(page.getByText("This page goes with your question")).toBeVisible();
  }
  if (isPhone(info)) await expectNoHorizontalScroll(page);

  await box.fill("How is it layered?");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(page).toHaveURL(`${REPO}/chat/${CHAT_SESSION_IDS.started}`);
  const log = conversation(page);
  await expect(log).toContainText('About the page "Architecture": How is it layered?');
  await expect(
    page.getByRole("heading", {
      level: 1,
      name: 'About the page "Architecture": How is it layered?',
    }),
  ).toBeVisible();
  // The answer streams in, its Sources after it.
  await expect(log.getByRole("button", { name: "Sources (2)" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("the composer's group draws the brand's ring while its textarea has focus", async ({
  page,
}) => {
  const composer = await openNewChat(page);
  const group = page.locator("[data-slot='input-group']").filter({ has: composer });
  // Nothing has the focus yet.
  await expectRing(group, false);
  // A text field matches :focus-visible however it is focused.
  await composer.focus();
  await expectRing(group);
});

test("the rail lists the chats others shared, and one opens read-only", async ({ page }, info) => {
  const errors = collectErrors(page);
  await page.goto(`${REPO}/chat/${CHAT_SESSION_IDS.routing}`);
  if (isPhone(info)) await page.getByRole("button", { name: "Chats" }).click();
  const shared = page
    .getByRole("navigation", { name: "Chats" })
    .filter({ visible: true })
    .getByRole("region", { name: "Shared with the Organization" });
  await expect(shared).toContainText("Charles Babbage");
  await shared.getByRole("link", { name: SHARED_QUESTION }).click();

  await expect(page).toHaveURL(`${REPO}/chat/${CHAT_SESSION_IDS.shared}`);
  await expect(page.getByRole("heading", { level: 1, name: SHARED_QUESTION })).toBeVisible();
  await expect(page.getByText(/^Shared by Charles Babbage ·/)).toBeVisible();
  await expect(
    page.getByText("Shared by Charles Babbage. Only Charles Babbage can ask here."),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Start your own chat" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Your question" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Share/ })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("its author shares a chat from its bar, and it reads Shared", async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto(`${REPO}/chat/${CHAT_SESSION_IDS.routing}`);
  const trigger = page.getByRole("button", { name: "Share", exact: true });
  await trigger.click();
  await expect(page.getByRole("menuitemradio", { name: /^Only you/ })).toBeChecked();
  await expect(page.getByRole("menuitem", { name: "Copy link" })).toHaveCount(0);
  await page.getByRole("menuitemradio", { name: `Everyone in ${ORG.name}` }).click();

  const shared = page.getByRole("button", { name: "Shared", exact: true });
  await expect(shared).toBeVisible();
  await expect(page.getByRole("status")).toContainText(
    `Everyone in ${ORG.name} can read this chat.`,
  );
  // The menu gives the focus back to the trigger, which keeps it.
  await expect(shared).toBeFocused();
  await shared.click();
  await expect(page.getByRole("menuitem", { name: "Copy link" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("its author stops sharing a chat from its bar, and it reads Share", async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto(`${REPO}/chat/${CHAT_SESSION_IDS.long}`);
  await page.getByRole("button", { name: "Shared", exact: true }).click();
  await expect(page.getByRole("menuitemradio", { name: /^Only you/ })).not.toBeChecked();
  await page.getByRole("menuitemradio", { name: /^Only you/ }).click();

  const trigger = page.getByRole("button", { name: "Share", exact: true });
  await expect(trigger).toBeVisible();
  await expect(page.getByRole("status")).toContainText("Only you can read this chat.");
  await expect(trigger).toBeFocused();
  expect(errors).toEqual([]);
});

test("a chat its author stopped sharing says so, on the next read", async ({ page }, info) => {
  const errors = collectErrors(page);
  const path = `**/api/orgs/${ORG.id}/repos/${REPO_IDS.widgets}/chat/sessions/${CHAT_SESSION_IDS.shared}`;
  let reads = 0;
  await page.route(path, async (route) => {
    reads += 1;
    if (reads === 1) return route.continue();
    return route.fulfill({
      status: 404,
      contentType: "application/json",
      body: JSON.stringify({ error: "no_session", message: "This chat could not be found." }),
    });
  });
  await page.goto(`${REPO}/chat/${CHAT_SESSION_IDS.shared}`);
  await expect(page.getByRole("heading", { level: 1, name: SHARED_QUESTION })).toBeVisible();

  // The window takes the focus again: the chat is read anew (revalidation is throttled, so
  // the event is sent until it has been).
  await expect(async () => {
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(
      page.getByRole("heading", { level: 1, name: "This chat is no longer shared." }),
    ).toBeVisible({ timeout: 1_000 });
  }).toPass();
  await expect(page.getByText("Its author stopped sharing it")).toBeVisible();
  await expect(page.getByRole("button", { name: "Start your own chat" })).toBeVisible();
  if (isPhone(info)) await expectNoHorizontalScroll(page);
  await expectNoAxeViolations(page);
  await expectFocusVisible(page);
  // The browser logs each refused read, which is the case (a retry may log it again).
  const refused = "Failed to load resource: the server responded with a status of 404 (Not Found)";
  expect(errors.filter((message) => message !== refused)).toEqual([]);
});

test("the rail says so when no one has shared a chat", async ({ page }, info) => {
  const errors = collectErrors(page);
  await page.route("**/chat/shared*", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ sessions: [], current: null, nextCursor: null }),
    }),
  );
  await page.goto(`${REPO}/chat/${CHAT_SESSION_IDS.routing}`);
  if (isPhone(info)) await page.getByRole("button", { name: "Chats" }).click();
  const rail = page.getByRole("navigation", { name: "Chats" }).filter({ visible: true });
  await expect(
    rail.getByText("No one has shared a chat on this repository.", { exact: true }),
  ).toBeVisible();
  await expectNoAxeViolations(page);
  expect(errors).toEqual([]);
});
