import { expect, test } from "@playwright/test";
import {
  DELETED_ORG,
  INVITATION,
  INVITATIONS,
  LONG_MEMBER_NAME,
  ORG,
  type Invited,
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

// One Organization per account, in the browser: the header names it as text,
// Settings › Members and Organization, and the invitations open to the reader.

test("the header names the Organization as text, with no switcher", async ({
  page,
  context,
}, info) => {
  await signIn(context);
  await page.goto("/workspace");
  const header = page.getByRole("banner");
  await expect(header.getByRole("button", { name: /^Organization/ })).toHaveCount(0);
  if (isPhone(info)) {
    // On a phone the name heads the menu that holds the sections.
    await header.getByRole("button", { name: "Menu" }).click();
    await expect(page.getByRole("dialog", { name: ORG.name })).toBeVisible();
  } else {
    // The name is plain text, read as "Organization: <name>".
    const name = header.getByTitle(ORG.name);
    await expect(name).toBeVisible();
    await expect(name).toHaveText(`Organization: ${ORG.name}`);
  }
});

// A name of several words, and the longest a name can be with no place to break it.
for (const reader of [
  { as: "ada", organization: ORG },
  { as: "dana", organization: DELETED_ORG },
] as const) {
  test(`on a phone the menu's title stays clear of its close button, for ${reader.as}`, async ({
    page,
    context,
  }, info) => {
    test.skip(!isPhone(info), "the menu is a sheet below md only");
    await signIn(context, reader.as);
    await page.goto("/workspace");
    await page.getByRole("banner").getByRole("button", { name: "Menu" }).click();
    const menu = page.getByRole("dialog", { name: reader.organization.name });
    const title = menu.getByRole("heading", { name: reader.organization.name });
    const close = menu.getByRole("button", { name: "Close" });
    await expect(close).toBeVisible();
    // Waits for the sheet to be laid out (it slides in, title and button together); the gap is
    // measured to the text's own box, not the heading's.
    await expect
      .poll(async () => {
        const closeBox = await close.boundingBox();
        const textRight = await title.evaluate((element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          return range.getBoundingClientRect().right;
        });
        return closeBox ? closeBox.x - textRight : Number.NaN;
      })
      .toBeGreaterThanOrEqual(0);
    await expectNoHorizontalScroll(page);
  });
}

test("an invitation shows in the bell, and leads to its review", async ({ page, context }) => {
  await signIn(context, "grace");
  const errors = collectErrors(page);
  await page.goto("/workspace");
  await expect(page.getByRole("region", { name: `Invitation to ${ORG.name}` })).toContainText(
    `Ada Lovelace invited you to join ${ORG.name} as a member.`,
  );
  await page.getByRole("button", { name: /^Notifications: 1 invitation/ }).click();
  await page
    .getByRole("menuitem", { name: `Ada Lovelace invited you to join ${ORG.name}` })
    .click();
  await expect(page).toHaveURL(`/invitations/${INVITATION.id}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(`Join ${ORG.name}`);
  await expect(page.getByText(/which holds nothing yet: it is discarded/)).toBeVisible();
  expect(errors).toEqual([]);
});

test("someone with an Organization sees their invitations as banners in a list", async ({
  page,
  context,
}) => {
  await signIn(context, "grace");
  await page.goto("/invitations");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Invitations");
  const list = page.getByRole("main").getByRole("list");
  await expect(list.getByRole("region", { name: `Invitation to ${ORG.name}` })).toBeVisible();
});

test("an invitation that is not the reader's is not found, in the reader's frame", async ({
  page,
  context,
}, info) => {
  await signIn(context);
  const response = await page.goto(`/invitations/${INVITATION.id}`);
  expect(response?.status()).toBe(404);
  await expect(page.getByRole("heading", { level: 1, name: "Invitation not found" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Back to Clavis" })).toBeVisible();
  // The Organization's header, with the member's account, never the site's "Sign in".
  await expect(page.getByRole("button", { name: "Account: Ada Lovelace" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in" })).toHaveCount(0);
  await expect(page.locator("main#main")).toHaveCount(1);
  if (isPhone(info)) await expectNoHorizontalScroll(page);
  await expectNoAxeViolations(page);
  await expectFocusVisible(page);
  await saveScreenshot(page, info, "invitation-not-found");
});

test("someone new sees their invitations before any Organization is made", async ({
  page,
  context,
}) => {
  await signIn(context, "alan");
  await page.goto("/");
  await expect(page).toHaveURL("/invitations");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("You have been invited");
  await expect(page.getByRole("button", { name: "Accept" })).toBeVisible();
  // The site's header: there is no Organization to name yet, and the account can sign out.
  await expect(page.getByRole("navigation", { name: "Organization" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Account: Alan Turing" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in" })).toHaveCount(0);
  await page.getByRole("button", { name: "Account: Alan Turing" }).click();
  await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
  // A link the inviter shared, to their Workspace, leads to the invitations too.
  await page.goto("/workspace");
  await expect(page).toHaveURL("/invitations");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("You have been invited");
});

test("an admin invites by GitHub username, and is told it is done", async ({ page, context }) => {
  await signIn(context);
  await page.goto("/settings/members");
  const form = page.getByRole("region", { name: "Invite someone" });
  const field = form.getByLabel("GitHub username");
  await field.fill("@ghopper");
  await form.getByRole("button", { name: "Invite", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Invited @ghopper." })).toBeVisible();
  await expect(field).toHaveValue("");
});

test("a member sees the members alone", async ({ page, context }) => {
  await signIn(context, "charles");
  await page.goto("/settings/members");
  await expect(page.getByRole("heading", { level: 2, name: "Members (3)" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Invite someone" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Remove" })).toHaveCount(0);
});

test("removing a member confirms in place, and a long name never widens the page", async ({
  page,
  context,
}, info) => {
  await signIn(context);
  await page.goto("/settings/members");
  const row = page.getByRole("listitem").filter({ hasText: LONG_MEMBER_NAME });
  await row.getByRole("button", { name: "Remove", exact: true }).click();
  const confirm = row.getByRole("button", { name: `Remove ${LONG_MEMBER_NAME}` });
  await expect(confirm).toBeFocused();
  await expect(row.getByRole("button", { name: "Keep" })).toBeVisible();
  await expectNoAxeViolations(page);
  // At 360 px the confirmation, name and all, fits the page.
  if (isPhone(info)) await expectNoHorizontalScroll(page);
  await row.getByRole("button", { name: "Keep" }).click();
  await expect(row.getByRole("button", { name: "Remove", exact: true })).toBeFocused();
});

test("a member leaves after a confirmation in place, and a long name never widens the page", async ({
  page,
  context,
}, info) => {
  await signIn(context, "charles");
  await page.goto("/settings/organization");
  const section = page.getByRole("region", { name: "Leave the Organization" });
  await section.getByRole("button", { name: "Leave the Organization" }).click();
  await expect(section.getByRole("button", { name: `Leave ${ORG.name}` })).toBeFocused();
  await expectNoAxeViolations(page);
  if (isPhone(info)) await expectNoHorizontalScroll(page);
  await section.getByRole("button", { name: "Stay" }).click();
  await expect(section.getByRole("button", { name: "Leave the Organization" })).toBeFocused();
});

test("deleting the Organization waits for its name, typed", async ({ page, context }) => {
  await signIn(context);
  await page.goto("/settings/organization");
  const deletion = page.getByRole("region", { name: "Delete the Organization" });
  const button = deletion.getByRole("button", { name: "Delete the Organization" });
  const typed = deletion.getByLabel(`Type ${ORG.name} to confirm`);
  await expect(button).toBeDisabled();
  await typed.fill(ORG.name.slice(0, -1));
  await expect(button).toBeDisabled();
  await typed.fill(ORG.name);
  await expect(button).toBeEnabled();
});

// What accepting does to the reader's own Organization, one persona for each outcome.
const REVIEW_OUTCOMES: readonly { as: Invited; says: RegExp }[] = [
  { as: "alan", says: /You join it with this role\./ },
  { as: "grace", says: /which holds nothing yet: it is discarded/ },
  { as: "lee", says: /You leave Leeward\./ },
  { as: "lars", says: /You are the last admin of Larder/ },
] as const;

for (const outcome of REVIEW_OUTCOMES) {
  test(`the review says what accepting does, for ${outcome.as}`, async ({ page, context }) => {
    await signIn(context, outcome.as);
    await page.goto(`/invitations/${INVITATIONS[outcome.as].id}`);
    await expect(page.getByRole("main").getByText(outcome.says)).toBeVisible();
  });
}

test("a review that refuses a last admin offers no Accept, and links to Members", async ({
  page,
  context,
}) => {
  await signIn(context, "lars");
  await page.goto(`/invitations/${INVITATIONS.lars.id}`);
  await expect(page.getByRole("main").getByText(/You are the last admin of Larder/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Accept" })).toBeDisabled();
  await expect(page.getByRole("main").getByRole("link", { name: "Members" })).toHaveAttribute(
    "href",
    "/settings/members",
  );
});

test("a review that deletes the Organization waits for its name, typed", async ({
  page,
  context,
}) => {
  await signIn(context, "dana");
  await page.goto(`/invitations/${INVITATIONS.dana.id}`);
  const name = DELETED_ORG.name;
  const accept = page.getByRole("button", { name: `Delete ${name} and accept` });
  await expect(accept).toBeDisabled();
  const typed = page.getByLabel(`Type ${name} to confirm`);
  await typed.fill(name.slice(0, -1));
  await expect(accept).toBeDisabled();
  await typed.fill(name);
  await expect(accept).toBeEnabled();
});
