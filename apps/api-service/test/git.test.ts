import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildGitArgs,
  EmptyRemoteError,
  GitCommandError,
  lsRemoteHead,
  runGit,
} from "../src/clone/git.js";
import { createRepoWithHistory } from "./helpers/git-fixture.js";

const HARDENING = [
  "-c",
  "core.symlinks=false",
  "-c",
  "clone.recurseSubmodules=false",
  "-c",
  "protocol.version=2",
];

/** A local HTTP server on an ephemeral port; resolves with its base URL. */
async function listen(handler: RequestListener): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

/** A path as git's shell reads it: forward slashes, on Windows too. */
function shellPath(path: string): string {
  return path.replace(/\\/g, "/");
}

/** Sets one key in a git config file, creating the file if needed. */
function setConfig(file: string, key: string, value: string): void {
  execFileSync("git", ["config", "--file", file, key, value]);
}

/** The Authorization header git sends for these credentials. */
function basic(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
}

beforeEach(() => {
  // The local servers below stand in for GitHub. A proxy configured on the
  // machine must not route git away from them. libcurl reads the lowercase
  // name before NO_PROXY; Windows treats the two as one variable, so stubbing
  // both there would leave it set after unstubAllEnvs.
  vi.stubEnv("no_proxy", "127.0.0.1");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("buildGitArgs", () => {
  it("clears every configured credential helper on an anonymous call", () => {
    expect(buildGitArgs(["ls-remote", "https://github.com/o/r.git", "HEAD"], null)).toEqual([
      ...HARDENING,
      "-c",
      "credential.helper=",
      "ls-remote",
      "https://github.com/o/r.git",
      "HEAD",
    ]);
  });

  it("clears the helpers before adding the token helper, and keeps the token out of argv", () => {
    const argv = buildGitArgs(["fetch"], "ghs_secret");
    const helpers = argv.filter((arg) => arg.startsWith("credential.helper="));
    expect(helpers).toHaveLength(2);
    expect(helpers[0]).toBe("credential.helper=");
    expect(helpers[1]).toContain("$CLAVIS_GH_TOKEN");
    expect(argv.at(-1)).toBe("fetch");
    expect(argv.join(" ")).not.toContain("ghs_secret");
  });

  it("treats an empty token as no token", () => {
    expect(buildGitArgs(["fetch"], "")).toEqual([
      ...HARDENING,
      "-c",
      "credential.helper=",
      "fetch",
    ]);
  });
});

describe("credentials on the wire", () => {
  // Stands in for GitHub's answer to a private repository: 401 with a Basic
  // challenge, whatever credentials arrive. Each test then checks what git sent.
  let server: Server;
  let baseUrl: string;
  const authorizations: Array<string | null> = [];
  let scratch: string;
  let helperMarker: string;
  let askpassMarker: string;
  let askpass: string;
  let machineConfig: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await listen((req, res) => {
      authorizations.push(req.headers.authorization ?? null);
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="GitHub"' });
      res.end();
    }));
    scratch = mkdtempSync(join(tmpdir(), "clavis-git-credentials-"));
    helperMarker = join(scratch, "helper-was-called");
    askpassMarker = join(scratch, "askpass-was-called");
    // An askpass program that hands over credentials and leaves a trace.
    askpass = join(scratch, "askpass.sh");
    writeFileSync(
      askpass,
      `#!/bin/sh\necho called >> "${shellPath(askpassMarker)}"\necho leaked\n`,
    );
    chmodSync(askpass, 0o755);
    // The machine's own git config: a credential helper, the way Git for
    // Windows configures Git Credential Manager system-wide on the machine
    // where an anonymous call leaked, and an askpass program.
    machineConfig = join(scratch, "machine-gitconfig");
    setConfig(
      machineConfig,
      "credential.helper",
      `!f() { echo called >> "${shellPath(helperMarker)}"; }; f`,
    );
    setConfig(machineConfig, "core.askPass", shellPath(askpass));
  });

  beforeEach(() => {
    vi.stubEnv("GIT_CONFIG_SYSTEM", machineConfig);
  });

  afterEach(() => {
    authorizations.length = 0;
    rmSync(helperMarker, { force: true });
    rmSync(askpassMarker, { force: true });
  });

  afterAll(async () => {
    await close(server);
    rmSync(scratch, { recursive: true, force: true });
  });

  it("never lets the machine's credential helper answer for an anonymous call", async () => {
    await expect(lsRemoteHead(`${baseUrl}/owner/private.git`, null)).resolves.toBeNull();
    expect(existsSync(helperMarker)).toBe(false);
    expect(authorizations).toEqual([null]);
  });

  it("answers the challenge with the installation token, and only with it", async () => {
    await expect(
      lsRemoteHead(`${baseUrl}/owner/private.git`, "ghs_installation"),
    ).resolves.toBeNull();
    expect(existsSync(helperMarker)).toBe(false);
    expect(authorizations).toEqual([null, basic("x-access-token", "ghs_installation")]);
  });

  it("never runs an askpass program, from the environment or the machine's config", async () => {
    // VS Code's integrated terminal exports GIT_ASKPASS, and its askpass
    // answers github.com with the developer's own GitHub session.
    vi.stubEnv("GIT_ASKPASS", shellPath(askpass));
    vi.stubEnv("SSH_ASKPASS", shellPath(askpass));
    await expect(lsRemoteHead(`${baseUrl}/owner/private.git`, null)).resolves.toBeNull();
    expect(existsSync(askpassMarker)).toBe(false);
    expect(authorizations).toEqual([null]);
  });

  it("sends nothing the user's home directory holds", async () => {
    const home = join(scratch, "home");
    mkdirSync(join(home, ".config", "git"), { recursive: true });
    // libcurl answers a 401 from ~/.netrc (~/_netrc on Windows).
    for (const name of [".netrc", "_netrc"]) {
      writeFileSync(join(home, name), "machine 127.0.0.1 login home password netrc\n");
    }
    setConfig(
      join(home, ".gitconfig"),
      "http.extraHeader",
      `Authorization: ${basic("home", "gitconfig")}`,
    );
    setConfig(
      join(home, ".config", "git", "config"),
      "http.extraHeader",
      `Authorization: ${basic("xdg", "config")}`,
    );
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
    await expect(lsRemoteHead(`${baseUrl}/owner/private.git`, null)).resolves.toBeNull();
    expect(authorizations).toEqual([null]);
  });

  it("ignores git state a parent process passes on, and any repository around the call", async () => {
    // Each source adds its own header, so a leak names where it came from.
    const configuredRepo = (name: string, user: string): string => {
      const dir = join(scratch, name);
      execFileSync("git", ["init", "--quiet", dir]);
      setConfig(
        join(dir, ".git", "config"),
        "http.extraHeader",
        `Authorization: ${basic(user, "repo")}`,
      );
      return dir;
    };
    const hookRepo = configuredRepo("hook-repo", "git-dir");
    const cwdRepo = configuredRepo("cwd-repo", "cwd");
    // A temporary directory inside a repository: git would find that
    // repository by searching upwards from a home directory made in it.
    const tmpInRepo = join(configuredRepo("enclosing-repo", "enclosing"), "tmp");
    mkdirSync(tmpInRepo);
    const globalConfig = join(scratch, "global-gitconfig");
    setConfig(globalConfig, "http.extraHeader", `Authorization: ${basic("global", "config")}`);

    // What a git hook passes to the commands it runs, and `git -c` to its children.
    vi.stubEnv("GIT_DIR", join(hookRepo, ".git"));
    vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "http.extraHeader");
    vi.stubEnv("GIT_CONFIG_VALUE_0", `Authorization: ${basic("env", "config")}`);
    for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, tmpInRepo);
    const previousCwd = process.cwd();
    process.chdir(cwdRepo);
    try {
      await expect(lsRemoteHead(`${baseUrl}/owner/private.git`, null)).resolves.toBeNull();
    } finally {
      process.chdir(previousCwd);
    }
    expect(authorizations).toEqual([null]);
  });
});

describe("lsRemoteHead", () => {
  let fixture: { dir: string; url: string; shas: string[] };

  beforeAll(() => {
    fixture = createRepoWithHistory([{ "README.md": "# one\n" }, { "README.md": "# two\n" }]);
  });

  afterAll(() => {
    rmSync(fixture.dir, { recursive: true, force: true });
  });

  it("reads the default branch and its head commit", async () => {
    await expect(lsRemoteHead(fixture.url, null)).resolves.toEqual({
      defaultBranch: "main",
      headSha: fixture.shas[1],
    });
  });

  it("answers null for a repository that does not exist", async () => {
    const missing = pathToFileURL(join(tmpdir(), `clavis-missing-${randomUUID()}`)).toString();
    await expect(lsRemoteHead(missing, null)).resolves.toBeNull();
  });

  it("throws EmptyRemoteError for a repository nobody has pushed to", async () => {
    const empty = mkdtempSync(join(tmpdir(), "clavis-empty-"));
    try {
      execFileSync("git", ["init", "--bare", "--quiet", empty]);
      await expect(lsRemoteHead(pathToFileURL(empty).toString(), null)).rejects.toThrow(
        EmptyRemoteError,
      );
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it("throws, rather than answering null, when git fails for another reason", async () => {
    await expect(lsRemoteHead("bogus://example.test/o/r.git", null)).rejects.toThrow(
      GitCommandError,
    );
  });
});

describe("runGit", () => {
  it("kills git and fails with a timeout instead of hanging", async () => {
    // Accepts the connection and never answers, like a stalled network.
    const { server, baseUrl } = await listen(() => undefined);
    try {
      await expect(runGit(["ls-remote", `${baseUrl}/o/r.git`], { timeoutMs: 500 })).rejects.toThrow(
        /timed out after 500 ms/,
      );
    } finally {
      await close(server);
    }
  });
});
