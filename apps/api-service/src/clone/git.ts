import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { normalizeCommitSha } from "../wiki/identity.js";

const execFileAsync = promisify(execFile);

/**
 * Fixed safety flags on every git invocation in the product:
 *  - core.symlinks=false      symlinks become inert text files, so no checked-in
 *                             link can point at another tenant's checkout; this
 *                             is what makes resolveInsideRoot's lexical check safe
 *  - clone.recurseSubmodules=false  a submodule URL is attacker-controlled and
 *                             could point anywhere, including internal hosts
 *  - protocol.version=2       pin the wire protocol rather than inheriting
 *                             whatever the ambient git config negotiates
 *  - credential.helper=       an empty value CLEARS every helper configured
 *                             system-wide or globally, on every call. Without it
 *                             an "anonymous" call inherits the machine's helper:
 *                             with Git Credential Manager installed, an anonymous
 *                             ls-remote of a PRIVATE repository succeeds with the
 *                             developer's own stored credentials, and GCM can open
 *                             a window that GIT_TERMINAL_PROMPT=0 does not stop.
 */
const HARDENING = [
  "-c",
  "core.symlinks=false",
  "-c",
  "clone.recurseSubmodules=false",
  "-c",
  "protocol.version=2",
  "-c",
  "credential.helper=",
];

/**
 * Answers git's credential request from the environment, so the token is never
 * in argv (visible in `ps`) and never written to .git/config. Git runs a
 * `!`-prefixed helper through its own shell, on Windows too.
 */
const TOKEN_HELPER = '!f() { echo username=x-access-token; echo "password=$CLAVIS_GH_TOKEN"; }; f';

/**
 * Variables a parent process can pass on that point git at somebody else's
 * repository or configuration: the repository-local ones, which git itself
 * clears whenever it enters another repository (`git rev-parse
 * --local-env-vars` prints them), plus GIT_CONFIG_GLOBAL, which would bring
 * back the global config that the private home leaves out. A git hook sets
 * several of them for every command it runs, a test run included.
 */
const INHERITED_GIT_STATE: ReadonlySet<string> = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_CONFIG",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_PARAMETERS",
  "GIT_DIR",
  "GIT_GRAFT_FILE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_OBJECT_DIRECTORY",
  "GIT_PREFIX",
  "GIT_REPLACE_REF_BASE",
  "GIT_SHALLOW_FILE",
  "GIT_WORK_TREE",
]);

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const LS_REMOTE_TIMEOUT_MS = 60 * 1000;
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;

export interface GitRunOptions {
  cwd?: string;
  /** An installation token for a private repository; null or empty means anonymous. */
  token?: string | null;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface RemoteHead {
  defaultBranch: string;
  /** Normalised: 40 lowercase hex characters. */
  headSha: string;
}

/** A git command that ran and failed (or was killed). Never carries a token: tokens travel by environment. */
export class GitCommandError extends Error {
  /** git's exit code, or null when it was killed or never started. */
  readonly exitCode: number | null;
  readonly stderr: string;

  constructor(
    message: string,
    details: { exitCode: number | null; stderr: string; cause: unknown },
  ) {
    super(message, { cause: details.cause });
    this.name = "GitCommandError";
    this.exitCode = details.exitCode;
    this.stderr = details.stderr;
  }
}

/**
 * The remote answered but has no commit to offer: `ls-remote` printed no HEAD
 * commit, which is what a repository nobody has pushed to looks like. A typed
 * error, so a caller can tell this case, which retrying does not fix, from a
 * failure worth retrying.
 */
export class EmptyRemoteError extends Error {
  constructor(url: string) {
    super(`git ls-remote ${url} returned no HEAD commit (an empty repository?)`);
    this.name = "EmptyRemoteError";
  }
}

/**
 * The full argv for one git call: hardening first, then the token helper — only
 * after the reset, and only when there is a token — then the caller's arguments.
 * Exported so a test can pin the order, which is the whole defence.
 */
export function buildGitArgs(args: string[], token: string | null): string[] {
  return [...HARDENING, ...(token ? ["-c", `credential.helper=${TOKEN_HELPER}`] : []), ...args];
}

/**
 * The environment of one git call. git gets the credentials the call supplies
 * and nothing else: never the developer's, never the host user's.
 *  - HOME and XDG_CONFIG_HOME point at `home`, an empty directory, so no
 *    ~/.gitconfig (an http.extraHeader, a url.insteadOf rewrite to SSH, a
 *    credential helper) and no ~/.netrc or ~/_netrc, which libcurl answers a
 *    401 with, reaches the call. The system-wide config still applies: it is
 *    the host's own, and Git for Windows keeps its TLS settings there.
 *  - GIT_CEILING_DIRECTORIES stops git from searching above `home` for a
 *    repository, whose local config would apply as well.
 *  - GIT_ASKPASS is set but empty, which git reads as "no askpass program",
 *    so it skips core.askPass and SSH_ASKPASS too. VS Code's terminal exports a
 *    GIT_ASKPASS that answers github.com with the developer's GitHub session.
 *    SSH_ASKPASS is emptied for ssh itself.
 *  - GIT_TERMINAL_PROMPT=0 and GCM_INTERACTIVE=never turn any credential
 *    request nothing answers into an immediate failure instead of a prompt or
 *    a window that would hang the activity.
 *  - GIT_LFS_SKIP_SMUDGE=1 checks Git LFS pointers out as the small text files
 *    they are. git-lfs's filter (configured system-wide by Git for Windows, and
 *    by `git lfs install --system` anywhere) otherwise tries to download each
 *    LFS object during checkout. In a checkout with no remote configured that
 *    download fails and takes the whole checkout down with it; where it could
 *    succeed, it would only fetch binaries the wiki never reads.
 *  - INHERITED_GIT_STATE is removed, whatever the case of its names: Windows
 *    treats environment names case-insensitively, and so does git there.
 * CLAVIS_GH_TOKEN carries the token to TOKEN_HELPER, and is empty without one.
 */
function gitEnvironment(home: string, token: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    GIT_CEILING_DIRECTORIES: dirname(home),
    CLAVIS_GH_TOKEN: token ?? "",
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    GIT_LFS_SKIP_SMUDGE: "1",
  };
  for (const name of Object.keys(env)) {
    if (INHERITED_GIT_STATE.has(name.toUpperCase())) delete env[name];
  }
  return env;
}

interface ExecFailure {
  code?: unknown;
  killed?: boolean;
  stderr?: unknown;
}

function toGitCommandError(args: string[], timeoutMs: number, error: unknown): GitCommandError {
  const failure = (error ?? {}) as ExecFailure;
  const stderr = typeof failure.stderr === "string" ? failure.stderr : "";
  const exitCode = typeof failure.code === "number" ? failure.code : null;
  const command = `git ${args.join(" ")}`;
  const detail = stderr.trim().slice(0, 2000);
  let message: string;
  if (failure.killed) {
    message = `${command} timed out after ${timeoutMs} ms`;
  } else if (exitCode !== null) {
    message = `${command} exited with ${exitCode}${detail ? `: ${detail}` : ""}`;
  } else {
    message = `${command} could not run: ${error instanceof Error ? error.message : "unknown error"}`;
  }
  return new GitCommandError(message, { exitCode, stderr, cause: error });
}

/**
 * Every git invocation in the product goes through here, so the hardening, the
 * credential reset and the isolated environment (gitEnvironment) cannot be
 * forgotten at a call site.
 *
 * Each call gets its own empty home directory, deleted afterwards. It is also
 * the working directory when the caller names none, so no repository the
 * process happens to run in lends the call its config. A fresh directory per
 * call means a tmp cleaner cannot break a long-running worker by reaping it,
 * and no other local user can plant a config in it ahead of time.
 *
 * An abort through `signal` kills git and rethrows the AbortError unchanged.
 */
export async function runGit(
  args: string[],
  opts: GitRunOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  const token = opts.token ? opts.token : null;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const home = await mkdtemp(join(tmpdir(), "clavis-git-home-"));
  try {
    const { stdout, stderr } = await execFileAsync("git", buildGitArgs(args, token), {
      cwd: opts.cwd ?? home,
      env: gitEnvironment(home, token),
      signal: opts.signal,
      timeout: timeoutMs,
      maxBuffer: MAX_BUFFER_BYTES,
      windowsHide: true,
      encoding: "utf8",
    });
    return { stdout, stderr };
  } catch (error) {
    if (opts.signal?.aborted) throw error;
    throw toGitCommandError(args, timeoutMs, error);
  } finally {
    // An empty directory left behind (Windows: a git child still holds it) harms nothing.
    await rm(home, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * What git prints when a remote refuses the credentials offered, or does not
 * exist. GitHub answers an anonymous caller identically for a private
 * repository and a missing one, so git cannot tell the two apart and neither
 * can we:
 *  - "could not read Username … terminal prompts disabled": the server asked for
 *    credentials and nothing supplied any (GitHub's 401 to an anonymous call)
 *  - "Authentication failed": the token offered was refused
 *  - "Repository not found" / "not found": a token that cannot see the repository
 *  - "does not appear to be a git repository": a missing local or file:// path
 */
const UNREACHABLE = [
  /could not read Username/i,
  /terminal prompts disabled/i,
  /Authentication failed/i,
  /Repository not found/i,
  /not found/i,
  /does not appear to be a git repository/i,
];

const SYMREF_PREFIX = "ref: refs/heads/";

function parseRemoteHead(stdout: string, url: string): RemoteHead {
  let defaultBranch: string | null = null;
  let headSha: string | null = null;
  for (const line of stdout.split("\n")) {
    const [value, name] = line.replace(/\r$/, "").split("\t");
    if (name !== "HEAD" || value === undefined) continue;
    if (value.startsWith(SYMREF_PREFIX)) defaultBranch = value.slice(SYMREF_PREFIX.length);
    else if (!value.startsWith("ref: ")) headSha = normalizeCommitSha(value);
  }
  if (headSha === null) throw new EmptyRemoteError(url);
  if (defaultBranch === null) {
    throw new Error(`git ls-remote ${url} returned a HEAD commit but no default branch`);
  }
  return { defaultBranch, headSha };
}

/**
 * The default branch and its head commit, straight from the git server: one
 * `git ls-remote --symref <url> HEAD`, which costs no REST budget. Its output
 * is `ref: refs/heads/<branch>\tHEAD\n<sha>\tHEAD\n`.
 *
 * Without a token the call carries no credentials at all: runGit clears every
 * credential helper, runs no askpass program, and gives git an empty home, so
 * no ~/.gitconfig, ~/.netrc or enclosing repository adds any. Success then
 * means the repository is publicly readable right now. Only config set
 * system-wide, which belongs to the host's operator, still applies.
 *
 * Resolves null when the remote refuses these credentials or does not exist.
 * Throws EmptyRemoteError for a repository with no commits, and GitCommandError
 * for anything else (DNS, network, timeout), which is worth retrying.
 */
export async function lsRemoteHead(
  url: string,
  token: string | null,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<RemoteHead | null> {
  let stdout: string;
  try {
    ({ stdout } = await runGit(["ls-remote", "--symref", url, "HEAD"], {
      token,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs ?? LS_REMOTE_TIMEOUT_MS,
    }));
  } catch (error) {
    if (
      error instanceof GitCommandError &&
      error.exitCode !== null &&
      UNREACHABLE.some((pattern) => pattern.test(error.stderr))
    ) {
      return null;
    }
    throw error;
  }
  return parseRemoteHead(stdout, url);
}
