import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Builds a throwaway git repository containing a symlink entry, and returns a
 * file:// URL for it. The symlink is added via update-index rather than the
 * filesystem so the fixture works on Windows, where creating symlinks needs
 * elevated privileges.
 */
export function createFixtureRepo(): { dir: string; url: string } {
  const dir = mkdtempSync(join(tmpdir(), "clavis-fixture-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();

  git("init", "--initial-branch=main");
  git("config", "user.email", "fixture@example.test");
  git("config", "user.name", "Fixture");
  git("config", "commit.gpgsign", "false");

  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "README.md"), "# fixture\n");
  writeFileSync(join(dir, "src", "index.ts"), "export const answer = 42;\n");

  // A symlink pointing outside the repo, recorded as mode 120000.
  const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
    cwd: dir,
    input: "/etc/passwd",
    encoding: "utf8",
  }).trim();
  git("update-index", "--add", "--cacheinfo", `120000,${blob},escape-link`);

  git("add", "README.md", "src/index.ts");
  git("commit", "-m", "fixture");

  return { dir, url: pathToFileURL(dir).toString() };
}

/**
 * Builds a throwaway repository with one commit per entry — each entry's files
 * are written (never deleted) in order — and returns the commit SHAs, oldest
 * first.
 *
 * The repo cache fetches an exact commit by SHA, which GitHub allows for any
 * commit it can reach. Over file:// with protocol v2 (which runGit pins) git
 * serves an unadvertised SHA without further configuration; protocol v0
 * refuses one. uploadpack.allowAnySHA1InWant is set anyway, so the fixture
 * keeps answering as GitHub does whichever protocol a test ends up speaking.
 */
export function createRepoWithHistory(commits: Array<Record<string, string>>): {
  dir: string;
  url: string;
  shas: string[];
} {
  const dir = mkdtempSync(join(tmpdir(), "clavis-history-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();

  git("init", "--initial-branch=main");
  git("config", "user.email", "fixture@example.test");
  git("config", "user.name", "Fixture");
  git("config", "commit.gpgsign", "false");
  git("config", "uploadpack.allowAnySHA1InWant", "true");

  const shas = commits.map((files, index) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    git("add", "--all");
    git("commit", "--quiet", "--allow-empty", "-m", `commit ${index + 1}`);
    return git("rev-parse", "HEAD");
  });

  return { dir, url: pathToFileURL(dir).toString(), shas };
}
