import { cleanup, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { FirstRun } from "@/components/dashboard/first-run";
import type { LlmSetup } from "@/lib/llm-config";

const INSTALL = "https://github.com/apps/clavis-dev/installations/new?state=org_a";

function renderPanel(llm: LlmSetup, installUrl: string | null = INSTALL) {
  render(
    <FirstRun installUrl={installUrl} canInstall llm={llm}>
      <p>The add form</p>
    </FirstRun>,
  );
  return screen.getByRole("region", { name: "Add your first repository" });
}

describe("FirstRun", () => {
  it("explains the two paths, with the add form inside", () => {
    const panel = renderPanel({ state: "missing" });
    expect(within(panel).getByRole("heading", { level: 2 }).textContent).toBe(
      "Add your first repository",
    );
    expect(
      within(panel)
        .getAllByRole("heading", { level: 3 })
        .map((heading) => heading.textContent),
    ).toEqual(["A public repository", "A private repository"]);
    expect(panel.textContent).toContain("Clavis notifies you when the wiki is published.");
    expect(within(panel).getByText("The add form")).toBeDefined();
  });

  it("links to the GitHub App's installation when api-service offers one", () => {
    const panel = renderPanel({ state: "missing" });
    expect(
      within(panel).getByRole("link", { name: "Install the GitHub App" }).getAttribute("href"),
    ).toBe(INSTALL);
  });

  it("still names the GitHub App without a link when there is none", () => {
    const panel = renderPanel({ state: "missing" }, null);
    expect(within(panel).queryByRole("link", { name: "Install the GitHub App" })).toBeNull();
    expect(panel.textContent).toContain("The Clavis GitHub App, installed on the account");
  });

  it("offers an LLM Configuration as optional, and says where a private repository's code goes", () => {
    for (const llm of [
      { state: "missing" },
      { state: "saved", model: "qwen/qwen3-235b-a22b-2507" },
      { state: "unavailable" },
    ] satisfies LlmSetup[]) {
      const panel = renderPanel(llm);
      expect(panel.textContent).toContain(
        "Optional: an LLM Configuration, this Organization's own OpenRouter key. On Clavis's " +
          "key, a private repository's code is sent to Clavis's model provider.",
      );
      cleanup();
    }
  });

  it("names the model of a saved LLM Configuration", () => {
    const panel = renderPanel({ state: "saved", model: "qwen/qwen3-235b-a22b-2507" });
    expect(panel.textContent).toContain("Saved, with the model qwen/qwen3-235b-a22b-2507.");
    expect(panel.textContent).not.toContain("No LLM Configuration is saved");
    expect(within(panel).queryByRole("link", { name: "Settings" })).toBeNull();
  });

  it("says none is saved, who pays meanwhile, and where an admin saves one", () => {
    const panel = renderPanel({ state: "missing" });
    expect(panel.textContent).toContain(
      "No LLM Configuration is saved: private repositories are generated and answered on " +
        "Clavis's key, within its daily limits. An admin can save an OpenRouter key in " +
        "Settings to use the Organization's own.",
    );
    expect(within(panel).getByRole("link", { name: "Settings" }).getAttribute("href")).toBe(
      "/settings",
    );
  });

  it("still says who pays when the LLM Configuration's state could not be known", () => {
    const panel = renderPanel({ state: "unavailable" });
    expect(panel.textContent).toContain("Optional: an LLM Configuration");
    expect(panel.textContent).toContain(
      "Private repositories are generated and answered on Clavis's key within its daily " +
        "limits, or on the Organization's own key once an admin saves one.",
    );
    expect(panel.textContent).not.toContain("Saved, with the model");
    expect(panel.textContent).not.toContain("No LLM Configuration is saved");
    expect(within(panel).queryByRole("link", { name: "Settings" })).toBeNull();
  });
});
