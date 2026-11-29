import { describe, expect, it } from "vitest";
import { parseRepoRef } from "../src/github/repo-ref.js";

describe("parseRepoRef", () => {
  it.each([
    ["https://github.com/vercel/next.js", "vercel", "next.js"],
    ["https://github.com/vercel/next.js.git", "vercel", "next.js"],
    ["https://github.com/vercel/next.js/tree/main/packages", "vercel", "next.js"],
    ["http://github.com/vercel/next.js", "vercel", "next.js"],
    ["github.com/vercel/next.js", "vercel", "next.js"],
    ["git@github.com:vercel/next.js.git", "vercel", "next.js"],
    ["vercel/next.js", "vercel", "next.js"],
    ["  vercel/next.js  ", "vercel", "next.js"],
  ])("parses %s", (input, owner, repo) => {
    expect(parseRepoRef(input)).toEqual({ owner, repo });
  });

  it.each([
    "",
    "vercel",
    "https://gitlab.com/vercel/next.js",
    "https://github.com/vercel",
    "../../etc/passwd",
    "vercel/next.js/extra/segments/deep",
  ])("rejects %s", (input) => {
    expect(parseRepoRef(input)).toBeNull();
  });
});
