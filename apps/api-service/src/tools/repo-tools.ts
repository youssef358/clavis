import type { Stats } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { resolveInsideRoot } from "../clone/safe-path.js";
import type { Citation } from "../wiki/types.js";
import { createRepeatMemo, repeatNote } from "./repeat-memo.js";
import { runRipgrep, type RipgrepResult } from "./ripgrep.js";

export interface ReadLedger {
  record(path: string, startLine: number, endLine: number): void;
  citations(): Citation[];
}

/**
 * What the page agent read, which becomes the page's Citations: a Citation is code the agent
 * actually read while writing the page, so only read_file records. A grep hit is a pointer the
 * agent may follow, not code it read.
 *
 * Ranges merge per file when they overlap or touch, so paging through a file or re-reading a
 * function cites it once. `citations()` is sorted by path, then by start line.
 */
export function createReadLedger(): ReadLedger {
  const ranges = new Map<string, Array<[number, number]>>();
  return {
    record(path, startLine, endLine) {
      if (!isLineNumber(startLine) || !isLineNumber(endLine) || endLine < startLine) {
        throw new RangeError(`invalid line range ${startLine}-${endLine} for ${path}`);
      }
      const list = ranges.get(path) ?? [];
      list.push([startLine, endLine]);
      ranges.set(path, list);
    },
    citations() {
      const merged: Citation[] = [];
      for (const path of [...ranges.keys()].sort()) {
        const sorted = [...(ranges.get(path) ?? [])].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        let current: Citation | null = null;
        for (const [startLine, endLine] of sorted) {
          if (current && startLine <= current.endLine + 1) {
            current.endLine = Math.max(current.endLine, endLine);
          } else {
            current = { path, startLine, endLine };
            merged.push(current);
          }
        }
      }
      return merged;
    },
  };
}

export interface RepoToolLimits {
  /** Lines one read_file call returns at most. */
  maxReadLines: number;
  /** Bytes one read_file call returns at most (line-number prefixes included). */
  maxReadBytes: number;
  /** Matching lines one grep call returns at most. */
  maxGrepMatches: number;
  /** Paths one glob call (or entries one list_dir call) returns at most. */
  maxGlobResults: number;
  /** Bytes of ripgrep output read before rg is killed. */
  maxOutputBytes: number;
  /** Wall-clock budget of one ripgrep run. */
  timeoutMs: number;
}

export const DEFAULT_TOOL_LIMITS: RepoToolLimits = Object.freeze({
  maxReadLines: 400,
  maxReadBytes: 24_000,
  maxGrepMatches: 100,
  maxGlobResults: 500,
  maxOutputBytes: 32_000,
  timeoutMs: 5_000,
});

/** Same ceiling as rg's --max-filesize=1M: anything larger is generated, not written. */
const MAX_FILE_BYTES = 1024 * 1024;
/** git's own heuristic: a NUL byte in the first 8 KB means binary. */
const BINARY_SNIFF_BYTES = 8 * 1024;
const MAX_PATTERN_CHARS = 300;
/**
 * The end of read_file's description for the page agent. It is part of what a Generation sends
 * the model: changing it means bumping GENERATOR_CODE_VERSION (src/generation/version.ts).
 */
const CITED_ON_THE_PAGE =
  "Everything you read is cited on the page, so read the code you describe.";

/** What read_file may still return across one tool set's calls: one answer's read budget. */
interface ReadBudget {
  total: number;
  left: number;
}

/**
 * A mistake in the model's input — a bad path, a binary file, a malformed glob. Its message is
 * written for the model, which reads it as the tool result and can correct itself.
 */
class ToolInputError extends Error {}

/** What a ripgrep tool answers, and whether its search ran out of time before it finished. */
interface SearchAnswer {
  text: string;
  timedOut: boolean;
}

interface ToolContext {
  root: string;
  ledger: ReadLedger;
  limits: RepoToolLimits;
  /** Null: no budget beyond each call's own caps, as for the page agent. */
  readBudget: ReadBudget | null;
}

/**
 * The read-only tools of the page agent and of the answer agent over one checkout (no execution,
 * only reads): read_file, grep, glob and list_dir. `citedAs` replaces the end of read_file's
 * description, which tells the model what becomes of what it reads.
 *
 * `readBudgetBytes` caps what read_file returns across every call of this tool set (line
 * numbers included), on top of each call's own caps: the answer agent creates one tool set per
 * answer, so it is that answer's budget. read_file's description states it, a read that reaches
 * it is cut there and says so, and once it is spent read_file says so instead of reading.
 * Without it, read_file's description and behaviour are the page agent's, byte for byte.
 *
 * Containment: every path the model names goes through resolveInsideRoot, and read_file and
 * list_dir also check the real path, so a linked directory cannot lead outside either; grep and
 * glob run ripgrep with `.` as the only root and without following links, and glob's results
 * pass resolveInsideRoot too. `.git` is hidden everywhere — it is checkout plumbing, not
 * repository content.
 *
 * Every tool calls `onToolCall` first (the activity's heartbeat) and never throws for a model
 * mistake: it returns `Error: …` text, which keeps the transcript readable and lets the model
 * retry. Cancellation is thrown rather than returned as text. AI SDK 7 still records that throw
 * as a tool-error part (it never rethrows from `execute`); what stops the loop is generateText
 * checking its own abortSignal before the next step, so the caller must pass generateText the
 * same signal it passes here.
 *
 * A call this tool set has already made, same tool and same arguments, gets a one-line note
 * instead of running again (createRepeatMemo): it reads nothing, spends no read budget and
 * records nothing in the ledger. A call that failed on our side, or whose search timed out, runs
 * again when it is made again; one that failed on the model's own mistake gets the note. Each
 * call of createRepoTools has a memo of its own.
 */
export function createRepoTools(
  root: string,
  opts: {
    ledger: ReadLedger;
    limits?: Partial<RepoToolLimits>;
    onToolCall?: () => void;
    signal?: AbortSignal;
    citedAs?: string;
    readBudgetBytes?: number;
  },
): ToolSet {
  const ctx: ToolContext = {
    root: resolve(root),
    ledger: opts.ledger,
    limits: { ...DEFAULT_TOOL_LIMITS, ...opts.limits },
    readBudget:
      opts.readBudgetBytes === undefined
        ? null
        : { total: opts.readBudgetBytes, left: opts.readBudgetBytes },
  };

  const memo = createRepeatMemo();

  const run = async (
    toolName: string,
    input: unknown,
    callSignal: AbortSignal | undefined,
    body: (signal: AbortSignal | undefined) => Promise<string | SearchAnswer>,
  ): Promise<string> => {
    opts.onToolCall?.();
    const signal = eitherSignal(opts.signal, callSignal);
    try {
      signal?.throwIfAborted();
      if (memo.seen(toolName, input)) return repeatNote(toolName);
      memo.remember(toolName, input);
      const answer = await body(signal);
      if (typeof answer === "string") return answer;
      if (answer.timedOut) memo.forget(toolName, input);
      return answer.text;
    } catch (error) {
      if (!(error instanceof ToolInputError)) memo.forget(toolName, input);
      if (signal?.aborted) throw error;
      return `Error: ${describeFailure(error)}`;
    }
  };

  return {
    read_file: tool({
      description:
        `Read a text file of the repository. Returns numbered lines, at most ` +
        `${ctx.limits.maxReadLines} per call; pass startLine to continue. ` +
        (ctx.readBudget === null ? "" : budgetSentence(ctx.readBudget)) +
        (opts.citedAs ?? CITED_ON_THE_PAGE),
      inputSchema: z.object({
        path: z.string().describe("File path relative to the repository root, e.g. src/index.ts"),
        startLine: z.number().optional().describe("First line to return, 1-based. Default 1."),
        endLine: z.number().optional().describe("Last line to return, inclusive."),
      }),
      execute: (input, { abortSignal }) =>
        run("read_file", input, abortSignal, (signal) => readFileTool(ctx, input, signal)),
    }),

    grep: tool({
      description:
        "Search file contents with a regular expression (Rust syntax: no look-around or " +
        "backreferences; prefix (?i) for case-insensitive). Returns path:line:text, sorted by " +
        "path. Files over 1 MiB (generated or data files) are not searched.",
      inputSchema: z.object({
        pattern: z.string().describe("The regular expression. Escape . ( ) [ ] { } * + ? | ^ $ \\"),
        glob: z
          .string()
          .optional()
          .describe("Only search files matching this glob, e.g. *.ts or src/**/*.py"),
      }),
      execute: (input, { abortSignal }) =>
        run("grep", input, abortSignal, (signal) => grepTool(ctx, input, signal)),
    }),

    glob: tool({
      description:
        "List repository files matching a glob, sorted by path. Gitignore-style: a pattern " +
        "without / matches at any depth (*.ts), ** spans directories (src/**/test_*.py). " +
        "Files over 1 MiB (generated or data files) are not listed.",
      inputSchema: z.object({
        pattern: z.string().describe("The glob, relative to the repository root"),
      }),
      execute: (input, { abortSignal }) =>
        run("glob", input, abortSignal, (signal) => globTool(ctx, input, signal)),
    }),

    list_dir: tool({
      description: "List a directory of the repository; subdirectories end with /.",
      inputSchema: z.object({
        path: z.string().describe('Directory relative to the repository root; "." for the root'),
      }),
      execute: (input, { abortSignal }) =>
        run("list_dir", input, abortSignal, () => listDirTool(ctx, input)),
    }),
  };
}

async function readFileTool(
  ctx: ToolContext,
  input: { path: string; startLine?: number; endLine?: number },
  signal: AbortSignal | undefined,
): Promise<string> {
  // A spent budget answers before anything is read from disk.
  const budget = ctx.readBudget;
  if (budget !== null && budget.left <= 0) return budgetSpent(budget);
  const target = resolveRepoPath(ctx.root, input.path);
  const stats = await lstatInside(target.absolute, target.relative);
  await assertRealPathInside(ctx.root, target);
  if (stats.isDirectory()) {
    throw new ToolInputError(`${target.relative} is a directory; use list_dir to see inside it`);
  }
  // lstat: a link as the final component is refused rather than followed, even one that stays
  // inside the checkout.
  if (!stats.isFile()) throw new ToolInputError(`${target.relative} is not a regular file`);
  if (stats.size > MAX_FILE_BYTES) {
    throw new ToolInputError(
      `${target.relative} is too large to read (${stats.size} bytes; the limit is ${MAX_FILE_BYTES})`,
    );
  }

  const content = await readFile(target.absolute, { signal });
  if (content.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
    throw new ToolInputError(`${target.relative} is a binary file`);
  }
  const lines = splitLines(content.toString("utf8"));
  if (lines.length === 0) return `${target.relative} is empty.`;

  const first = input.startLine ?? 1;
  if (!isLineNumber(first)) throw new ToolInputError("startLine must be a whole number from 1");
  if (first > lines.length) {
    throw new ToolInputError(
      `${target.relative} has ${lines.length} lines; startLine ${first} is past the end`,
    );
  }
  const wanted = Math.min(input.endLine ?? lines.length, lines.length);
  if (!isLineNumber(wanted) || wanted < first) {
    throw new ToolInputError("endLine must be a whole number no smaller than startLine");
  }
  const last = Math.min(wanted, first + ctx.limits.maxReadLines - 1);

  // Checked again and spent after the last await, so reads that run side by side in one step
  // never spend the same bytes twice.
  if (budget !== null && budget.left <= 0) return budgetSpent(budget);
  const cap = Math.min(ctx.limits.maxReadBytes, budget?.left ?? Infinity);
  const numbered: string[] = [];
  let bytes = 0;
  let returned = first - 1;
  let stoppedOnBytes = false;
  for (let n = first; n <= last; n++) {
    const line = `${n}\t${lines[n - 1] ?? ""}`;
    const size = Buffer.byteLength(line) + 1;
    if (bytes + size > cap) {
      stoppedOnBytes = true;
      // A single line longer than what this call may return (minified code) is cut rather than
      // skipped, so a read always makes progress.
      if (numbered.length === 0) {
        numbered.push(`${cutToBytes(line, cap)} [line cut]`);
        bytes = cap;
        returned = n;
      }
      break;
    }
    numbered.push(line);
    bytes += size;
    returned = n;
  }
  if (budget !== null) {
    // A read that stopped because the budget could not hold the next line spends what is left
    // too: the model is told the budget is spent, not to continue into a stub of the next line.
    const budgetBound = stoppedOnBytes && budget.left <= ctx.limits.maxReadBytes;
    budget.left = budgetBound ? 0 : budget.left - bytes;
  }

  ctx.ledger.record(target.relative, first, returned);
  const header = `${target.relative} (lines ${first}-${returned} of ${lines.length})`;
  let footer: string[] = [];
  if (returned < wanted) {
    footer =
      budget !== null && budget.left <= 0
        ? [`[cut: ${budgetSpentNote(budget)}]`]
        : [
            `[cut at the per-call limit: call read_file with startLine ${returned + 1} to continue]`,
          ];
  }
  return [header, ...numbered, ...footer].join("\n");
}

function bytesText(bytes: number): string {
  return `${bytes.toLocaleString("en-US")} bytes`;
}

/** read_file's description of a read budget. */
function budgetSentence(budget: ReadBudget): string {
  return (
    `Across this answer it returns at most ${bytesText(budget.total)} in all, so read only ` +
    "what the question needs. "
  );
}

function budgetSpentNote(budget: ReadBudget): string {
  return `this answer has read its ${bytesText(budget.total)} of files; answer from what you have read`;
}

/** What read_file answers, instead of reading, once the budget is spent. */
function budgetSpent(budget: ReadBudget): string {
  return (
    `This answer has read its ${bytesText(budget.total)} of files, so read_file returns ` +
    "nothing more. Answer from what you have read, and say what you could not read."
  );
}

async function grepTool(
  ctx: ToolContext,
  input: { pattern: string; glob?: string },
  signal: AbortSignal | undefined,
): Promise<SearchAnswer> {
  checkPatternLength(input.pattern, "pattern");
  const glob = input.glob ? checkGlob(input.glob) : null;
  const result = await runRipgrep(
    ctx.root,
    [
      "--line-number",
      "--no-heading",
      "--with-filename",
      // One more than the cap, so a single file holding more matches still reads as truncated.
      "--max-count",
      String(ctx.limits.maxGrepMatches + 1),
      ...(glob ? ["--glob", glob] : []),
      "--",
      input.pattern,
    ],
    { maxBytes: ctx.limits.maxOutputBytes, timeoutMs: ctx.limits.timeoutMs, signal },
  );

  const { timedOut } = result;
  const matches = outputLines(result);
  if (matches.length === 0) {
    if (timedOut) {
      return { text: "No matches before the search timed out; narrow it with a glob.", timedOut };
    }
    if (result.exitCode === 2) {
      // rg's message is not available (RipgrepResult has no stderr), and exit 2 with no output
      // also covers a valid pattern that compiles past the size limits.
      throw new ToolInputError(
        "the search failed: the pattern is not a valid Rust regular expression " +
          "(no look-around, no backreferences) or compiles too large; simplify it",
      );
    }
    return { text: "No matches.", timedOut };
  }
  const shown = matches.slice(0, ctx.limits.maxGrepMatches);
  const text = [
    ...shown,
    ...notes(result, matches.length > shown.length, `${shown.length} matches`),
  ].join("\n");
  return { text, timedOut };
}

async function globTool(
  ctx: ToolContext,
  input: { pattern: string },
  signal: AbortSignal | undefined,
): Promise<SearchAnswer> {
  const pattern = checkGlob(input.pattern);
  const result = await runRipgrep(ctx.root, ["--files", "--glob", pattern], {
    maxBytes: ctx.limits.maxOutputBytes,
    timeoutMs: ctx.limits.timeoutMs,
    signal,
  });

  const { timedOut } = result;
  // rg walks only `.`, so this filter should never drop anything; it is the second wall.
  const paths = outputLines(result).filter((path) => isInsideRoot(ctx.root, path));
  if (paths.length === 0) {
    if (timedOut) return { text: "No files found before the listing timed out.", timedOut };
    if (result.exitCode === 2) throw new ToolInputError("the listing failed; check the glob");
    return { text: "No files match. Files over 1 MiB are not listed.", timedOut };
  }
  const shown = paths.slice(0, ctx.limits.maxGlobResults);
  const text = [
    ...shown,
    ...notes(result, paths.length > shown.length, `${shown.length} paths`),
  ].join("\n");
  return { text, timedOut };
}

async function listDirTool(ctx: ToolContext, input: { path: string }): Promise<string> {
  const target = resolveRepoPath(ctx.root, input.path.trim() === "" ? "." : input.path);
  const stats = await lstatInside(target.absolute, target.relative);
  await assertRealPathInside(ctx.root, target);
  if (!stats.isDirectory()) {
    throw new ToolInputError(`${target.relative} is not a directory; use read_file for files`);
  }
  const entries = (await readdir(target.absolute, { withFileTypes: true }))
    .filter((entry) => entry.name.toLowerCase() !== ".git")
    .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
    .sort();
  const heading = target.relative === "." ? "./" : `${target.relative}/`;
  if (entries.length === 0) return `${heading} is empty.`;
  const shown = entries.slice(0, ctx.limits.maxGlobResults);
  const hidden = entries.length - shown.length;
  const cut =
    hidden > 0
      ? [`[${hidden} more ${hidden === 1 ? "entry" : "entries"} not shown; use glob to narrow]`]
      : [];
  return [`${heading} (${entries.length} entries)`, ...shown, ...cut].join("\n");
}

/** The root normalizeRepoPath resolves against: any absolute path will do, nothing is read. */
const LEXICAL_ROOT = resolve(sep, "checkout");

/**
 * The repo-relative POSIX path read_file records for a path the model names, or null for one
 * read_file refuses (outside the repository, or inside .git). Lexical, as resolveRepoPath is:
 * nothing is read, so a path that names no file still has its form. For a repo-relative path: an
 * absolute path is checked against a stand-in root, not the real checkout.
 */
export function normalizeRepoPath(candidate: string): string | null {
  try {
    return resolveRepoPath(LEXICAL_ROOT, candidate).relative;
  } catch {
    return null;
  }
}

/**
 * Resolves a model-supplied path inside the checkout, as an absolute path and as the repo-relative
 * POSIX path that Citations carry. `.git` is refused: it is plumbing, not content. (Not a security
 * boundary — a checkout's .git holds no credentials.)
 */
function resolveRepoPath(root: string, candidate: string): { absolute: string; relative: string } {
  let absolute: string;
  try {
    absolute = resolveInsideRoot(root, candidate);
  } catch (error) {
    throw new ToolInputError(
      `${candidate} is outside the repository; paths are relative to its root, e.g. src/index.ts`,
      { cause: error },
    );
  }
  const rel = relative(root, absolute).split(sep).join("/");
  const lowered = rel.toLowerCase();
  if (lowered === ".git" || lowered.startsWith(".git/")) {
    throw new ToolInputError(".git is not part of the repository's content");
  }
  return { absolute, relative: rel === "" ? "." : rel };
}

async function lstatInside(absolute: string, shown: string): Promise<Stats> {
  try {
    return await lstat(absolute);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new ToolInputError(`no such file or directory: ${shown}`, { cause: error });
    }
    throw error;
  }
}

/**
 * The filesystem's half of containment. resolveInsideRoot is lexical, which is safe only because
 * checkouts set core.symlinks=false, so a clone never holds a link. Should that flag ever be lost,
 * lstat alone would not help: it refuses a link only as the final component, and a linked PARENT
 * directory is followed. Comparing real paths closes that, on both sides, so a root that itself
 * sits under a link (a symlinked cache directory) still compares correctly.
 */
async function assertRealPathInside(
  root: string,
  target: { absolute: string; relative: string },
): Promise<void> {
  const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(target.absolute)]);
  try {
    resolveInsideRoot(realRoot, realTarget);
  } catch (error) {
    throw new ToolInputError(
      `${target.relative} is outside the repository: it is reached through a link`,
      { cause: error },
    );
  }
}

function isInsideRoot(root: string, path: string): boolean {
  try {
    resolveInsideRoot(root, path);
    return true;
  } catch {
    return false;
  }
}

/**
 * rg is the real wall (it walks only `.`, and traversal globs match nothing), but a glob that
 * tries to leave the checkout is a mistake worth telling the model about.
 */
function checkGlob(pattern: string): string {
  checkPatternLength(pattern, "glob");
  if (pattern.startsWith("!")) throw new ToolInputError("a glob cannot start with !");
  if (pattern.startsWith("/") || pattern.startsWith("\\") || /^[a-zA-Z]:/.test(pattern)) {
    throw new ToolInputError(
      "globs are relative to the repository root; drop the leading / or drive",
    );
  }
  if (pattern.split(/[\\/]/).includes("..")) {
    throw new ToolInputError("a glob cannot contain a .. segment");
  }
  return pattern;
}

function checkPatternLength(value: string, what: string): void {
  if (value.length === 0 || value.length > MAX_PATTERN_CHARS) {
    throw new ToolInputError(`the ${what} must be 1-${MAX_PATTERN_CHARS} characters`);
  }
}

/**
 * rg's lines without the trailing partial one (a kill can land mid-line), without `./` and
 * without the `\r` of CRLF files.
 */
function outputLines(result: RipgrepResult): string[] {
  const lines = result.stdout.split("\n");
  lines.pop(); // "" after a final newline, or a line cut short by the byte cap or a kill
  return lines
    .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))
    .map((line) => (line.startsWith("./") ? line.slice(2) : line))
    .filter((line) => line !== "");
}

function notes(result: RipgrepResult, overCap: boolean, shown: string): string[] {
  const out: string[] = [];
  if (overCap || result.truncated) {
    out.push(`[truncated after ${shown}; narrow the pattern or add a glob]`);
  }
  if (result.timedOut) out.push("[the search timed out; results are partial]");
  if (result.exitCode === 2) out.push("[some files could not be searched]");
  return out;
}

/** A trailing newline ends the last line rather than starting an empty one; CRLF counts once. */
function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function cutToBytes(text: string, maxBytes: number): string {
  return Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8");
}

function isLineNumber(value: number): boolean {
  return Number.isInteger(value) && value >= 1;
}

function eitherSignal(
  a: AbortSignal | undefined,
  b: AbortSignal | undefined,
): AbortSignal | undefined {
  if (a && b && a !== b) return AbortSignal.any([a, b]);
  return a ?? b;
}

function errorCode(error: unknown): string | null {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : null;
}

/**
 * Text for the model. A ToolInputError explains itself; anything else is a fault of ours or of the
 * host, whose message may carry the checkout's absolute path — the code alone is enough.
 */
function describeFailure(error: unknown): string {
  if (error instanceof ToolInputError) return error.message;
  const code = errorCode(error);
  return code ? `the tool failed (${code})` : "the tool failed unexpectedly";
}
