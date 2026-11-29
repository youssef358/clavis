import { describe, expect, it } from "vitest";
import { movedAddress, withQuery } from "@/lib/moved-addresses";

const REPO_ID = "0b6f1d1e-3a4c-4f4e-9a55-1d2c3b4a5f60";
const names = (repoId: string) => (repoId === REPO_ID ? "acme/widgets" : null);
const moved = (...path: string[]) => movedAddress(path, names);

describe("movedAddress", () => {
  it("moves the Workspace and Settings", () => {
    expect(moved()).toBe("/workspace");
    expect(moved("settings")).toBe("/settings");
    expect(moved("settings", "members")).toBe("/settings/members");
    expect(moved("settings", "organization")).toBe("/settings/organization");
  });

  it("moves a repository's pages to its name", () => {
    expect(moved("repos", REPO_ID)).toBe("/repos/acme/widgets");
    expect(moved("repos", REPO_ID, "wiki")).toBe("/repos/acme/widgets/wiki");
    expect(moved("repos", REPO_ID, "wiki", "architecture")).toBe(
      "/repos/acme/widgets/wiki/architecture",
    );
    expect(moved("repos", REPO_ID, "chat")).toBe("/repos/acme/widgets/chat");
    expect(moved("repos", REPO_ID, "chat", "s 1")).toBe("/repos/acme/widgets/chat/s%201");
  });

  it("has no address for a path no page had, nor for a repository outside the Workspace", () => {
    expect(moved("settings", "billing")).toBeNull();
    expect(moved("repos")).toBeNull();
    expect(moved("repos", "8a1f0c52-5d0e-4a8e-9a4c-2f1f8f7f6b99")).toBeNull();
    expect(moved("repos", REPO_ID, "issues")).toBeNull();
    expect(moved("repos", REPO_ID, "wiki", "a", "b")).toBeNull();
    expect(moved("members")).toBeNull();
  });

  it("has no address for a dot segment, even where a lookup would find a repository", () => {
    const anything = () => "acme/widgets";
    expect(movedAddress(["repos", ".."], anything)).toBeNull();
    expect(movedAddress(["repos", ".", "wiki"], anything)).toBeNull();
    expect(moved("repos", REPO_ID, "wiki", "..")).toBeNull();
    expect(moved("repos", REPO_ID, "chat", ".")).toBeNull();
  });
});

describe("withQuery", () => {
  it("keeps every value of the query, and nothing for none", () => {
    expect(withQuery("/workspace", {})).toBe("/workspace");
    expect(
      withQuery("/workspace", { github: "installed", add: ["a/b", "c/d"], gone: undefined }),
    ).toBe("/workspace?github=installed&add=a%2Fb&add=c%2Fd");
  });

  it("encodes a value or a name holding &, # or =, so none can add a parameter or a fragment", () => {
    expect(withQuery("/workspace", { add: "a&b=c#d", "x=y": "1&2" })).toBe(
      "/workspace?add=a%26b%3Dc%23d&x%3Dy=1%262",
    );
  });
});
