import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { RepoLinks } from "@/components/dashboard/repo-summary";
import { ORG_ID, repo } from "./helpers/workspace";

describe("RepoLinks", () => {
  it("links to the wiki as the Organization reads it, and to the member's chats", () => {
    render(<RepoLinks orgId={ORG_ID} repo={repo()} />);
    expect(screen.getByRole("link", { name: "Read the wiki" }).getAttribute("href")).toBe(
      "/repos/sindresorhus/is/wiki",
    );
    expect(screen.getByRole("link", { name: "Chat" }).getAttribute("href")).toBe(
      "/repos/sindresorhus/is/chat",
    );
    // A public repository's public address is on the repository page, not here.
    expect(screen.getAllByRole("link")).toHaveLength(2);
  });

  it("offers neither while the repository has no wiki", () => {
    const { container } = render(<RepoLinks orgId={ORG_ID} repo={repo({ wiki: null })} />);
    expect(container.textContent).toBe("");
  });
});
