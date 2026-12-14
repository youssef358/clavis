import { expect, test } from "@playwright/test";
import {
  collectErrors,
  expectNoAxeViolations,
  expectNoHorizontalScroll,
  saveScreenshot,
  signIn,
} from "./helpers";

// A repository's automatic refresh, on its page: Clavis's own weekly check for a public
// repository, and an Organization's schedule for a private one, which an admin sets.

const PRIVATE_REPO = "/repos/acme/ledger";
const PUBLIC_REPO = "/repos/acme/widgets";

test("an admin sets a private repository's automatic refresh", async ({ page, context }, info) => {
  const errors = collectErrors(page);
  await signIn(context);
  await page.goto(PRIVATE_REPO);
  const section = page.getByRole("region", { name: "Automatic refresh" });
  const summary = section.getByLabel("Current automatic refresh");
  await expect(summary).toContainText("Every day");
  await expect(
    section.getByText("Each refresh that finds new commits counts toward the 100 Generations"),
  ).toBeVisible();
  await expectNoAxeViolations(page);
  await expectNoHorizontalScroll(page);
  await saveScreenshot(page, info, "repository-automatic-refresh");

  await section.getByLabel("How often").selectOption("days");
  await section.getByLabel("Days").fill("3");
  await section.getByRole("button", { name: "Save" }).click();
  await expect(section.getByRole("status")).toHaveText("Saved.");
  await expect(summary).toContainText("Every 3 days");
  expect(errors).toEqual([]);
});

test("a member reads a private repository's automatic refresh", async ({ page, context }) => {
  await signIn(context, "charles");
  await page.goto(PRIVATE_REPO);
  const section = page.getByRole("region", { name: "Automatic refresh" });
  await expect(section.getByLabel("Current automatic refresh")).toContainText("Every day");
  await expect(section.getByText("Only admins can change it.")).toBeVisible();
  await expect(section.getByRole("button")).toHaveCount(0);
});

test("a public repository says Clavis checks it every 7 days", async ({ page, context }) => {
  await signIn(context);
  await page.goto(PUBLIC_REPO);
  await expect(page.getByRole("region", { name: "Automatic refresh" })).toHaveText(
    "Automatic refreshClavis checks this repository for new commits every 7 days. Next check: 20 Nov 2026, 09:00 UTC.",
  );
});
