import type { OrgRole } from "@clavis/shared";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import { account } from "../../src/db/auth-schema.js";
import { createDb, type Db } from "../../src/db/client.js";
import {
  assertTestDatabaseName,
  databaseNameOf,
  testDatabase,
  withDatabase,
} from "./test-db-name.js";

/** This worktree's test database (test-db-name.ts); test/setup-env.ts has set both URLs. */
const database = testDatabase();
export const TEST_URL = database.appUrl;
const TEST_MIGRATIONS_URL = database.ownerUrl;

/** apps/api-service, where drizzle-kit finds drizzle.config.ts. */
const API_ROOT = fileURLToPath(new URL("../..", import.meta.url));

/**
 * An app_user connection to this worktree's test database, which test/global-setup.ts created,
 * granted and migrated before the first file ran.
 */
export function setupTestDb(): { db: Db; close: () => Promise<void> } {
  return createDb(TEST_URL);
}

/** One owner connection, with Postgres's NOTICEs ("… already exists, skipping") left out. */
function ownerConnection(url: string): postgres.Sql {
  return postgres(url, { max: 1, onnotice: () => undefined });
}

/**
 * Creates the test database `ownerUrl` names when it is missing, connected to the server's
 * `postgres` database as the owner. Answers whether it created it. A create that fails because a
 * concurrent run created the database first counts as found: Postgres says 42P04
 * duplicate_database, or 23505 unique_violation when both creates passed its name check at once.
 */
export async function createTestDatabase(ownerUrl: string): Promise<boolean> {
  const name = databaseNameOf(ownerUrl);
  assertTestDatabaseName(name);
  const server = ownerConnection(withDatabase(ownerUrl, "postgres"));
  const present = async (): Promise<boolean> => {
    const [row] = await server<{ present: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = ${name}) AS present
    `;
    return row?.present === true;
  };
  try {
    if (await present()) return false;
    try {
      await server`CREATE DATABASE ${server(name)}`;
      return true;
    } catch (error) {
      if (await present()) return false;
      throw error;
    }
  } finally {
    await server.end({ timeout: 5 });
  }
}

/**
 * Grants app_user what infra/postgres-init/01-init.sql grants on clavis and clavis_test. Run as
 * the owner, the role migrations run as: ALTER DEFAULT PRIVILEGES covers only the tables that
 * role creates afterwards, so it runs before the first migration. Both statements are idempotent.
 */
export async function grantAppUser(ownerUrl: string): Promise<void> {
  assertTestDatabaseName(databaseNameOf(ownerUrl));
  const owner = ownerConnection(ownerUrl);
  try {
    await owner`GRANT USAGE ON SCHEMA public TO app_user`;
    await owner`
      ALTER DEFAULT PRIVILEGES IN SCHEMA public
      GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user
    `;
  } finally {
    await owner.end({ timeout: 5 });
  }
}

/** Applies the pending migrations with drizzle-kit, as the owner, as CI's db:migrate does. */
export function migrateTestDatabase(ownerUrl: string): void {
  assertTestDatabaseName(databaseNameOf(ownerUrl));
  execSync("pnpm exec drizzle-kit migrate", {
    cwd: API_ROOT,
    env: { ...process.env, DATABASE_URL_MIGRATIONS: ownerUrl },
    stdio: "inherit",
  });
}

/**
 * Makes the test database `ownerUrl` names ready: created when missing, app_user's grants, every
 * migration. Idempotent. Answers whether it created the database.
 */
export async function prepareTestDatabase(ownerUrl: string): Promise<boolean> {
  const created = await createTestDatabase(ownerUrl);
  await grantAppUser(ownerUrl);
  migrateTestDatabase(ownerUrl);
  return created;
}

/**
 * Drops the test database `ownerUrl` names, and the databases a suite derives from it
 * (`<name>__<suffix>`; no derived name contains `__`, so they are never another worktree's).
 * Refuses anything that is not a test database's name, `clavis` above all. Answers the names
 * dropped, none when nothing existed.
 */
export async function dropTestDatabase(ownerUrl: string): Promise<string[]> {
  const name = databaseNameOf(ownerUrl);
  assertTestDatabaseName(name);
  const server = ownerConnection(withDatabase(ownerUrl, "postgres"));
  try {
    const rows = await server<{ datname: string }[]>`
      SELECT datname FROM pg_database
      WHERE datname = ${name} OR starts_with(datname, ${`${name}__`})
      ORDER BY datname
    `;
    for (const { datname } of rows) {
      await server`DROP DATABASE IF EXISTS ${server(datname)} WITH (FORCE)`;
    }
    return rows.map((row) => row.datname);
  } finally {
    await server.end({ timeout: 5 });
  }
}

/** Whether `error` is Postgres refusing the connection: nothing listens at the URL's port. */
export function refusedConnection(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "ECONNREFUSED") return true;
  // Node tries every address of `localhost` (::1, 127.0.0.1) and reports one error for each.
  return (
    error instanceof AggregateError &&
    error.errors.length > 0 &&
    error.errors.every((inner) => (inner as { code?: unknown } | null)?.code === "ECONNREFUSED")
  );
}

/**
 * Truncates every domain table (as owner, bypassing RLS) so the suite is
 * idempotent across repeated local runs: fixed-count assertions (e.g.
 * toHaveLength(1)) would otherwise fail on a second run against leftover rows.
 */
export async function resetTestDb(): Promise<void> {
  const { db, close } = createDb(TEST_MIGRATIONS_URL);
  try {
    await db.execute(sql`
      TRUNCATE TABLE
        repos, workspace_repos, wiki_revisions, wiki_pages, revision_artifacts,
        chat_sessions, chat_messages, org_llm_configs, notifications,
        github_installations,
        generation_runs,
        org_invitations,
        invitation, member, organization, account, session, verification, "user"
      CASCADE
    `);
  } finally {
    await close();
  }
}

/**
 * Seeds organizations as owner so domain rows can satisfy the org_id FK. Any
 * suite inserting org-scoped rows must call this after resetTestDb().
 */
export async function seedOrganizations(orgIds: string[]): Promise<void> {
  const { db, close } = createDb(TEST_MIGRATIONS_URL);
  try {
    for (const orgId of orgIds) {
      await db.execute(sql`
        INSERT INTO organization (id, name, slug, created_at)
        VALUES (${orgId}, ${orgId}, ${orgId}, now())
        ON CONFLICT (id) DO NOTHING
      `);
    }
  } finally {
    await close();
  }
}

/**
 * Seeds a user and, optionally, its membership, as an admin. An account belongs to one
 * Organization (member_user_uq): name at most one. Owner connection: no RLS.
 */
export async function seedUser(userId: string, orgIds: string[] = []): Promise<void> {
  const { db, close } = createDb(TEST_MIGRATIONS_URL);
  try {
    await db.execute(sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
      VALUES (${userId}, ${userId}, ${userId + "@example.test"}, false, now(), now())
      ON CONFLICT (id) DO NOTHING
    `);
    for (const orgId of orgIds) {
      await db.execute(sql`
        INSERT INTO member (id, organization_id, user_id, role, created_at)
        VALUES (${userId + ":" + orgId}, ${orgId}, ${userId}, 'admin', now())
        ON CONFLICT (id) DO NOTHING
      `);
    }
  } finally {
    await close();
  }
}

/**
 * Seeds (or replaces) a user's GitHub account row as Better Auth stores one at sign-in: the
 * login App's token, its expiry, its refresh token and the scopes sign-in asked for. Written
 * through drizzle's own column mapping, as Better Auth's adapter writes it, so a timestamp
 * reads back as the same instant. Owner connection: no RLS.
 */
export async function seedGithubAccount(
  userId: string,
  tokens: { accessToken: string; accessTokenExpiresAt: Date | null; refreshToken: string | null },
): Promise<void> {
  const { db, close } = createDb(TEST_MIGRATIONS_URL);
  try {
    const fields = {
      issuer: "https://github.com",
      accountId: `gh-${userId}`,
      providerId: "github",
      userId,
      accessToken: tokens.accessToken,
      accessTokenExpiresAt: tokens.accessTokenExpiresAt,
      refreshToken: tokens.refreshToken,
      // GitHub's refresh token expiry is not what these tests read: six months on.
      refreshTokenExpiresAt: tokens.refreshToken === null ? null : new Date(Date.now() + 1.5e10),
      scope: "read:user,user:email",
      updatedAt: new Date(),
    };
    await db
      .insert(account)
      .values({ id: `${userId}:github`, ...fields })
      .onConflictDoUpdate({ target: account.id, set: fields });
  } finally {
    await close();
  }
}

/**
 * Like seedUser, with an explicit role ("admin" or "member", member_role_ck).
 * Seeding the same user and org again replaces the role, so a test can demote
 * seedUser's admin.
 */
export async function seedMember(userId: string, orgId: string, role: OrgRole): Promise<void> {
  await seedUser(userId);
  const { db, close } = createDb(TEST_MIGRATIONS_URL);
  try {
    await db.execute(sql`
      INSERT INTO member (id, organization_id, user_id, role, created_at)
      VALUES (${userId + ":" + orgId}, ${orgId}, ${userId}, ${role}, now())
      ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role
    `);
  } finally {
    await close();
  }
}

/**
 * Links a user to a GitHub account by GitHub's numeric id, as Better Auth's account row holds
 * it after a sign-in (no token: these users never call GitHub). Owner connection: no RLS.
 */
export async function seedGithubIdentity(userId: string, githubId: string): Promise<void> {
  const { db, close } = createDb(TEST_MIGRATIONS_URL);
  try {
    const fields = {
      issuer: "https://github.com",
      accountId: githubId,
      providerId: "github",
      userId,
      updatedAt: new Date(),
    };
    await db
      .insert(account)
      .values({ id: `${userId}:github`, ...fields })
      .onConflictDoUpdate({ target: account.id, set: fields });
  } finally {
    await close();
  }
}
