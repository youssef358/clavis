import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import SettingsLayout from "@/app/(member)/settings/layout";

const navigation = vi.hoisted(() => ({ pathname: "/settings" }));
vi.mock("next/navigation", () => ({ usePathname: () => navigation.pathname }));

describe("/settings layout", () => {
  it("puts the settings' sections beside the page, the current one marked", () => {
    render(
      SettingsLayout({
        params: Promise.resolve({}),
        children: <p>The LLM Configuration</p>,
      }),
    );
    const sections = screen.getByRole("navigation", { name: "Settings" });
    expect(
      within(sections)
        .getAllByRole("link")
        .map((link) => [
          link.textContent,
          link.getAttribute("href"),
          link.getAttribute("aria-current"),
        ]),
    ).toEqual([
      ["LLM Configuration", "/settings", "page"],
      ["Members", "/settings/members", null],
      ["Organization", "/settings/organization", null],
    ]);
    expect(screen.getByText("The LLM Configuration")).toBeDefined();
  });
});
