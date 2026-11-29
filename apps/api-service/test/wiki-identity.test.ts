import { describe, expect, it } from "vitest";
import { normalizeCommitSha } from "../src/wiki/identity.js";

const SHA = "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d";

describe("normalizeCommitSha", () => {
  it("trims and lowercases a full SHA", () => {
    expect(normalizeCommitSha(` ${SHA.toUpperCase()}\n`)).toBe(SHA);
  });

  it("returns an already normalised SHA unchanged", () => {
    expect(normalizeCommitSha(SHA)).toBe(SHA);
  });

  it.each([
    ["an abbreviated SHA", SHA.slice(0, 7)],
    ["a 64-character object id", "a".repeat(64)],
    ["non-hex characters", "g".repeat(40)],
    ["an empty string", ""],
    ["a ref name", "refs/heads/main"],
  ])("rejects %s", (_label, input) => {
    expect(() => normalizeCommitSha(input)).toThrow(/full 40-character commit SHA/);
  });
});
