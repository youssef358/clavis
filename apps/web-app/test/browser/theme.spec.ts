import { expect, test, type Page } from "@playwright/test";
import { THEME_STORAGE_KEY } from "../../lib/theme";

// The theme in a real browser, once: on the desktop project with a light system. pages.spec.ts
// already proves, in both projects, that the system's preference is followed.
test.beforeEach(({ browserName }, info) => {
  void browserName;
  test.skip(info.project.name !== "desktop-light", "runs once, on desktop-light");
});

/** The fill of the diagram's first node, as the browser paints it. */
function nodeFill(page: Page): Promise<string> {
  return page
    .locator(".wiki-prose svg[id^='mermaid-'] .node")
    .first()
    .locator("rect, path, polygon")
    .first()
    .evaluate((shape) => getComputedStyle(shape).fill);
}

test("a chosen theme shows at once, is remembered, and is drawn before any bundle loads", async ({
  page,
}) => {
  await page.goto("/wiki/acme/widgets/architecture");
  await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
  await expect(page.locator(".wiki-prose svg[id^='mermaid-']")).toBeVisible({ timeout: 15_000 });
  const lightFill = await nodeFill(page);

  await page.getByRole("button", { name: "Theme" }).click();
  await page.getByRole("menuitemradio", { name: "Dark" }).click();
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  expect(await page.evaluate((key) => localStorage.getItem(key), THEME_STORAGE_KEY)).toBe("dark");
  // Mermaid draws the diagram again, in the dark palette.
  await expect.poll(() => nodeFill(page)).not.toBe(lightFill);

  // No bundle at all: only the inline theme script can have set the class.
  await page.route("**/_next/static/**", (route) => route.abort());
  await page.reload();
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  await page.unroute("**/_next/static/**");

  // With the bundles back the store hydrates, and keeps the stored choice the script drew.
  await page.reload();
  await expect(page.locator(".wiki-prose svg[id^='mermaid-']")).toBeVisible({ timeout: 15_000 });
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  await page.getByRole("button", { name: "Theme" }).click();
  await page.getByRole("menuitemradio", { name: "System" }).click();
  await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
  expect(await page.evaluate((key) => localStorage.getItem(key), THEME_STORAGE_KEY)).toBeNull();
});

test("the specimen page is not found in a production build", async ({ page }) => {
  const response = await page.goto("/specimen");
  expect(response?.status()).toBe(404);
  await expect(page.getByRole("heading", { level: 1, name: "Page not found" })).toBeVisible();
});

test("the favicon and the Apple touch icon are drawn from the mark", async ({ request }) => {
  const icon = await request.get("/icon");
  expect(icon.headers()["content-type"]).toContain("image/svg+xml");
  expect(await icon.text()).toContain('color="#852416"');
  const apple = await request.get("/apple-icon");
  expect(apple.headers()["content-type"]).toBe("image/png");
});
