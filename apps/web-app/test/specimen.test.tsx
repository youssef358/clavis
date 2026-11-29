import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SpecimenPage from "@/app/specimen/page";
import { OXBLOOD, OXBLOOD_ON_DARK } from "@/lib/brand/identity";
import { isNotFound } from "./helpers/next";

// MermaidDiagram renders through mermaid in the browser only; the specimen's diagram stays its
// source here.
vi.mock("mermaid", () => ({
  default: { initialize: vi.fn(), render: vi.fn(() => new Promise(() => undefined)) },
}));

// A pass-through spy: the page still reads the real stylesheet, and the test sees whether it did.
const readFileSync = vi.hoisted(() => vi.fn());
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  readFileSync.mockImplementation(original.readFileSync);
  return { ...original, default: { ...original, readFileSync }, readFileSync };
});

/** The five code colours of the highlighter (app/globals.css). */
const CODE_TOKENS = ["keyword", "string", "comment", "number", "title"] as const;

beforeEach(() => {
  readFileSync.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("/specimen", () => {
  it("is not found in a production build", async () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(await isNotFound(Promise.resolve().then(() => SpecimenPage()))).toBe(true);
  });

  it("reads the stylesheet only after the production check", async () => {
    vi.stubEnv("NODE_ENV", "production");
    await isNotFound(Promise.resolve().then(() => SpecimenPage()));
    expect(readFileSync).not.toHaveBeenCalled();

    vi.stubEnv("NODE_ENV", "development");
    render(SpecimenPage());
    expect(readFileSync).toHaveBeenCalled();
  });

  it("shows every section of the design system in development", () => {
    vi.stubEnv("NODE_ENV", "development");
    render(SpecimenPage());
    for (const section of [
      "Logo",
      "Colour",
      "Type",
      "Spacing, radii, shadows and motion",
      "Components",
      "Chat",
      "A wiki page",
    ]) {
      expect(screen.getByRole("region", { name: section })).toBeDefined();
    }
    expect(screen.getAllByText("--primary")).toHaveLength(2);
    expect(screen.getByRole("rowheader", { name: "Body text" })).toBeDefined();
  });

  it("draws each panel from its own block", () => {
    vi.stubEnv("NODE_ENV", "development");
    render(SpecimenPage());
    expect(screen.getAllByText("--overlay")).toHaveLength(2);
    expect(screen.getAllByText("--chart-5")).toHaveLength(2);
    expect(screen.getAllByText(OXBLOOD).length).toBeGreaterThan(0);
    expect(screen.getAllByText(OXBLOOD_ON_DARK).length).toBeGreaterThan(0);
  });

  it("shows the code colours in both modes, and a sample the highlighter draws in all five", () => {
    vi.stubEnv("NODE_ENV", "development");
    render(SpecimenPage());
    for (const token of CODE_TOKENS) {
      expect(screen.getAllByText(`--code-${token}`)).toHaveLength(2);
    }
    expect(screen.getByRole("heading", { level: 3, name: "light: code" })).toBeDefined();
    expect(screen.getByRole("heading", { level: 3, name: "dark: code" })).toBeDefined();
    const code = document.querySelector(".wiki-prose pre code.hljs");
    expect(code).not.toBeNull();
    for (const token of CODE_TOKENS) {
      expect(code?.querySelector(`.hljs-${token}`), token).not.toBeNull();
    }
  });

  it("shows the components added since, and the chat's pieces", () => {
    vi.stubEnv("NODE_ENV", "development");
    render(SpecimenPage());
    expect(screen.getByRole("navigation", { name: "Breadcrumb" })).toBeDefined();
    expect(screen.getByRole("progressbar", { name: "Pages written" })).toBeDefined();
    expect(screen.getByText("No chats yet")).toBeDefined();
    const chat = screen.getByRole("region", { name: "Chat" });
    expect(within(chat).getByRole("region", { name: "Messages" })).toBeDefined();
    expect(within(chat).getByRole("log")).toBeDefined();
    expect(within(chat).getByText("How does a request find its handler?")).toBeDefined();
    // The sample answer says what it relied on: its Sources open, everything read folded.
    expect(within(chat).getByRole("region", { name: "Sources" })).toBeDefined();
    expect(within(chat).getByRole("button", { name: "Everything read (2)" })).toBeDefined();
    // An answer's steps: the reads done, the one under way, and the line they fold into.
    expect(within(chat).getByText("src/table.ts").textContent).toBe("src/table.ts");
    expect(within(chat).getByText(/^Read the wiki page Request routing/)).toBeDefined();
    expect(
      within(chat).getByRole("button", { name: "Read 2 files and 1 wiki page" }),
    ).toBeDefined();
    expect(within(chat).getByText("You stopped this answer.")).toBeDefined();
    expect(within(chat).getByRole("textbox", { name: "Your question" })).toBeDefined();
    expect(within(chat).getByRole("button", { name: "Send" })).toBeDefined();
  });

  it("shows a wiki page's anchors, its contents and which wiki it is", () => {
    vi.stubEnv("NODE_ENV", "development");
    render(SpecimenPage());
    const page = screen.getByRole("region", { name: "A wiki page" });
    expect(
      within(page).getByRole("link", { name: "Link to this section: Matching" }),
    ).toBeDefined();
    const contents = within(page).getByRole("navigation", { name: "On this page" });
    expect(within(contents).getByRole("link", { name: "Matching" }).getAttribute("href")).toBe(
      "#matching",
    );
    expect(within(page).getByText(/The public wiki: anyone can read it\./)).toBeDefined();
    // Its Citations: folded under the title, then again at its foot.
    expect(page.querySelector("details summary")?.textContent).toBe(
      "Written from 2 source files, 3 ranges",
    );
    expect(within(page).getByRole("heading", { level: 2, name: "Sources" })).toBeDefined();
  });

  it("has one main landmark and the specimen's title and the sample page's title as h1", () => {
    vi.stubEnv("NODE_ENV", "development");
    render(SpecimenPage());
    expect(screen.getAllByRole("main")).toHaveLength(1);
    // The chat's sample answer opens with a `#`, which the chat variant sets as an h2.
    expect(screen.getAllByRole("heading", { level: 1 }).map((h) => h.textContent)).toEqual([
      "Specimen",
      "Request routing",
    ]);
  });
});
