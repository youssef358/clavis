import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers";
import { LEGAL_CONTACT_EMAIL } from "./ports";

// The privacy policy and the terms are reached from the footer of every page the site frames,
// and from beside each button that signs in. pages.spec.ts checks the pages themselves (axe,
// focus, the phone's width, both modes).

/** Follows `name` inside the footer's "Legal" list and lands on the page titled `title`. */
async function followFooter(page: Page, name: string, title: string): Promise<void> {
  const legal = page.getByRole("contentinfo").getByRole("navigation", { name: "Legal" });
  await legal.getByRole("link", { name }).click();
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
}

test("the footer links the privacy policy and the terms, signed out", async ({ page }) => {
  await page.goto("/");
  await followFooter(page, "Privacy", "Privacy policy");
  await expect(page).toHaveURL(/\/privacy$/);
  await followFooter(page, "Terms", "Terms of use");
  await expect(page).toHaveURL(/\/terms$/);
});

test("a member reads the terms from a public wiki's footer", async ({ page, context }) => {
  await signIn(context, "ada");
  await page.goto("/wiki");
  await followFooter(page, "Terms", "Terms of use");
  // Still under the Organization's header, with its footer.
  await expect(page.getByRole("contentinfo")).toBeVisible();
});

test("the sign-in page says what signing in agrees to, and links both", async ({ page }) => {
  await page.goto("/sign-in");
  const agreement = page.getByText("By signing in you agree to the");
  await expect(agreement).toHaveText(
    "By signing in you agree to the Terms and the Privacy policy.",
  );
  await agreement.getByRole("link", { name: "Terms" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Terms of use" })).toBeVisible();
  await page.goBack();
  await page
    .getByText("By signing in you agree to the")
    .getByRole("link", { name: "Privacy policy" })
    .click();
  await expect(page.getByRole("heading", { level: 1, name: "Privacy policy" })).toBeVisible();
});

test("the landing says it beside its sign-in button", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("main").getByText("By signing in you agree to the")).toHaveText(
    "By signing in you agree to the Terms and the Privacy policy.",
  );
});

for (const path of ["/privacy", "/terms"]) {
  test(`${path} ends with the contact address the server was started with`, async ({ page }) => {
    await page.goto(path);
    const contact = page.getByRole("region", { name: "Contact" });
    await expect(contact.getByRole("link", { name: LEGAL_CONTACT_EMAIL })).toHaveAttribute(
      "href",
      `mailto:${LEGAL_CONTACT_EMAIL}`,
    );
  });
}
