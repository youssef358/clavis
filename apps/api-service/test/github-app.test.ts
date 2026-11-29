import { describe, expect, it } from "vitest";
import { buildInstallUrl } from "../src/github/app.js";

describe("buildInstallUrl", () => {
  it("points at the app's install page and carries the org as state", () => {
    const url = new URL(buildInstallUrl("clavis-local", "org_abc"));
    expect(url.origin + url.pathname).toBe(
      "https://github.com/apps/clavis-local/installations/new",
    );
    expect(url.searchParams.get("state")).toBe("org_abc");
  });

  it("encodes org ids that need escaping", () => {
    const url = new URL(buildInstallUrl("clavis-local", "org/with space"));
    expect(url.searchParams.get("state")).toBe("org/with space");
  });
});
