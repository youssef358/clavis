import { expect, test } from "@playwright/test";
import { collectErrors, signIn } from "./helpers";
import { WEB_ORIGIN } from "./ports";
import { EXPIRED_SIGN_IN_REF } from "./stub-api";

// A read that needed the member's GitHub sign-in, which GitHub would not renew: the browser
// goes to GitHub to sign in again and comes back to the page it was on, with no error to read.

test("an add refused for an expired GitHub sign-in signs in again and comes back to the Workspace", async ({
  page,
  context,
}) => {
  const errors = collectErrors(page);
  await signIn(context);
  await page.goto("/workspace");
  const field = page.getByRole("textbox", { name: "Repository" });
  await field.fill(EXPIRED_SIGN_IN_REF);

  const signInRequest = page.waitForRequest(
    (request) => request.method() === "POST" && request.url().endsWith("/api/auth/sign-in/social"),
  );
  const backToWorkspace = page.waitForRequest(
    (request) => request.isNavigationRequest() && request.url() === `${WEB_ORIGIN}/workspace`,
  );
  await page.getByRole("button", { name: "Add repository" }).click();

  expect((await signInRequest).postDataJSON()).toMatchObject({
    provider: "github",
    callbackURL: "/workspace",
    errorCallbackURL: "/sign-in?next=%2Fworkspace",
  });
  await backToWorkspace;
  await page.waitForLoadState("load");
  await expect(page).toHaveURL(`${WEB_ORIGIN}/workspace`);
  // The page was loaded again: the field is empty, and no refusal is shown.
  await expect(page.getByRole("textbox", { name: "Repository" })).toHaveValue("");
  await expect(page.getByText(/sign out/i)).toHaveCount(0);
  await expect(page.getByText(/GitHub sign-in has expired/)).toHaveCount(0);
  // The refusal itself is the 401 the browser logs; nothing else went wrong.
  expect(errors.filter((error) => !/\b401\b/.test(error))).toEqual([]);
});
