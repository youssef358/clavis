import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRepoWithHistory } from "./helpers/git-fixture.js";
import {
  assertTestDatabaseName,
  DERIVED_SUFFIX_MAX_BYTES,
  derivedTestDatabaseName,
  isTestDatabaseName,
  readGitHead,
  TEST_DATABASE_NAME_MAX_BYTES,
  testDatabase,
  testDatabaseName,
  testRepoCacheDir,
  type GitHead,
} from "./helpers/test-db-name.js";

/** A HEAD on `branch`, in a worktree whose folder is scratch-p07. */
const onBranch = (branch: string) => (): GitHead => ({
  branch,
  topLevel: "C:/Users/dev/code/clavis-worktrees/scratch-p07",
});

/** A detached HEAD in the worktree `topLevel`. */
const detachedIn = (topLevel: string) => (): GitHead => ({ branch: null, topLevel });

/** Fails the test if the name is read from git when it must not be. */
const noGit = (): GitHead => {
  throw new Error("git must not be read");
};

const nameOn = (branch: string) => testDatabaseName({}, onBranch(branch));

describe("testDatabaseName", () => {
  it("is clavis_test on main and on master", () => {
    expect(nameOn("main")).toBe("clavis_test");
    expect(nameOn("master")).toBe("clavis_test");
  });

  it("is clavis_test_ and the branch's slug on any other branch", () => {
    expect(nameOn("plan-7-test-isolation")).toBe("clavis_test_plan_7_test_isolation");
    expect(nameOn("release/main")).toBe("clavis_test_release_main");
    expect(nameOn("main2")).toBe("clavis_test_main2");
  });

  it("lower-cases, turns each run outside [a-z0-9] into one _ and trims _", () => {
    expect(nameOn("Feature/ÉTÉ--Fix__2")).toBe("clavis_test_feature_t_fix_2");
    expect(nameOn("--hotfix--")).toBe("clavis_test_hotfix");
    expect(nameOn("_a__b_")).toBe("clavis_test_a_b");
  });

  it("names a branch with no [a-z0-9] character by the hash of its name", () => {
    const name = nameOn("修正");

    expect(name).toMatch(/^clavis_test_[0-9a-f]{8}$/);
    expect(nameOn("修正")).toBe(name);
    expect(nameOn("変更")).not.toBe(name);
  });

  it("keeps a slug that just fits, and cuts a longer one with a stable hash", () => {
    const fits = "a".repeat(TEST_DATABASE_NAME_MAX_BYTES - "clavis_test_".length);
    expect(nameOn(fits)).toBe(`clavis_test_${fits}`);

    const long = "feature/a-very-long-branch-name-that-describes-everything";
    const name = nameOn(long);

    expect(name).toMatch(/^clavis_test_feature_a_very_long_branch_[0-9a-f]{8}$/);
    expect(Buffer.byteLength(name)).toBe(TEST_DATABASE_NAME_MAX_BYTES);
    expect(nameOn(long)).toBe(name);
    expect(nameOn(`${long}-too`)).not.toBe(name);
    expect(isTestDatabaseName(name)).toBe(true);
  });

  it("does not end a cut slug with _ before its hash", () => {
    // The first 26 characters of the slug end with the _ between the two runs.
    const name = nameOn(`${"x".repeat(25)}-${"y".repeat(20)}`);

    expect(name).toMatch(new RegExp(`^clavis_test_${"x".repeat(25)}_[0-9a-f]{8}$`));
  });

  it("in a detached HEAD, uses the worktree's top-level folder name", () => {
    const scratch = "C:/Users/dev/code/clavis-worktrees/scratch-p07";
    expect(testDatabaseName({}, detachedIn(scratch))).toBe("clavis_test_scratch_p07");
    expect(testDatabaseName({}, detachedIn("/home/runner/work/clavis/clavis"))).toBe(
      "clavis_test_clavis",
    );
    // Only a branch named main is the main checkout's database, never a folder.
    expect(testDatabaseName({}, detachedIn("/srv/main"))).toBe("clavis_test_main");
  });

  it("returns a valid CLAVIS_TEST_DB without reading git", () => {
    expect(testDatabaseName({ CLAVIS_TEST_DB: "clavis_test_mine" }, noGit)).toBe(
      "clavis_test_mine",
    );
    expect(testDatabaseName({ CLAVIS_TEST_DB: "clavis_test" }, noGit)).toBe("clavis_test");
  });

  it("refuses a CLAVIS_TEST_DB that is not a test database's name", () => {
    for (const chosen of [
      "clavis",
      "postgres",
      "clavis_testing",
      "clavis_test_",
      "clavis_test-x",
      "Clavis_test_x",
      "clavis_test_x;drop",
      "",
      `clavis_test_${"x".repeat(TEST_DATABASE_NAME_MAX_BYTES)}`,
    ]) {
      expect(() => testDatabaseName({ CLAVIS_TEST_DB: chosen }, noGit), chosen).toThrow(
        /^CLAVIS_TEST_DB is .*: a test database is clavis_test or clavis_test_/,
      );
    }
  });
});

describe("testDatabase", () => {
  const ownerUrl = "postgres://postgres:secret-owner@db.internal:5432/clavis_test";
  const appUrl = "postgres://app_user:secret-app@db.internal:5432/clavis_test";

  it("takes both URLs from the environment, as CI sets them, without reading git", () => {
    expect(
      testDatabase({ DATABASE_URL_TEST: appUrl, DATABASE_URL_TEST_MIGRATIONS: ownerUrl }, noGit),
    ).toEqual({ name: "clavis_test", appUrl, ownerUrl });
  });

  it("builds a missing URL from the derived name", () => {
    expect(testDatabase({}, onBranch("plan-8-v1-fixes"))).toEqual({
      name: "clavis_test_plan_8_v1_fixes",
      appUrl: "postgres://app_user:app_user@localhost:5432/clavis_test_plan_8_v1_fixes",
      ownerUrl: "postgres://postgres:postgres@localhost:5432/clavis_test_plan_8_v1_fixes",
    });
    expect(testDatabase({ CLAVIS_TEST_DB: "clavis_test_mine" }, noGit).name).toBe(
      "clavis_test_mine",
    );
  });

  it("refuses two URLs that name different databases, without printing a password", () => {
    const call = () =>
      testDatabase(
        { DATABASE_URL_TEST: appUrl, DATABASE_URL_TEST_MIGRATIONS: `${ownerUrl}_other` },
        noGit,
      );

    expect(call).toThrow(/both must name the same test database/);
    expect(call).not.toThrow(/secret/);
  });

  it("refuses a database that is not a test database, clavis above all", () => {
    const call = () =>
      testDatabase(
        {
          DATABASE_URL_TEST: "postgres://app_user:secret-app@localhost:5432/clavis",
          DATABASE_URL_TEST_MIGRATIONS: "postgres://postgres:secret-owner@localhost:5432/clavis",
        },
        noGit,
      );

    expect(call).toThrow(/the test URLs name "clavis": a test database is clavis_test or/);
    expect(call).not.toThrow(/secret/);
  });
});

describe("derivedTestDatabaseName", () => {
  /** A worktree's test database at its longest, cut with a hash. */
  const longest = nameOn("feature/a-very-long-branch-name-that-describes-everything");

  it("leaves every database derived from the longest worktree name within 63 bytes", () => {
    expect(Buffer.byteLength(longest)).toBe(TEST_DATABASE_NAME_MAX_BYTES);
    // The longest suffix allowed: `__` and 14 bytes.
    const suffix = "x".repeat(DERIVED_SUFFIX_MAX_BYTES - 2);

    const derived = derivedTestDatabaseName(longest, suffix);

    expect(derived).toBe(`${longest}__${suffix}`);
    expect(Buffer.byteLength(derived)).toBe(63);
    expect(() => assertTestDatabaseName(derived)).not.toThrow();
  });

  it("refuses a longer suffix on every branch, the shortest name included", () => {
    const suffix = "x".repeat(DERIVED_SUFFIX_MAX_BYTES - 1);

    for (const name of ["clavis_test", "clavis_test_x", longest]) {
      expect(() => derivedTestDatabaseName(name, suffix), name).toThrow(
        /^"__x{15}" adds 17 bytes to a test database's name, at most 16:/,
      );
    }
  });
});

describe("assertTestDatabaseName", () => {
  it("accepts a test database and one a suite derives from it, up to Postgres's 63 bytes", () => {
    const longest = `clavis_test_${"x".repeat(TEST_DATABASE_NAME_MAX_BYTES - 12)}`;

    for (const name of ["clavis_test", "clavis_test_x", `${longest}__migrate_script`]) {
      expect(() => assertTestDatabaseName(name), name).not.toThrow();
    }
  });

  it("refuses every other database", () => {
    for (const name of [
      "clavis",
      "postgres",
      "template1",
      "clavis_testing",
      "clavis_test_x;drop",
      `clavis_test_${"x".repeat(52)}`,
    ]) {
      expect(() => assertTestDatabaseName(name), name).toThrow(/is not a test database/);
    }
  });
});

describe("testRepoCacheDir", () => {
  it("keeps clavis_test's cache and gives every other test database its own", () => {
    expect(testRepoCacheDir("clavis_test")).toBe(join(tmpdir(), "clavis-test-repo-cache"));
    expect(testRepoCacheDir("clavis_test_plan_8_v1_fixes")).toBe(
      join(tmpdir(), "clavis-test-repo-cache-plan_8_v1_fixes"),
    );
  });
});

describe("readGitHead", () => {
  let dir: string;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });

  beforeAll(() => {
    ({ dir } = createRepoWithHistory([{ "README.md": "# head\n" }]));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("reads the branch and the top-level folder, then a detached HEAD", () => {
    const onMain = readGitHead(dir);
    expect(onMain.branch).toBe("main");
    expect(basename(onMain.topLevel)).toBe(basename(dir));

    git("switch", "--quiet", "--create", "feature/Head-Check");
    expect(readGitHead(dir).branch).toBe("feature/Head-Check");
    expect(testDatabaseName({}, () => readGitHead(dir))).toBe("clavis_test_feature_head_check");

    git("switch", "--quiet", "--detach");
    expect(readGitHead(dir).branch).toBeNull();
    const folderSlug = basename(dir)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_");
    expect(testDatabaseName({}, () => readGitHead(dir))).toBe(`clavis_test_${folderSlug}`);
  });
});
