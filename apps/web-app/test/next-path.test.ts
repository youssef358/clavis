import { describe, expect, it } from "vitest";
import { safeNextPath, signInPath } from "@/lib/next-path";

describe("safeNextPath", () => {
  it("keeps a path on this site, with its query and fragment", () => {
    for (const path of [
      "/",
      "/workspace",
      "/settings?tab=llm",
      "/repos/acme/widgets/wiki/overview#setup",
      "/wiki/acme/widgets",
    ]) {
      expect(safeNextPath(path), path).toBe(path);
    }
  });

  it("normalises the path the way the browser would read it", () => {
    expect(safeNextPath("/orgs/./org_a/../org_b")).toBe("/orgs/org_b");
    expect(safeNextPath("/orgs/a b")).toBe("/orgs/a%20b");
  });

  it("refuses anything that could leave the site", () => {
    for (const path of [
      "https://evil.example/",
      "http:/evil.example",
      "//evil.example",
      "//evil.example/orgs",
      "/\\evil.example",
      "\\\\evil.example",
      "/\t/evil.example",
      "/\n/evil.example",
      // "." is dropped and leaves "//evil.example", a protocol-relative URL.
      "/.//evil.example",
      "/..//evil.example",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "orgs/org_a",
      "",
    ]) {
      expect(safeNextPath(path), JSON.stringify(path)).toBe("/");
    }
  });

  it("refuses what is not a single string", () => {
    for (const value of [undefined, null, 42, ["/orgs/a", "/orgs/b"], { next: "/" }]) {
      expect(safeNextPath(value)).toBe("/");
    }
  });

  it("refuses an unreasonably long path", () => {
    expect(safeNextPath(`/${"a".repeat(2048)}`)).toBe("/");
  });
});

describe("signInPath", () => {
  it("names the page to come back to, encoded", () => {
    expect(signInPath("/settings?tab=llm")).toBe("/sign-in?next=%2Fsettings%3Ftab%3Dllm");
  });

  it("leaves next out when it is home, or not safe", () => {
    expect(signInPath("/")).toBe("/sign-in");
    expect(signInPath("//evil.example")).toBe("/sign-in");
  });
});
