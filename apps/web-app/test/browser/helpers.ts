import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import {
  expect,
  type BrowserContext,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";
import { SESSION_COOKIE, type Persona } from "./fixtures";

/** Where the screenshots go: CI uploads this folder for review (git and Prettier skip .cache). */
const SCREENSHOTS = fileURLToPath(new URL("../../.cache/browser/screenshots/", import.meta.url));

/** The WCAG levels every page is held to: 2.0, 2.1 and 2.2, A and AA. */
export const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

/**
 * A signed-in browser: Better Auth's session cookie, which the stub services accept, its value
 * naming who is signed in (fixtures.ts PERSONAS).
 */
export async function signIn(context: BrowserContext, persona: Persona = "ada"): Promise<void> {
  await context.addCookies([
    {
      name: SESSION_COOKIE,
      value: `${persona}.signature`,
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
}

/** Every error the page logs or throws, from now on: a hydration mismatch is one. */
export function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

/** No WCAG 2.2 AA violation that axe can find on the page as it is now. */
export async function expectNoAxeViolations(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  expect(
    violations.map((violation) => ({
      rule: violation.id,
      where: violation.nodes.map((node) => node.target.join(" ")),
    })),
  ).toEqual([]);
}

/**
 * Tabs through the page from the top and checks that each stop shows the focus ring: an outline
 * or a box shadow in the --ring colour. Stops after `stops` stops, or when focus leaves the page.
 */
export async function expectFocusVisible(page: Page, stops = 8): Promise<void> {
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
    window.scrollTo(0, 0);
  });
  let checked = 0;
  for (let stop = 1; stop <= stops; stop += 1) {
    await page.keyboard.press("Tab");
    const focus = await page.evaluate(async () => {
      const element = document.activeElement;
      if (!(element instanceof HTMLElement) || element === document.body) return null;
      // A control's ring fades in (`transition-all`): read it once the transition is over. An
      // endless animation never ends, and a cancelled one rejects `finished`: neither is waited.
      const ending = element
        .getAnimations()
        .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity);
      await Promise.allSettled(ending.map((animation) => animation.finished));
      const probe = document.createElement("span");
      probe.style.color = "var(--ring)";
      element.parentElement?.appendChild(probe);
      const ring = getComputedStyle(probe).color;
      probe.remove();
      const style = getComputedStyle(element);
      const outlined =
        style.outlineStyle !== "none" &&
        Number.parseFloat(style.outlineWidth) >= 2 &&
        style.outlineColor === ring;
      const label = element.getAttribute("aria-label") ?? element.textContent ?? "";
      return {
        name: `${element.tagName.toLowerCase()} "${label.trim().slice(0, 40)}"`,
        visible: outlined || style.boxShadow.includes(ring),
      };
    });
    if (focus === null) break;
    expect(focus.visible, `focus ring on Tab stop ${stop}, ${focus.name}`).toBe(true);
    checked += 1;
  }
  expect(checked, "Tab stops checked").toBeGreaterThanOrEqual(3);
}

/**
 * `target` draws the focus ring (`drawn`, the default) or does not: the ring is an outline of
 * at least 2 px, or a box shadow, in the --ring colour. For an element that draws the ring
 * around a control it holds (the chat's composer, whose group rings the focused textarea).
 */
export async function expectRing(target: Locator, drawn = true): Promise<void> {
  await expect
    .poll(
      () =>
        target.evaluate((element) => {
          const probe = document.createElement("span");
          probe.style.color = "var(--ring)";
          (element.parentElement ?? element).appendChild(probe);
          const ring = getComputedStyle(probe).color;
          probe.remove();
          const style = getComputedStyle(element);
          const outlined =
            style.outlineStyle !== "none" &&
            Number.parseFloat(style.outlineWidth) >= 2 &&
            style.outlineColor === ring;
          return outlined || style.boxShadow.includes(ring);
        }),
      { message: `${target.toString()} ${drawn ? "draws the" : "draws no"} focus ring` },
    )
    .toBe(drawn);
}

/** Nothing wider than the viewport: the page never scrolls sideways. */
export async function expectNoHorizontalScroll(page: Page): Promise<void> {
  // clientWidth is the viewport less any vertical scrollbar: what the page can lay out in.
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth, `page width at a ${clientWidth} px layout width`).toBeLessThanOrEqual(
    clientWidth,
  );
}

/** A full-page screenshot for review, named after the project and the page. */
export async function saveScreenshot(page: Page, info: TestInfo, name: string): Promise<void> {
  const folder = `${SCREENSHOTS}${info.project.name}`;
  mkdirSync(folder, { recursive: true });
  // The page as a reader first sees it: nothing focused, at the top, fonts loaded.
  await page.evaluate(async () => {
    (document.activeElement as HTMLElement | null)?.blur();
    window.scrollTo(0, 0);
    // The rings of the last Tab stops fade out (`transition-all`): wait for every animation
    // that ends (an endless one, a spinner, never would). A cancelled one rejects `finished`.
    const ending = document
      .getAnimations()
      .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity);
    await Promise.allSettled(ending.map((animation) => animation.finished));
    await document.fonts.ready;
  });
  await page.screenshot({ path: `${folder}/${name}.png`, fullPage: true });
}

/** Whether the project emulates a system that prefers dark. */
export function prefersDark(info: TestInfo): boolean {
  return info.project.use.colorScheme === "dark";
}

/** Whether the project is the phone (playwright.config.ts's PHONE, 360 px wide). */
export function isPhone(info: TestInfo): boolean {
  return info.project.use.isMobile === true;
}
