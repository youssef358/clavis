import { describe, expect, it } from "vitest";
import { repoTrail, workspaceTrail } from "@/lib/trail";

describe("the breadcrumbs above a page", () => {
  it("start at the Workspace", () => {
    expect(workspaceTrail()).toEqual([{ label: "Workspace", href: "/workspace" }]);
  });

  it("go down to a repository", () => {
    expect(repoTrail("acme/widgets")).toEqual([
      { label: "Workspace", href: "/workspace" },
      { label: "acme/widgets", href: "/repos/acme/widgets" },
    ]);
  });

  it("encode each part of the name they put in a link", () => {
    expect(repoTrail("acme/wid?gets#1").map((entry) => entry.href)).toEqual([
      "/workspace",
      "/repos/acme/wid%3Fgets%231",
    ]);
  });
});
