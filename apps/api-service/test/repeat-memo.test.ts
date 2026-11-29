import { describe, expect, it } from "vitest";
import { createRepeatMemo, repeatNote } from "../src/tools/repeat-memo.js";

describe("repeatNote", () => {
  it("points at the earlier result without saying where it is", () => {
    expect(repeatNote("grep")).toBe(
      "You already called grep with these arguments; its result is already in this " +
        "conversation. Use it, or call a tool with different arguments.",
    );
  });
});

describe("createRepeatMemo", () => {
  it("has seen a call once it is remembered", () => {
    const memo = createRepeatMemo();
    expect(memo.seen("read_file", { path: "src/index.ts", startLine: 3 })).toBe(false);
    memo.remember("read_file", { path: "src/index.ts", startLine: 3 });
    expect(memo.seen("read_file", { path: "src/index.ts", startLine: 3 })).toBe(true);
  });

  it("has not seen a call it forgot", () => {
    const memo = createRepeatMemo();
    memo.remember("grep", { pattern: "x" });
    memo.forget("grep", { pattern: "x" });
    expect(memo.seen("grep", { pattern: "x" })).toBe(false);
  });

  it("compares arguments whatever the order of their keys, at any depth", () => {
    const memo = createRepeatMemo();
    memo.remember("grep", { pattern: "x", glob: "*.ts", deep: { b: 1, a: [2] } });
    expect(memo.seen("grep", { deep: { a: [2], b: 1 }, glob: "*.ts", pattern: "x" })).toBe(true);
    memo.forget("grep", { glob: "*.ts", deep: { a: [2], b: 1 }, pattern: "x" });
    expect(memo.seen("grep", { pattern: "x", glob: "*.ts", deep: { b: 1, a: [2] } })).toBe(false);
  });

  it("tells another tool, or another argument, from a call it has seen", () => {
    const memo = createRepeatMemo();
    memo.remember("glob", { pattern: "*.ts" });
    memo.remember("glob", { pattern: ["a", "b"] });
    expect(memo.seen("grep", { pattern: "*.ts" })).toBe(false);
    expect(memo.seen("glob", { pattern: "*.md" })).toBe(false);
    expect(memo.seen("glob", { pattern: "*.ts", extra: 1 })).toBe(false);
    // Array order is part of the arguments.
    expect(memo.seen("glob", { pattern: ["b", "a"] })).toBe(false);
  });

  it("forgets only the call it is told to", () => {
    const memo = createRepeatMemo();
    memo.remember("list_dir", { path: "src" });
    memo.remember("list_dir", { path: "." });
    memo.forget("list_dir", { path: "src" });
    expect(memo.seen("list_dir", { path: "." })).toBe(true);
  });
});
