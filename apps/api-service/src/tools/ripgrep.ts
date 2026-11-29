import { spawn } from "node:child_process";
import { rgPath } from "@vscode/ripgrep";

export interface RipgrepResult {
  /** UTF-8 stdout, cut at `maxBytes` when `truncated`. Paths are POSIX and start with `./`. */
  stdout: string;
  /** 0 = matches, 1 = none, 2 = error (partial output kept); null when rg was killed. */
  exitCode: number | null;
  truncated: boolean;
  timedOut: boolean;
}

/**
 * Flags on every invocation, so that searching untrusted repository content stays read-only and
 * bounded. Each closes a hole found by running ripgrep 15:
 *  - --no-config        RIPGREP_CONFIG_PATH could otherwise inject flags, including --pre=COMMAND,
 *                       which runs a program on every file searched
 *  - --engine=default   the bundled binary also ships PCRE2, a backtracking engine; the default Rust
 *                       engine is O(m·n), so no pattern can backtrack catastrophically
 *  - --regex-size-limit / --dfa-size-limit  what O(m·n) leaves open: a pattern that compiles huge
 *  - --max-filesize=1M  generated bundles and data blobs are not worth searching; this also keeps
 *                       them out of --files listings, which the glob tool tells the model
 *  - --max-columns=500 + --max-columns-preview  one minified line cannot fill the output cap
 *  - --hidden --no-ignore  a fresh checkout holds only tracked files, so dot-directories such as
 *                       .github/ are real content, and the repository's own .gitignore / .ignore /
 *                       .rgignore could only HIDE tracked files from the agent (an .rgignore listing
 *                       src/ hides src/, and a --glob silently overrides ignore rules besides)
 *  - --sort=path        deterministic output, so a retried page sees the same results (it makes rg
 *                       single-threaded; the timeout bounds what that costs on a large checkout)
 *  - --path-separator=/ POSIX paths on Windows too; Citations are POSIX
 */
const FIXED_FLAGS = [
  "--no-config",
  "--engine=default",
  "--regex-size-limit=8M",
  "--dfa-size-limit=8M",
  "--max-filesize=1M",
  "--max-columns=500",
  "--max-columns-preview",
  "--hidden",
  "--no-ignore",
  "--sort=path",
  "--path-separator=/",
  "--color=never",
];

/**
 * Always the LAST glob: when globs disagree the last match wins, so a caller's `**` placed after
 * it would list .git again.
 */
const EXCLUDE_GIT = "--glob=!.git/";

/**
 * The flags callers may add. Everything else is refused before rg starts — notably -P/--pcre2
 * (backtracking), --pre (runs a command), -L/--follow (leaves the checkout through a link) and
 * -z/--search-zip (decompresses attacker-supplied archives).
 */
const CALLER_FLAGS = new Set([
  "--files",
  "--line-number",
  "--no-heading",
  "--with-filename",
  "--fixed-strings",
  "--ignore-case",
]);
const CALLER_FLAGS_WITH_VALUE = new Set(["--glob", "--max-count"]);

/**
 * Splits the caller's args at the first `--` that is not a flag's value, the way rg reads them:
 * rg takes the argument after --glob or --max-count as the value even when it is `--`, so a plain
 * indexOf("--") would split a glob of "--" in the wrong place. Throws for a flag outside the
 * allow-list.
 */
function parseCallerArgs(args: string[]): {
  flags: string[];
  operands: string[];
  listsFiles: boolean;
} {
  let listsFiles = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--") return { flags: args.slice(0, i), operands: args.slice(i + 1), listsFiles };
    if (CALLER_FLAGS_WITH_VALUE.has(arg)) {
      if (i + 1 >= args.length) throw new Error(`ripgrep flag ${arg} needs a value`);
      i++; // the value may look like a flag (a glob such as "-uuu"); rg reads it as the value
      continue;
    }
    if (!CALLER_FLAGS.has(arg)) throw new Error(`ripgrep flag not allowed: ${arg}`);
    if (arg === "--files") listsFiles = true;
  }
  return { flags: args, operands: [], listsFiles };
}

/**
 * The only way the product runs ripgrep. `args` are the caller's flags, then `--` and the search
 * pattern, the only operand allowed (a `--files` listing takes none). Whatever follows `--` is
 * never read as a flag, which is how a model-written pattern such as `--pre=calc` stays a
 * pattern. rg reads every operand after the pattern as a PATH to search, and a path such as `..`
 * reaches another tenant's checkout, so an extra operand is refused before rg starts: the only
 * search root is `.` with `cwd: root`, and rg walks nothing outside the checkout.
 *
 * Output beyond `maxBytes` and runs beyond `timeoutMs` are cut short with SIGKILL; what was read
 * so far is returned with `truncated` / `timedOut` set. An aborted `signal` kills rg and rejects.
 * The child gets an EMPTY environment: rg needs none, and RIPGREP_CONFIG_PATH must not reach it.
 * rg's stderr is discarded, because RipgrepResult has no field for it: callers read the exit code.
 */
export function runRipgrep(
  root: string,
  args: string[],
  opts: { maxBytes: number; timeoutMs: number; signal?: AbortSignal },
): Promise<RipgrepResult> {
  return new Promise<RipgrepResult>((resolve, reject) => {
    const { flags, operands, listsFiles } = parseCallerArgs(args);
    if (operands.length !== (listsFiles ? 0 : 1)) {
      throw new Error("ripgrep takes exactly one operand, the search pattern (none with --files)");
    }
    opts.signal?.throwIfAborted();

    const child = spawn(rgPath, [...FIXED_FLAGS, ...flags, EXCLUDE_GIT, "--", ...operands, "."], {
      cwd: root,
      env: {},
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });

    const chunks: Buffer[] = [];
    let bytes = 0;
    let truncated = false;
    let timedOut = false;
    const kill = () => child.kill("SIGKILL");
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs);
    opts.signal?.addEventListener("abort", kill, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", kill);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      if (truncated) return;
      const room = opts.maxBytes - bytes;
      if (chunk.length > room) {
        chunks.push(chunk.subarray(0, room));
        bytes += room;
        truncated = true;
        kill();
        return;
      }
      chunks.push(chunk);
      bytes += chunk.length;
    });

    child.on("error", (error) => {
      cleanup();
      reject(new Error("could not run ripgrep", { cause: error }));
    });

    child.on("close", (code) => {
      cleanup();
      if (opts.signal?.aborted) {
        reject(new Error("ripgrep was aborted", { cause: opts.signal.reason }));
        return;
      }
      resolve({
        stdout: Buffer.concat(chunks).toString("utf8"),
        exitCode: code,
        truncated,
        timedOut,
      });
    });
  });
}
