import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The test database of the main checkout (on `main` or `master`) and of CI. */
const MAIN_TEST_DATABASE = "clavis_test";

/**
 * A test database's name: `clavis_test`, or `clavis_test_` and lower-case letters, digits and
 * underscores. Whatever creates, grants, migrates, truncates or drops a test database checks it
 * first, so no test ever reaches `clavis` or any other database.
 */
const TEST_DATABASE_PATTERN = /^clavis_test(_[a-z0-9_]+)?$/;

/** Postgres's identifier limit: it cuts a longer name silently. */
const POSTGRES_NAME_MAX_BYTES = 63;

/**
 * The most `__<suffix>` adds to the worktree's test database name when a suite derives a database
 * of its own from it (derivedTestDatabaseName). `__migrate_script` takes all 16.
 */
export const DERIVED_SUFFIX_MAX_BYTES = 16;

/**
 * A worktree's test database is at most 47 bytes: Postgres's 63 less DERIVED_SUFFIX_MAX_BYTES, so
 * every database a suite derives from it fits Postgres's limit, on any branch.
 */
export const TEST_DATABASE_NAME_MAX_BYTES = POSTGRES_NAME_MAX_BYTES - DERIVED_SUFFIX_MAX_BYTES;

/** What a test database's name must be, as the errors say it. */
const RULE =
  "a test database is clavis_test or clavis_test_<lower-case letters, digits, _>, " +
  `at most ${TEST_DATABASE_NAME_MAX_BYTES} bytes`;

/** How many hex characters of a SHA-256 end a name that is cut to fit, or that has no slug. */
const HASH_LENGTH = 8;

/** apps/api-service, where git reads the checkout's HEAD. */
const API_ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** The checkout's HEAD: its branch (null when HEAD is detached) and its top-level folder. */
export interface GitHead {
  branch: string | null;
  topLevel: string;
}

/** This worktree's test database, and how to reach it as app_user and as its owner. */
export interface TestDatabase {
  name: string;
  appUrl: string;
  ownerUrl: string;
}

/** Whether `name` matches TEST_DATABASE_PATTERN within `maxBytes`, by default a worktree's limit. */
export function isTestDatabaseName(
  name: string,
  maxBytes: number = TEST_DATABASE_NAME_MAX_BYTES,
): boolean {
  return TEST_DATABASE_PATTERN.test(name) && Buffer.byteLength(name) <= maxBytes;
}

/**
 * Throws unless `name` is a test database, a worktree's or one a suite derives from it: the
 * pattern, within Postgres's 63 bytes. Nothing here creates, grants, migrates or drops any other.
 */
export function assertTestDatabaseName(name: string): void {
  if (!isTestDatabaseName(name, POSTGRES_NAME_MAX_BYTES)) {
    throw new Error(`${JSON.stringify(name)} is not a test database: ${RULE}`);
  }
}

/**
 * A database of a suite's own, derived from the worktree's test database `name`:
 * `<name>__<suffix>`, which dropTestDatabase drops with it. Throws when `__<suffix>` is longer
 * than DERIVED_SUFFIX_MAX_BYTES whatever `name`'s length, so a suffix too long for the longest
 * worktree name fails on every branch, not only on a branch with a long name.
 */
export function derivedTestDatabaseName(name: string, suffix: string): string {
  const added = Buffer.byteLength(`__${suffix}`);
  if (added > DERIVED_SUFFIX_MAX_BYTES) {
    throw new Error(
      `"__${suffix}" adds ${added} bytes to a test database's name, at most ` +
        `${DERIVED_SUFFIX_MAX_BYTES}: a worktree's name of ${TEST_DATABASE_NAME_MAX_BYTES} bytes ` +
        `and it must fit Postgres's ${POSTGRES_NAME_MAX_BYTES}`,
    );
  }
  const derived = `${name}__${suffix}`;
  assertTestDatabaseName(derived);
  return derived;
}

/** Reads the checkout's HEAD with one git call, run in `cwd`. */
export function readGitHead(cwd: string = API_ROOT): GitHead {
  const output = execFileSync("git", ["rev-parse", "--show-toplevel", "--abbrev-ref", "HEAD"], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const [topLevel = "", ref = ""] = output.trim().split(/\r?\n/);
  return { branch: ref === "HEAD" ? null : ref, topLevel };
}

/**
 * The test database this checkout's tests use. `CLAVIS_TEST_DB` when it is set (it must be a test
 * database's name); else `clavis_test` on `main` or `master`; else `clavis_test_<slug>`, the slug
 * being the branch's name, or in a detached HEAD the worktree's top-level folder name, lower-cased,
 * every run of characters outside [a-z0-9] turned into one `_`, trimmed of `_`, and cut with a
 * hash of the whole name when it is too long (or replaced by that hash when nothing is left).
 */
export function testDatabaseName(
  env: NodeJS.ProcessEnv = process.env,
  head: () => GitHead = () => readGitHead(),
): string {
  const chosen = env.CLAVIS_TEST_DB;
  if (chosen !== undefined) {
    if (!isTestDatabaseName(chosen)) {
      throw new Error(`CLAVIS_TEST_DB is ${JSON.stringify(chosen)}: ${RULE}`);
    }
    return chosen;
  }
  const { branch, topLevel } = head();
  if (branch === "main" || branch === "master") return MAIN_TEST_DATABASE;
  return `${MAIN_TEST_DATABASE}_${fittedSlug(branch ?? basename(topLevel))}`;
}

/** `label` as a slug that fits after `clavis_test_` within TEST_DATABASE_NAME_MAX_BYTES. */
function fittedSlug(label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const room = TEST_DATABASE_NAME_MAX_BYTES - `${MAIN_TEST_DATABASE}_`.length;
  if (slug !== "" && slug.length <= room) return slug;
  const hash = createHash("sha256").update(label).digest("hex").slice(0, HASH_LENGTH);
  const kept = slug.slice(0, room - HASH_LENGTH - 1).replace(/_+$/, "");
  return kept === "" ? hash : `${kept}_${hash}`;
}

/**
 * This worktree's test database. The URLs in the environment win (CI sets both, to clavis_test);
 * a missing one is built from testDatabaseName(), so git runs only when one is missing. Both
 * must name the same test database.
 */
export function testDatabase(
  env: NodeJS.ProcessEnv = process.env,
  head: () => GitHead = () => readGitHead(),
): TestDatabase {
  let derived: string | undefined;
  const name = (): string => (derived ??= testDatabaseName(env, head));
  const ownerUrl =
    env.DATABASE_URL_TEST_MIGRATIONS ?? `postgres://postgres:postgres@localhost:5432/${name()}`;
  const appUrl = env.DATABASE_URL_TEST ?? `postgres://app_user:app_user@localhost:5432/${name()}`;
  const owner = databaseNameOf(ownerUrl);
  const app = databaseNameOf(appUrl);
  if (app !== owner) {
    throw new Error(
      `DATABASE_URL_TEST names ${JSON.stringify(app)} and DATABASE_URL_TEST_MIGRATIONS ` +
        `${JSON.stringify(owner)}: both must name the same test database`,
    );
  }
  if (!isTestDatabaseName(owner)) {
    throw new Error(`the test URLs name ${JSON.stringify(owner)}: ${RULE}`);
  }
  return { name: owner, appUrl, ownerUrl };
}

/** The database a Postgres URL names. */
export function databaseNameOf(url: string): string {
  return decodeURIComponent(new URL(url).pathname.slice(1));
}

/** The same server, role and password, on another database. */
export function withDatabase(url: string, name: string): string {
  const other = new URL(url);
  other.pathname = `/${name}`;
  return other.toString();
}

/**
 * The test runs' repository cache under the OS temp directory, one per test database, so two
 * worktrees' runs never share one: `clavis-test-repo-cache` for clavis_test, else that name
 * followed by `-` and the database name's slug.
 */
export function testRepoCacheDir(name: string): string {
  const slug = name.slice(MAIN_TEST_DATABASE.length + 1);
  return join(tmpdir(), slug === "" ? "clavis-test-repo-cache" : `clavis-test-repo-cache-${slug}`);
}
