import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolExecutionOptions, ToolSet } from "ai";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { repeatNote } from "../src/tools/repeat-memo.js";
import {
  createReadLedger,
  createRepoTools,
  normalizeRepoPath,
  type ReadLedger,
  type RepoToolLimits,
} from "../src/tools/repo-tools.js";
import { runRipgrep } from "../src/tools/ripgrep.js";

let base: string;
let root: string;

/**
 * A checkout as the repo cache leaves it, plus the hostile parts: a sibling directory standing in
 * for another tenant's checkout, a .git directory, and ignore files that try to hide tracked code.
 */
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "clavis-tools-"));
  root = join(base, "checkout");
  const write = (path: string, content: string | Buffer) => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
  };

  writeFileSync(join(base, "outside.txt"), "another tenant's code\n");
  write(
    "src/index.ts",
    Array.from({ length: 50 }, (_, i) => `const value${i + 1} = ${i + 1};`).join("\n") + "\n",
  );
  write("src/deep/util.ts", "export function needleUnique() {}\r\n");
  write("src/flags.ts", "// a literal --pre=calc in a comment\n");
  write("ignored.txt", "ignored-needle\n");
  write(".gitignore", "ignored.txt\n");
  // A repository-supplied ignore file must not hide tracked code from the agent.
  write(".rgignore", "src/\n");
  write(".git/config", "git-needle\n");
  write(".github/workflows/ci.yml", "name: ci\n");
  write("logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x00, 0x0d]));
  // One byte over the 1 MiB ceiling that read_file and rg's --max-filesize share.
  write("dist/bundle.min.js", "x".repeat(1024 * 1024 + 1));
  write("many.txt", Array.from({ length: 30 }, (_, i) => `repeated-match ${i}`).join("\n") + "\n");
  // 200 KB of "a" then "!": the classic catastrophic-backtracking input for (a+)+$.
  write("huge.txt", "a".repeat(200_000) + "!\n");
  // ~300 KB of matching lines (under rg's 1 MB --max-filesize): enough output to hit a byte cap.
  write(
    "bulk/data.txt",
    Array.from({ length: 20_000 }, (_, i) => `bulk line ${i}`).join("\n") + "\n",
  );
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

const callOptions: ToolExecutionOptions<unknown> = {
  toolCallId: "call-1",
  messages: [],
  context: undefined,
};

/** Runs a tool the way the AI SDK does (execute with call options) and returns its text. */
async function call(tools: ToolSet, name: string, input: Record<string, unknown>) {
  const execute = tools[name]?.execute;
  if (!execute) throw new Error(`no executable tool named ${name}`);
  const output: unknown = await execute(input, callOptions);
  if (typeof output !== "string") throw new Error(`${name} returned ${typeof output}, not text`);
  return output;
}

function toolsFor(limits?: Partial<RepoToolLimits>): { tools: ToolSet; ledger: ReadLedger } {
  const ledger = createReadLedger();
  return { tools: createRepoTools(root, { ledger, limits }), ledger };
}

describe("read ledger", () => {
  it("merges overlapping and adjacent ranges per file, sorted by path", () => {
    const ledger = createReadLedger();
    ledger.record("src/b.ts", 10, 20);
    ledger.record("src/a.ts", 30, 40);
    ledger.record("src/a.ts", 1, 10);
    ledger.record("src/a.ts", 5, 12);
    ledger.record("src/a.ts", 13, 15); // adjacent to 1-12
    expect(ledger.citations()).toEqual([
      { path: "src/a.ts", startLine: 1, endLine: 15 },
      { path: "src/a.ts", startLine: 30, endLine: 40 },
      { path: "src/b.ts", startLine: 10, endLine: 20 },
    ]);
  });

  it("rejects a range that is not 1-based and ordered", () => {
    const ledger = createReadLedger();
    expect(() => ledger.record("a.ts", 0, 3)).toThrow(RangeError);
    expect(() => ledger.record("a.ts", 5, 4)).toThrow(RangeError);
  });
});

describe("a repeated call", () => {
  /** A ledger that also counts what read_file recorded. */
  function countingLedger(): { ledger: ReadLedger; records: string[] } {
    const inner = createReadLedger();
    const records: string[] = [];
    return {
      records,
      ledger: {
        record(path, startLine, endLine) {
          records.push(`${path}:${startLine}-${endLine}`);
          inner.record(path, startLine, endLine);
        },
        citations: () => inner.citations(),
      },
    };
  }

  it("of read_file gets the note, spends no budget and records the range once", async () => {
    // Lines 1 to 9 of src/index.ts are 20 bytes each as returned.
    const { ledger, records } = countingLedger();
    const tools = createRepoTools(root, { ledger, readBudgetBytes: 100 });

    const first = await call(tools, "read_file", { path: "src/index.ts", endLine: 3 });
    expect(first.split("\n")[0]).toBe("src/index.ts (lines 1-3 of 50)");
    expect(await call(tools, "read_file", { endLine: 3, path: "src/index.ts" })).toBe(
      repeatNote("read_file"),
    );
    // 40 bytes are left, not 40 less another 60: the next read returns two whole lines.
    const next = await call(tools, "read_file", { path: "src/index.ts", startLine: 4 });
    expect(next.split("\n")[0]).toBe("src/index.ts (lines 4-5 of 50)");

    expect(records).toEqual(["src/index.ts:1-3", "src/index.ts:4-5"]);
    expect(ledger.citations()).toEqual([{ path: "src/index.ts", startLine: 1, endLine: 5 }]);
  });

  it.each([
    ["grep", { pattern: "needleUnique" }],
    ["glob", { pattern: "*.ts" }],
    ["list_dir", { path: "src" }],
  ])("of %s gets the note", async (name, input) => {
    const { tools } = toolsFor();
    expect(await call(tools, name, input)).not.toBe(repeatNote(name));
    expect(await call(tools, name, input)).toBe(repeatNote(name));
  });

  it("still calls onToolCall", async () => {
    let calls = 0;
    const tools = createRepoTools(root, { ledger: createReadLedger(), onToolCall: () => calls++ });
    await call(tools, "glob", { pattern: "*.ts" });
    expect(await call(tools, "glob", { pattern: "*.ts" })).toBe(repeatNote("glob"));
    expect(calls).toBe(2);
  });

  it("is a repeat only within one tool set", async () => {
    const { tools: first } = toolsFor();
    const { tools: second } = toolsFor();
    await call(first, "grep", { pattern: "needleUnique" });
    expect(await call(second, "grep", { pattern: "needleUnique" })).toBe(
      "src/deep/util.ts:1:export function needleUnique() {}",
    );
  });

  it("is still cancelled rather than answered", async () => {
    const { tools } = toolsFor();
    await call(tools, "list_dir", { path: "." });
    const stopped = new AbortController();
    stopped.abort();
    const execute = tools.list_dir?.execute;
    if (!execute) throw new Error("list_dir is not executable");
    await expect(
      Promise.resolve(execute({ path: "." }, { ...callOptions, abortSignal: stopped.signal })),
    ).rejects.toThrow();
  });

  it("made side by side runs once, and the other call gets the note", async () => {
    const { tools } = toolsFor();
    const answers = await Promise.all([
      call(tools, "list_dir", { path: "src" }),
      call(tools, "list_dir", { path: "src" }),
    ]);
    expect(answers.filter((answer) => answer === repeatNote("list_dir"))).toHaveLength(1);
    expect(answers).toContain("src/ (3 entries)\ndeep/\nflags.ts\nindex.ts");
  });

  it.each([
    ["read_file", { path: "src/missing.ts" }],
    ["read_file", { path: "logo.png" }],
    ["grep", { pattern: "(?=look-ahead)" }],
    ["glob", { pattern: "../**" }],
  ])("of %s that was a mistake in its input gets the note", async (name, input) => {
    const { tools } = toolsFor();
    expect(await call(tools, name, input)).toMatch(/^Error: /);
    expect(await call(tools, name, input)).toBe(repeatNote(name));
  });

  it("runs again after the tool failed on our side", async () => {
    // A ledger that fails its first record, as a fault of ours would.
    const inner = createReadLedger();
    let failures = 1;
    const ledger: ReadLedger = {
      record(path, startLine, endLine) {
        if (failures-- > 0) throw new Error("the ledger is unavailable");
        inner.record(path, startLine, endLine);
      },
      citations: () => inner.citations(),
    };
    const tools = createRepoTools(root, { ledger });

    const input = { path: "src/index.ts", endLine: 2 };
    expect(await call(tools, "read_file", input)).toBe("Error: the tool failed unexpectedly");
    expect(await call(tools, "read_file", input)).toBe(
      "src/index.ts (lines 1-2 of 50)\n1\tconst value1 = 1;\n2\tconst value2 = 2;",
    );
    expect(await call(tools, "read_file", input)).toBe(repeatNote("read_file"));
  });

  it.each([
    ["grep", { pattern: "bulk line" }],
    ["glob", { pattern: "**/*.txt" }],
  ])("of %s runs again after the search timed out", async (name, input) => {
    const timeoutMs = 1_000;
    const { tools } = toolsFor({ timeoutMs });
    // As in grep's timeout test: with a fake clock the timeout fires before rg's exit is seen.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const reply = call(tools, name, input);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(timeoutMs);
      expect(await reply).toMatch(/timed out/);
    } finally {
      vi.useRealTimers();
    }

    const again = await call(tools, name, input);
    expect(again).not.toBe(repeatNote(name));
    expect(again).not.toMatch(/timed out/);
    expect(await call(tools, name, input)).toBe(repeatNote(name));
  });
});

describe("normalizeRepoPath", () => {
  it("names a path as read_file records it, without reading anything", async () => {
    for (const named of [
      "src/index.ts",
      "./src/index.ts",
      "src//index.ts",
      "src/../src/index.ts",
    ]) {
      const { tools, ledger } = toolsFor();
      await call(tools, "read_file", { path: named, endLine: 1 });
      expect(ledger.citations().map((cited) => cited.path)).toEqual([normalizeRepoPath(named)]);
    }
    expect(normalizeRepoPath("src/not-a-file.ts")).toBe("src/not-a-file.ts");
  });

  it("is null for a path read_file refuses", () => {
    for (const named of ["../outside.txt", ".git/config", ".GIT/HEAD"]) {
      expect(normalizeRepoPath(named), named).toBeNull();
    }
  });
});

describe("read_file", () => {
  it("returns numbered lines and records exactly the range it returned", async () => {
    const { tools, ledger } = toolsFor();
    const out = await call(tools, "read_file", { path: "src/index.ts", startLine: 3, endLine: 5 });
    expect(out.split("\n")).toEqual([
      "src/index.ts (lines 3-5 of 50)",
      "3\tconst value3 = 3;",
      "4\tconst value4 = 4;",
      "5\tconst value5 = 5;",
    ]);
    expect(ledger.citations()).toEqual([{ path: "src/index.ts", startLine: 3, endLine: 5 }]);
  });

  it("stops at maxReadLines, says how to continue, and merges the pages into one citation", async () => {
    const { tools, ledger } = toolsFor({ maxReadLines: 10 });
    const first = await call(tools, "read_file", { path: "src/index.ts" });
    expect(first).toContain("(lines 1-10 of 50)");
    expect(first).toContain("startLine 11");
    await call(tools, "read_file", { path: "./src/index.ts", startLine: 11 });
    expect(ledger.citations()).toEqual([{ path: "src/index.ts", startLine: 1, endLine: 20 }]);
  });

  it("stops at maxReadBytes and records only the lines it returned", async () => {
    const { tools, ledger } = toolsFor({ maxReadBytes: 60 });
    const out = await call(tools, "read_file", { path: "src/index.ts" });
    expect(out).toContain("(lines 1-3 of 50)");
    expect(ledger.citations()).toEqual([{ path: "src/index.ts", startLine: 1, endLine: 3 }]);
  });

  it("spends one read budget across its calls, says when it is spent, and cites what it returned", async () => {
    // Lines 1 to 9 of src/index.ts are 20 bytes each as returned: "1\tconst value1 = 1;\n".
    const ledger = createReadLedger();
    const tools = createRepoTools(root, { ledger, readBudgetBytes: 100 });

    const first = await call(tools, "read_file", { path: "src/index.ts", endLine: 3 });
    expect(first.split("\n")[0]).toBe("src/index.ts (lines 1-3 of 50)");
    expect(first).not.toContain("[cut");

    const second = await call(tools, "read_file", { path: "src/index.ts", startLine: 4 });
    expect(second.split("\n")).toEqual([
      "src/index.ts (lines 4-5 of 50)",
      "4\tconst value4 = 4;",
      "5\tconst value5 = 5;",
      "[cut: this answer has read its 100 bytes of files; answer from what you have read]",
    ]);

    const third = await call(tools, "read_file", { path: "src/index.ts", startLine: 6 });
    expect(third).toBe(
      "This answer has read its 100 bytes of files, so read_file returns nothing more. " +
        "Answer from what you have read, and say what you could not read.",
    );
    expect(ledger.citations()).toEqual([{ path: "src/index.ts", startLine: 1, endLine: 5 }]);
  });

  it("gives each tool set a budget of its own", async () => {
    const spent = createRepoTools(root, { ledger: createReadLedger(), readBudgetBytes: 20 });
    await call(spent, "read_file", { path: "src/index.ts", endLine: 1 });
    expect(await call(spent, "read_file", { path: "src/index.ts", startLine: 2 })).toMatch(
      /^This answer has read its 20 bytes/,
    );

    const fresh = createRepoTools(root, { ledger: createReadLedger(), readBudgetBytes: 20 });
    expect(await call(fresh, "read_file", { path: "src/index.ts", startLine: 2 })).toMatch(
      /^src\/index\.ts \(lines 2-2 of 50\)/,
    );
  });

  it("ends the read that reaches the budget with the budget's note, not a prompt to continue", async () => {
    // Lines are 20 bytes each, so 110 holds five whole lines and leaves 10 bytes no line fits.
    const ledger = createReadLedger();
    const tools = createRepoTools(root, { ledger, readBudgetBytes: 110 });

    const first = await call(tools, "read_file", { path: "src/index.ts" });
    expect(first.split("\n")).toEqual([
      "src/index.ts (lines 1-5 of 50)",
      ...[1, 2, 3, 4, 5].map((n) => `${n}\tconst value${n} = ${n};`),
      "[cut: this answer has read its 110 bytes of files; answer from what you have read]",
    ]);

    const second = await call(tools, "read_file", { path: "src/index.ts", startLine: 6 });
    expect(second).toMatch(/^This answer has read its 110 bytes of files/);
    expect(ledger.citations()).toEqual([{ path: "src/index.ts", startLine: 1, endLine: 5 }]);
  });

  it("answers a spent budget without reading the file", async () => {
    const tools = createRepoTools(root, { ledger: createReadLedger(), readBudgetBytes: 20 });
    await call(tools, "read_file", { path: "src/index.ts", endLine: 1 });
    // The path does not exist: a read would fail, so only the early answer can produce this.
    expect(await call(tools, "read_file", { path: "src/missing.ts" })).toMatch(
      /^This answer has read its 20 bytes/,
    );
  });

  it("never returns more than the budget across reads that run side by side", async () => {
    const tools = createRepoTools(root, { ledger: createReadLedger(), readBudgetBytes: 100 });

    const outputs = await Promise.all([
      call(tools, "read_file", { path: "src/index.ts", endLine: 4 }),
      call(tools, "read_file", { path: "src/index.ts", startLine: 5, endLine: 8 }),
    ]);

    const returned = outputs.flatMap((output) =>
      output.split("\n").filter((line) => /^\d+\t/.test(line)),
    );
    const bytes = returned.reduce((total, line) => total + Buffer.byteLength(line) + 1, 0);
    expect(bytes).toBeLessThanOrEqual(100);
    expect(outputs.join("\n")).toContain("answer has read its 100 bytes");
  });

  it("counts a budget in bytes, not characters", async () => {
    // Each line is three characters of three bytes: 12 bytes as returned, 6 characters.
    const wide = mkdtempSync(join(tmpdir(), "clavis-tools-wide-"));
    try {
      writeFileSync(join(wide, "wide.ts"), ("あ".repeat(3) + "\n").repeat(5));
      const tools = createRepoTools(wide, { ledger: createReadLedger(), readBudgetBytes: 30 });

      const text = await call(tools, "read_file", { path: "wide.ts" });

      expect(text.split("\n")[0]).toBe("wide.ts (lines 1-2 of 5)");
      expect(text).toContain("[cut: this answer has read its 30 bytes");
    } finally {
      rmSync(wide, { recursive: true, force: true });
    }
  });

  it.each([["../outside.txt"], ["src/../../outside.txt"], ["<absolute>"]])(
    "refuses %s, which escapes the checkout, and cites nothing",
    async (candidate) => {
      const { tools, ledger } = toolsFor();
      const path = candidate === "<absolute>" ? join(base, "outside.txt") : candidate;
      const out = await call(tools, "read_file", { path });
      expect(out).toMatch(/^Error: .*outside the repository/);
      expect(out).not.toContain("another tenant");
      expect(ledger.citations()).toEqual([]);
    },
  );

  it.each([
    ["logo.png", /binary/],
    ["dist/bundle.min.js", /too large to read \(1048577 bytes; the limit is 1048576\)/],
    ["src", /is a directory/],
    [".git/config", /\.git is not part/],
    ["missing.ts", /no such file/],
  ])("refuses %s with an explanation instead of throwing", async (path, reason) => {
    const { tools, ledger } = toolsFor();
    const out = await call(tools, "read_file", { path });
    expect(out).toMatch(/^Error: /);
    expect(out).toMatch(reason);
    expect(ledger.citations()).toEqual([]);
  });

  it("refuses a startLine past the end of the file", async () => {
    const { tools } = toolsFor();
    const out = await call(tools, "read_file", { path: "src/index.ts", startLine: 51 });
    expect(out).toMatch(/^Error: .*has 50 lines/);
  });
});

describe("glob", () => {
  it.each(["../**", "/etc/*", "C:/Windows/*", "!src/**", "src/../../**"])(
    "rejects %s",
    async (pattern) => {
      const { tools } = toolsFor();
      expect(await call(tools, "glob", { pattern })).toMatch(/^Error: /);
    },
  );

  it("lists every in-root file as a POSIX path, dotfiles and ignored files included, never .git", async () => {
    const { tools } = toolsFor();
    // Not dist/bundle.min.js: it is over 1 MiB, which rg leaves out (pinned below).
    expect((await call(tools, "glob", { pattern: "**" })).split("\n")).toEqual([
      ".github/workflows/ci.yml",
      ".gitignore",
      ".rgignore",
      "bulk/data.txt",
      "huge.txt",
      "ignored.txt",
      "logo.png",
      "many.txt",
      "src/deep/util.ts",
      "src/flags.ts",
      "src/index.ts",
    ]);
  });

  it("matches a slash-free glob at any depth", async () => {
    const { tools } = toolsFor();
    expect((await call(tools, "glob", { pattern: "*.ts" })).split("\n")).toEqual([
      "src/deep/util.ts",
      "src/flags.ts",
      "src/index.ts",
    ]);
  });

  it("caps the number of paths", async () => {
    const { tools } = toolsFor({ maxGlobResults: 2 });
    const lines = (await call(tools, "glob", { pattern: "*.ts" })).split("\n");
    expect(lines.slice(0, 2)).toEqual(["src/deep/util.ts", "src/flags.ts"]);
    expect(lines[2]).toMatch(/truncated after 2 paths/);
  });

  it("leaves out files over 1 MiB, and says so when nothing else matches", async () => {
    const { tools } = toolsFor();
    expect(await call(tools, "glob", { pattern: "dist/**" })).toBe(
      "No files match. Files over 1 MiB are not listed.",
    );
  });
});

describe("grep", () => {
  it("finds a literal and reports path:line:text, even under an .rgignore'd directory", async () => {
    const { tools, ledger } = toolsFor();
    expect(await call(tools, "grep", { pattern: "needleUnique" })).toBe(
      "src/deep/util.ts:1:export function needleUnique() {}",
    );
    expect(ledger.citations()).toEqual([]); // a hit is not a read
  });

  it("treats a flag-shaped pattern as a pattern", async () => {
    const { tools } = toolsFor();
    expect(await call(tools, "grep", { pattern: "--pre=calc" })).toBe(
      "src/flags.ts:1:// a literal --pre=calc in a comment",
    );
  });

  it("sees a file the checkout's .gitignore lists", async () => {
    const { tools } = toolsFor();
    expect(await call(tools, "grep", { pattern: "ignored-needle" })).toBe(
      "ignored.txt:1:ignored-needle",
    );
  });

  it("never searches .git", async () => {
    const { tools } = toolsFor();
    expect(await call(tools, "grep", { pattern: "git-needle" })).toBe("No matches.");
  });

  it("ignores a RIPGREP_CONFIG_PATH in the environment", async () => {
    // A config file can inject any flag, --pre=COMMAND included; this one would invert the match.
    const config = join(base, "ripgreprc");
    writeFileSync(config, "--invert-match\n");
    process.env.RIPGREP_CONFIG_PATH = config;
    try {
      const { tools } = toolsFor();
      expect(await call(tools, "grep", { pattern: "needleUnique" })).toBe(
        "src/deep/util.ts:1:export function needleUnique() {}",
      );
    } finally {
      delete process.env.RIPGREP_CONFIG_PATH;
    }
  });

  it("filters by glob", async () => {
    const { tools } = toolsFor();
    expect(await call(tools, "grep", { pattern: "value7 ", glob: "*.txt" })).toBe("No matches.");
    expect(await call(tools, "grep", { pattern: "value7 ", glob: "src/**" })).toBe(
      "src/index.ts:7:const value7 = 7;",
    );
  });

  it("returns quickly on a catastrophic-backtracking pattern", async () => {
    const { tools } = toolsFor();
    const started = performance.now();
    expect(await call(tools, "grep", { pattern: "(a+)+$" })).toBe("No matches.");
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("honours the match cap and says the results were truncated", async () => {
    const { tools } = toolsFor({ maxGrepMatches: 5 });
    const lines = (await call(tools, "grep", { pattern: "repeated-match" })).split("\n");
    expect(lines.slice(0, 5)).toEqual(
      [0, 1, 2, 3, 4].map((i) => `many.txt:${i + 1}:repeated-match ${i}`),
    );
    expect(lines).toHaveLength(6);
    expect(lines[5]).toMatch(/truncated after 5 matches/);
  });

  it("marks results cut short by the output byte cap", async () => {
    const { tools } = toolsFor({ maxOutputBytes: 200 });
    const lines = (await call(tools, "grep", { pattern: "bulk line" })).split("\n");
    const note = lines.pop();
    expect(note).toMatch(/^\[truncated after \d+ matches; narrow the pattern or add a glob\]$/);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).toMatch(/^bulk\/data\.txt:\d+:bulk line \d+$/);
  });

  it("says when the search timed out instead of reporting no matches", async () => {
    // A real timer races rg, which can finish this search within a millisecond: grep stops each
    // file at maxGrepMatches + 1 matches. With a fake clock the timeout fires as soon as the tool
    // has started rg, before rg's exit can be seen (that needs the event loop to turn), and the
    // tool really kills rg and reports it.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const timeoutMs = 1_000;
      const { tools } = toolsFor({ timeoutMs });
      const reply = call(tools, "grep", { pattern: "bulk line" });
      // The tool starts rg and arms its timeout before its first await.
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(timeoutMs);
      // Whether rg printed a few lines before the kill or none, the model is told it timed out.
      expect(await reply).toMatch(/timed out/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("explains an invalid or oversized pattern instead of throwing", async () => {
    const { tools } = toolsFor();
    expect(await call(tools, "grep", { pattern: "(?=look-ahead)" })).toMatch(
      /^Error: .*Rust regular expression/,
    );
    expect(await call(tools, "grep", { pattern: "x".repeat(301) })).toMatch(/^Error: .*1-300/);
    expect(await call(tools, "grep", { pattern: "x", glob: "../**" })).toMatch(/^Error: /);
  });
});

describe("list_dir", () => {
  it("lists the root with directories marked and .git hidden", async () => {
    const { tools } = toolsFor();
    const lines = (await call(tools, "list_dir", { path: "." })).split("\n");
    expect(lines).toContain(".github/");
    expect(lines).toContain("src/");
    expect(lines).toContain("ignored.txt");
    expect(lines).not.toContain(".git/");
  });

  it("caps the entries at maxGlobResults and says how many it left out", async () => {
    const { tools } = toolsFor({ maxGlobResults: 2 });
    expect((await call(tools, "list_dir", { path: "src" })).split("\n")).toEqual([
      "src/ (3 entries)",
      "deep/",
      "flags.ts",
      "[1 more entry not shown; use glob to narrow]",
    ]);
  });

  it("lists a subdirectory and refuses to leave the checkout", async () => {
    const { tools } = toolsFor();
    expect((await call(tools, "list_dir", { path: "src" })).split("\n")).toEqual([
      "src/ (3 entries)",
      "deep/",
      "flags.ts",
      "index.ts",
    ]);
    expect(await call(tools, "list_dir", { path: ".." })).toMatch(/^Error: .*outside/);
    expect(await call(tools, "list_dir", { path: ".git" })).toMatch(/^Error: /);
  });
});

describe("a link to a directory outside the checkout", () => {
  // Checkouts set core.symlinks=false, so a clone never holds a link. These pin the second wall
  // for the day that flag is lost: lstat refuses a link only as the LAST path component, so
  // without the real-path check read_file would follow linked/ out of the checkout.
  // A junction needs no privilege on Windows; elsewhere Node makes an ordinary symlink.
  let linkBase: string;
  let linkRoot: string;

  beforeAll(() => {
    linkBase = mkdtempSync(join(tmpdir(), "clavis-tools-link-"));
    linkRoot = join(linkBase, "checkout");
    mkdirSync(join(linkBase, "other-tenant"), { recursive: true });
    mkdirSync(linkRoot, { recursive: true });
    writeFileSync(join(linkBase, "other-tenant", "secret.txt"), "another tenant's code\n");
    symlinkSync(join(linkBase, "other-tenant"), join(linkRoot, "linked"), "junction");
  });

  afterAll(() => {
    // Remove the link itself first, so the recursive delete never walks through it.
    unlinkSync(join(linkRoot, "linked"));
    rmSync(linkBase, { recursive: true, force: true });
  });

  it("read_file refuses a file reached through it and cites nothing", async () => {
    const ledger = createReadLedger();
    const tools = createRepoTools(linkRoot, { ledger });
    const out = await call(tools, "read_file", { path: "linked/secret.txt" });
    expect(out).toMatch(/^Error: .*outside the repository/);
    expect(out).not.toContain("another tenant");
    expect(ledger.citations()).toEqual([]);
  });

  it("list_dir refuses to list through it", async () => {
    const tools = createRepoTools(linkRoot, { ledger: createReadLedger() });
    const out = await call(tools, "list_dir", { path: "linked" });
    expect(out).toMatch(/^Error: .*outside the repository/);
    expect(out).not.toContain("secret.txt");
  });
});

describe("tool plumbing", () => {
  it("calls onToolCall before every tool runs, failures included", async () => {
    let calls = 0;
    const tools = createRepoTools(root, { ledger: createReadLedger(), onToolCall: () => calls++ });
    await call(tools, "read_file", { path: "src/index.ts", endLine: 1 });
    await call(tools, "read_file", { path: "../outside.txt" });
    await call(tools, "grep", { pattern: "needleUnique" });
    await call(tools, "glob", { pattern: "*.ts" });
    await call(tools, "list_dir", { path: "." });
    expect(calls).toBe(5);
  });

  it("ends read_file's description with what becomes of what it reads", () => {
    const opening =
      "Read a text file of the repository. Returns numbered lines, at most 400 per call; " +
      "pass startLine to continue. ";
    const page = createRepoTools(root, { ledger: createReadLedger() });
    expect(page.read_file?.description).toBe(
      `${opening}Everything you read is cited on the page, so read the code you describe.`,
    );
    const answer = createRepoTools(root, {
      ledger: createReadLedger(),
      citedAs: "Everything you read is listed in the answer's Sources.",
    });
    expect(answer.read_file?.description).toBe(
      `${opening}Everything you read is listed in the answer's Sources.`,
    );
  });

  it("states a read budget in read_file's description, and only when there is one", () => {
    const budgeted = createRepoTools(root, {
      ledger: createReadLedger(),
      citedAs: "Everything you read is listed in the answer's Sources.",
      readBudgetBytes: 72_000,
    });
    expect(budgeted.read_file?.description).toBe(
      "Read a text file of the repository. Returns numbered lines, at most 400 per call; " +
        "pass startLine to continue. Across this answer it returns at most 72,000 bytes in " +
        "all, so read only what the question needs. Everything you read is listed in the " +
        "answer's Sources.",
    );
    const page = createRepoTools(root, { ledger: createReadLedger() });
    expect(page.read_file?.description).not.toContain("bytes");
  });

  it("propagates cancellation instead of returning it as text", async () => {
    const controller = new AbortController();
    controller.abort();
    const tools = createRepoTools(root, { ledger: createReadLedger(), signal: controller.signal });
    await expect(call(tools, "grep", { pattern: "needleUnique" })).rejects.toThrow();
    await expect(call(tools, "read_file", { path: "src/index.ts" })).rejects.toThrow();
  });
});

describe("runRipgrep", () => {
  it("kills rg at the byte cap and keeps what it read", async () => {
    const result = await runRipgrep(root, ["--line-number", "--", "bulk line"], {
      maxBytes: 1024,
      timeoutMs: 10_000,
    });
    expect(result.truncated).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(1024);
    expect(result.stdout.startsWith("./bulk/data.txt:1:bulk line 0\n")).toBe(true);
  });

  it("kills rg when the timeout passes", async () => {
    const result = await runRipgrep(root, ["--line-number", "--", "bulk line"], {
      maxBytes: 64 * 1024 * 1024,
      timeoutMs: 1,
    });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
  });

  it.each([["--pre=calc"], ["-P"], ["--pcre2"], ["--follow"], ["-z"], ["--no-ignore-dot"]])(
    "refuses the flag %s before rg starts",
    async (flag) => {
      await expect(
        runRipgrep(root, [flag, "--", "x"], { maxBytes: 1024, timeoutMs: 1_000 }),
      ).rejects.toThrow(/not allowed/);
    },
  );

  it.each([[["--files", "--", ".."]], [["--line-number", "--", "x", ".."]], [["--line-number"]]])(
    "refuses anything but exactly the pattern as operands, since rg searches extra ones: %j",
    async (args) => {
      await expect(runRipgrep(root, args, { maxBytes: 1024, timeoutMs: 1_000 })).rejects.toThrow(
        /exactly one operand/,
      );
    },
  );

  it("reads a flag's value as its value, even when the value is --", async () => {
    // rg itself takes the "--" after --glob as the glob, so splitting at the first "--" is wrong.
    const result = await runRipgrep(root, ["--files", "--glob", "--"], {
      maxBytes: 1024,
      timeoutMs: 10_000,
    });
    expect(result).toEqual({ stdout: "", exitCode: 1, truncated: false, timedOut: false });
  });

  it("rejects when its signal is aborted while rg is running", async () => {
    const controller = new AbortController();
    const running = runRipgrep(root, ["--line-number", "--", "bulk line"], {
      maxBytes: 64 * 1024 * 1024,
      timeoutMs: 10_000,
      signal: controller.signal,
    });
    // runRipgrep spawns rg before it returns, so this abort lands while rg is running.
    controller.abort();
    await expect(running).rejects.toThrow(/aborted/);
  });

  it("rejects when its signal is aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      runRipgrep(root, ["--files"], {
        maxBytes: 1024,
        timeoutMs: 1_000,
        signal: controller.signal,
      }),
    ).rejects.toThrow();
  });
});
