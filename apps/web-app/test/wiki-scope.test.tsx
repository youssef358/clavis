import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { WikiScope } from "@/components/wiki/wiki-scope";

const SHA = "4fd3b9a1c2e5d6f708192a3b4c5d6e7f80912a3b";
const PUBLISHED = "2026-11-08T09:00:00.000Z";

describe("WikiScope", () => {
  it("says the public wiki is anyone's, and gives its address when asked", () => {
    render(
      <WikiScope
        scope="public"
        commitSha={SHA}
        publishedAt={PUBLISHED}
        publicAddress="/wiki/sindresorhus/is"
      />,
    );
    expect(screen.getByText("The public wiki: anyone can read it.")).toBeDefined();
    expect(screen.getByRole("link", { name: "/wiki/sindresorhus/is" }).getAttribute("href")).toBe(
      "/wiki/sindresorhus/is",
    );
    const line = screen.getByText(/Generated from/);
    expect(line.textContent).toBe("Generated from 4fd3b9a · published 8 Nov 2026, 09:00 UTC");
    expect(line.querySelector("code")?.getAttribute("title")).toBe(SHA);
    expect(line.querySelector("time")?.getAttribute("dateTime")).toBe(PUBLISHED);
  });

  it("leaves the address out unless asked", () => {
    render(<WikiScope scope="public" commitSha={SHA} publishedAt={PUBLISHED} />);
    expect(screen.getByText("The public wiki: anyone can read it.")).toBeDefined();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("says an Organization's own wiki is its members' only, with no public address", () => {
    render(
      <WikiScope
        scope="org"
        commitSha={SHA}
        publishedAt={PUBLISHED}
        publicAddress="/wiki/acme/secret"
      />,
    );
    expect(
      screen.getByText("This Organization's own wiki: only its members can read it."),
    ).toBeDefined();
    expect(screen.queryByRole("link")).toBeNull();
  });
});
