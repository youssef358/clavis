import { and, asc, count, countDistinct, eq, gte, inArray, min, sql } from "drizzle-orm";
import { member, organization, user } from "../db/auth-schema.js";
import { setOrgContext, type DbTx } from "../db/client.js";
import {
  chatMessages,
  chatSessions,
  generationRuns,
  githubInstallations,
  notifications,
  orgLlmConfigs,
  wikiRevisions,
  workspaceRepos,
} from "../db/schema.js";
import { countOf, deleteOrgRows } from "./org-deletion.js";

// The one-off reduction of a database from before migration 0017 to one Organization per
// account: for each account in several, the operator names the Organization it keeps
// (scripts/keep-one-organization.ts). It runs before that migration, whose unique index on
// member.user_id refuses to apply until it is done, so nothing here names a table or a column
// 0017 adds: no chat can be shared yet, invitations by GitHub account do not exist, and roles
// are still Better Auth's (`owner`, `admin` and `member`, possibly several in one
// comma-separated string). The script reads (readKeepOne), plans (planKeepOne) and applies
// (applyKeepOne) in one transaction, so what it prints is what commits.

/** An account or an Organization, as the operator reads it. */
export interface Named {
  id: string;
  name: string;
}

/** One member of an Organization, in the order they joined. */
export interface HeldMember {
  userId: string;
  name: string;
  /** The stored role string, as Better Auth wrote it. */
  role: string;
  /** Its chats in the Organization and its notifications there: what its leaving deletes. */
  chats: number;
  notifications: number;
}

/** What deleting an Organization deletes besides its members, read on the schema before 0017. */
export interface KeepOneInventory {
  /** Its Workspace's entries. The repositories themselves, and their public wikis, stay. */
  repositories: number;
  /** Repositories with a wiki of this Organization's own (a private one), in any state. */
  privateWikis: number;
  chats: number;
  llmConfiguration: boolean;
  /** The GitHub accounts its GitHub App installations are on, by login. */
  githubAccounts: string[];
  generationRuns: number;
  notifications: number;
}

/** An Organization an account in several belongs to, as the operator chooses among them. */
export interface HeldOrganization extends Named {
  /** Who belongs to it, the member who joined first first. */
  members: HeldMember[];
  inventory: KeepOneInventory;
  /**
   * When its earliest Generation still running started, or null when none is: a run row
   * `running` that the run timeout has not ended. Deleting the Organization would race it.
   */
  runningSince: Date | null;
}

/** An account that belongs to several Organizations, and each of them, by name. */
export interface SeveralMemberships extends Named {
  organizations: HeldOrganization[];
}

/** An account's membership rows in one Organization, when there are several. */
export interface DuplicateMembership {
  account: Named;
  organization: Named;
  /** The rows' ids, the earliest first. */
  memberIds: string[];
}

/** An Organization's members and their roles: migration 0017 needs an owner or admin in each. */
export interface OrganizationRoles extends Named {
  members: Array<{ userId: string; role: string }>;
}

/** What the reduction plans from, read in its transaction. */
export interface KeepOneFound {
  /** Every account in several Organizations, by id. */
  accounts: SeveralMemberships[];
  /** Every account named twice in one Organization, which migration 0017's unique index refuses. */
  duplicates: DuplicateMembership[];
  /** Every Organization that has members, by name. */
  organizations: OrganizationRoles[];
}

/** What the reduction does to one Organization an account does not keep. */
export type Drop =
  | {
      /** Others stay: the account leaves. */
      action: "leave";
      account: Named;
      organization: Named;
      /** The account's chats and notifications there, which go with it. */
      chats: number;
      notifications: number;
      /**
       * The member who becomes the Organization's owner because the account that leaves was its
       * only owner or admin: every Organization keeps an admin. Owner is the role before
       * migration 0017, which rewrites it to admin.
       */
      promote?: Named;
    }
  | {
      /** The account is its last member: the Organization is deleted. */
      action: "delete";
      account: Named;
      organization: Named;
      /** What goes with it, once the drops before this one are done. */
      inventory: KeepOneInventory;
    };

/** One account's choice, and what it does to the Organizations it does not keep. */
export interface KeepOneChoice {
  account: Named;
  keeps: Named;
  drops: Drop[];
}

/** A plan that can be applied. */
export interface KeepOneReady {
  ok: true;
  /** One for each account in several Organizations, in the order the drops are applied. */
  choices: KeepOneChoice[];
  /** The Organizations left with members but no owner or admin, which migration 0017 refuses. */
  headless: Named[];
}

export type KeepOnePlan = KeepOneReady | { ok: false; problems: string[] };

/** How an account or an Organization is named to the operator: "Ada (user_ada)". */
function named(one: Named): string {
  return `${one.name} (${one.id})`;
}

/** A count with its noun, singular for one: "1 chat", "2 chats". */
function counted(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function byName(a: Named, b: Named): number {
  return compare(a.name, b.name) || compare(a.id, b.id);
}

/** Whether a stored role string names an owner or an admin: a comma-separated list, trimmed. */
export function isAdminRole(role: string): boolean {
  return role.split(",").some((part) => ["owner", "admin"].includes(part.trim()));
}

/**
 * The operator's `--keep <userId>=<orgId>` values, as a map from each account to the
 * Organization it keeps. A value of another form, or a second one for an account, is a problem:
 * a sentence for the operator.
 */
export function parseKeep(values: readonly string[]): {
  keep: Map<string, string>;
  problems: string[];
} {
  const keep = new Map<string, string>();
  const problems: string[] = [];
  for (const value of values) {
    const match = /^([^=\s]+)=([^=\s]+)$/.exec(value);
    if (match === null) {
      problems.push(`--keep ${value}: expected <userId>=<orgId>, as in --keep user_1=org_1.`);
      continue;
    }
    const userId = match[1]!;
    const orgId = match[2]!;
    const earlier = keep.get(userId);
    if (earlier !== undefined) {
      problems.push(
        `--keep names ${userId} twice (${earlier} and ${orgId}): an account keeps one Organization.`,
      );
      continue;
    }
    keep.set(userId, orgId);
  }
  return { keep, problems };
}

/** An Organization's members as the member table names them, the member who joined first first. */
type MemberList = Named & { members: Array<Pick<HeldMember, "userId" | "name" | "role">> };

/**
 * Locks the member table against every change until the caller's transaction ends (reads go
 * on), then reads what the plan needs: every membership, and what each Organization an account
 * in several belongs to holds. The plan is applied in the same transaction, so no membership
 * changes between this read and the commit. The org context is left set to the last
 * Organization read.
 *
 * A Generation counts as running while its run row is `running` and younger than
 * `runTimedOutAfterMs` (the caller passes RUN_TIMED_OUT_AFTER_MS, src/generation/runs.ts): an
 * older one belongs to an execution Temporal's timeout has ended, which nothing will finish.
 */
export async function readKeepOne(
  tx: DbTx,
  options: { runTimedOutAfterMs: number },
): Promise<KeepOneFound> {
  await tx.execute(sql`LOCK TABLE ${member} IN EXCLUSIVE MODE`);
  const rows = await tx
    .select({
      memberId: member.id,
      userId: member.userId,
      userName: user.name,
      orgId: organization.id,
      orgName: organization.name,
      role: member.role,
    })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .orderBy(asc(member.createdAt), asc(member.id));

  const organizations = new Map<string, MemberList>();
  const pairs = new Map<string, DuplicateMembership>();
  const accounts = new Map<string, Named & { orgIds: string[] }>();
  for (const row of rows) {
    const org = organizations.get(row.orgId) ?? { id: row.orgId, name: row.orgName, members: [] };
    organizations.set(row.orgId, org);
    const key = JSON.stringify([row.userId, row.orgId]);
    const pair = pairs.get(key);
    if (pair !== undefined) {
      pair.memberIds.push(row.memberId);
      continue;
    }
    pairs.set(key, {
      account: { id: row.userId, name: row.userName },
      organization: { id: row.orgId, name: row.orgName },
      memberIds: [row.memberId],
    });
    org.members.push({ userId: row.userId, name: row.userName, role: row.role });
    const account = accounts.get(row.userId) ?? { id: row.userId, name: row.userName, orgIds: [] };
    accounts.set(row.userId, account);
    account.orgIds.push(row.orgId);
  }

  const several = [...accounts.values()]
    .filter((account) => account.orgIds.length > 1)
    .sort((a, b) => compare(a.id, b.id));
  const held = new Map<string, HeldOrganization>();
  for (const account of several) {
    for (const orgId of account.orgIds) {
      if (held.has(orgId)) continue;
      held.set(
        orgId,
        await describeHeld(tx, organizations.get(orgId)!, options.runTimedOutAfterMs),
      );
    }
  }
  return {
    accounts: several.map((account) => ({
      id: account.id,
      name: account.name,
      organizations: account.orgIds.map((orgId) => held.get(orgId)!).sort(byName),
    })),
    duplicates: [...pairs.values()]
      .filter((pair) => pair.memberIds.length > 1)
      .sort(
        (a, b) => compare(a.account.id, b.account.id) || byName(a.organization, b.organization),
      ),
    organizations: [...organizations.values()].sort(byName).map((org) => ({
      id: org.id,
      name: org.name,
      members: org.members.map(({ userId, role }) => ({ userId, role })),
    })),
  };
}

/** What an Organization holds, read under its org context, which this sets. */
async function describeHeld(
  tx: DbTx,
  org: MemberList,
  runTimedOutAfterMs: number,
): Promise<HeldOrganization> {
  await setOrgContext(tx, org.id);
  const repositories = await countOf(
    tx.select({ value: count() }).from(workspaceRepos).where(eq(workspaceRepos.orgId, org.id)),
  );
  const privateWikis = await countOf(
    tx
      .select({ value: countDistinct(wikiRevisions.repoId) })
      .from(wikiRevisions)
      .where(eq(wikiRevisions.orgId, org.id)),
  );
  const chats = await tx
    .select({ userId: chatSessions.userId, value: count() })
    .from(chatSessions)
    .where(eq(chatSessions.orgId, org.id))
    .groupBy(chatSessions.userId);
  const notices = await tx
    .select({ userId: notifications.userId, value: count() })
    .from(notifications)
    .where(eq(notifications.orgId, org.id))
    .groupBy(notifications.userId);
  const llm = await tx
    .select({ orgId: orgLlmConfigs.orgId })
    .from(orgLlmConfigs)
    .where(eq(orgLlmConfigs.orgId, org.id));
  const installations = await tx
    .select({ login: githubInstallations.accountLogin })
    .from(githubInstallations)
    .where(eq(githubInstallations.orgId, org.id))
    .orderBy(asc(githubInstallations.accountLogin));
  const runs = await countOf(
    tx.select({ value: count() }).from(generationRuns).where(eq(generationRuns.orgId, org.id)),
  );
  const timedOutAfter = sql`make_interval(secs => ${runTimedOutAfterMs / 1000}::double precision)`;
  const [running] = await tx
    .select({ since: min(generationRuns.createdAt) })
    .from(generationRuns)
    .where(
      and(
        eq(generationRuns.orgId, org.id),
        eq(generationRuns.status, "running"),
        gte(generationRuns.createdAt, sql`now() - ${timedOutAfter}`),
      ),
    );

  const chatsOf = new Map(chats.map((row) => [row.userId, row.value]));
  const noticesOf = new Map(notices.map((row) => [row.userId, row.value]));
  const sum = (counts: Array<{ value: number }>) => counts.reduce((n, row) => n + row.value, 0);
  return {
    id: org.id,
    name: org.name,
    members: org.members.map((one) => ({
      ...one,
      chats: chatsOf.get(one.userId) ?? 0,
      notifications: noticesOf.get(one.userId) ?? 0,
    })),
    inventory: {
      repositories,
      privateWikis,
      chats: sum(chats),
      llmConfiguration: llm.length > 0,
      githubAccounts: installations.map((row) => row.login),
      generationRuns: runs,
      notifications: sum(notices),
    },
    runningSince: running?.since ?? null,
  };
}

/**
 * What keeping `keep` (an Organization for each account) does. Every account in several
 * Organizations must be given exactly one of its own; each of the others is deleted when the
 * account is its last member, and left otherwise, the member who joined first being made its
 * owner when the account was its only owner or admin. The drops are decided in order, each one
 * seeing the members the earlier ones left, so of two accounts leaving the same Organization the
 * second deletes it. Problems, when any, are each a sentence for the operator, and nothing is
 * done: a `--keep` for an account not in several Organizations or for an Organization not its
 * own, an account without one, a membership row named twice, and the deletion of an
 * Organization with a Generation running.
 */
export function planKeepOne(found: KeepOneFound, keep: ReadonlyMap<string, string>): KeepOnePlan {
  const problems: string[] = [];
  for (const duplicate of found.duplicates) {
    problems.push(
      `${named(duplicate.account)} has ${duplicate.memberIds.length} membership rows in ` +
        `${named(duplicate.organization)} (member ids ${duplicate.memberIds.join(", ")}): ` +
        "delete all but one of them, then run this again.",
    );
  }
  const byId = new Map(found.accounts.map((account) => [account.id, account]));
  const choicesOf = (account: SeveralMemberships) =>
    account.organizations.map((held) => named(held)).join(", ");
  for (const [userId, orgId] of keep) {
    const account = byId.get(userId);
    if (account === undefined) {
      problems.push(
        `--keep ${userId}=${orgId}: ${userId} is not an account that belongs to several ` +
          "Organizations.",
      );
    } else if (!account.organizations.some((held) => held.id === orgId)) {
      problems.push(
        `--keep ${userId}=${orgId}: ${named(account)} does not belong to ${orgId}; it belongs ` +
          `to ${choicesOf(account)}.`,
      );
    }
  }

  const remaining = new Map<string, HeldMember[]>();
  for (const account of found.accounts) {
    for (const held of account.organizations) {
      if (!remaining.has(held.id)) remaining.set(held.id, [...held.members]);
    }
  }
  /** What the leaves so far took from each Organization: its leavers' chats and notifications. */
  const taken = new Map<string, { chats: number; notifications: number }>();
  const choices: KeepOneChoice[] = [];
  for (const account of found.accounts) {
    const keptId = keep.get(account.id);
    const kept = account.organizations.find((held) => held.id === keptId);
    if (kept === undefined) {
      if (keptId === undefined) {
        problems.push(
          `${named(account)} belongs to ${choicesOf(account)}: name the one it keeps with ` +
            `--keep ${account.id}=<orgId>.`,
        );
      }
      continue;
    }
    const who = { id: account.id, name: account.name };
    const drops: Drop[] = [];
    for (const held of account.organizations) {
      if (held.id === kept.id) continue;
      const organization = { id: held.id, name: held.name };
      const members = remaining.get(held.id)!;
      const leaving = members.find((one) => one.userId === account.id);
      const others = members.filter((one) => one.userId !== account.id);
      const before = taken.get(held.id) ?? { chats: 0, notifications: 0 };
      if (others.length === 0) {
        if (held.runningSince !== null) {
          problems.push(
            `${named(held)} has a Generation running since ${held.runningSince.toISOString()}: ` +
              "start the worker, let it end, then stop the services and run this again.",
          );
          continue;
        }
        remaining.set(held.id, []);
        drops.push({
          action: "delete",
          account: who,
          organization,
          inventory: {
            ...held.inventory,
            chats: held.inventory.chats - before.chats,
            notifications: held.inventory.notifications - before.notifications,
          },
        });
        continue;
      }
      const successor =
        leaving !== undefined &&
        isAdminRole(leaving.role) &&
        !others.some((other) => isAdminRole(other.role))
          ? others[0]
          : undefined;
      remaining.set(
        held.id,
        successor
          ? others.map((other) =>
              other.userId === successor.userId ? { ...other, role: "owner" } : other,
            )
          : others,
      );
      const chats = leaving?.chats ?? 0;
      const notices = leaving?.notifications ?? 0;
      taken.set(held.id, {
        chats: before.chats + chats,
        notifications: before.notifications + notices,
      });
      drops.push({
        action: "leave",
        account: who,
        organization,
        chats,
        notifications: notices,
        ...(successor ? { promote: { id: successor.userId, name: successor.name } } : {}),
      });
    }
    choices.push({ account: who, keeps: { id: kept.id, name: kept.name }, drops });
  }
  if (problems.length > 0) return { ok: false, problems };

  const headless = found.organizations
    .filter((org) => {
      const members = remaining.get(org.id) ?? org.members;
      return members.length > 0 && !members.some((one) => isAdminRole(one.role));
    })
    .map((org) => ({ id: org.id, name: org.name }));
  return { ok: true, choices, headless };
}

function describeDrop(drop: Drop): string[] {
  if (drop.action === "leave") {
    const promotion =
      drop.promote === undefined ? "" : `; ${named(drop.promote)} becomes its owner`;
    return [
      `${named(drop.account)} leaves ${named(drop.organization)}: its ` +
        `${counted(drop.chats, "chat")} and ${counted(drop.notifications, "notification")} there ` +
        `are deleted; ${drop.organization.name} keeps its repositories and the other members' ` +
        `chats${promotion}`,
    ];
  }
  const held = drop.inventory;
  const github =
    held.githubAccounts.length === 0
      ? "no GitHub App link"
      : `${counted(held.githubAccounts.length, "GitHub App link")}: ${held.githubAccounts.join(", ")}`;
  return [
    `${named(drop.account)} deletes ${named(drop.organization)}, of which it is the last member, ` +
      "with:",
    `  ${counted(held.repositories, "Workspace entry", "Workspace entries")} (the repositories ` +
      "and their public wikis stay)",
    `  ${counted(held.privateWikis, "private wiki")}`,
    `  ${counted(held.chats, "chat")}`,
    `  ${held.llmConfiguration ? "its LLM Configuration" : "no LLM Configuration"}`,
    `  ${github}`,
    `  ${counted(held.generationRuns, "Generation run")}`,
    `  ${counted(held.notifications, "notification")}`,
    `  ${drop.account.name}'s membership and the Organization's invitations, by cascade`,
  ];
}

/**
 * The plan as the operator reads it: what each account keeps, what goes from each Organization it
 * does not (a deletion lists what goes with it, indented), then each Organization migration 0017
 * would refuse.
 */
export function describeKeepOne(plan: KeepOneReady): string[] {
  const lines: string[] = [];
  for (const choice of plan.choices) {
    lines.push(`${named(choice.account)} keeps ${named(choice.keeps)}`);
    for (const drop of choice.drops) lines.push(...describeDrop(drop));
  }
  for (const org of plan.headless) {
    lines.push(
      `after this, ${named(org)} still has members but no owner or admin, which migration 0017 ` +
        "refuses: make one of its members an owner or admin, then migrate.",
    );
  }
  return lines;
}

/** What the plan changes, counted: "2 Organizations deleted, 1 membership ended". */
export function summarizeKeepOne(plan: KeepOneReady): string {
  const drops = plan.choices.flatMap((choice) => choice.drops);
  const deleted = drops.filter((drop) => drop.action === "delete").length;
  const left = drops.filter((drop) => drop.action === "leave");
  const promoted = left.filter((drop) => drop.promote !== undefined).length;
  return [
    `${counted(deleted, "Organization")} deleted`,
    `${counted(left.length, "membership")} ended`,
    ...(promoted > 0 ? [`${counted(promoted, "member")} made owner`] : []),
  ].join(", ");
}

/**
 * Carries out the plan in the caller's transaction, the one readKeepOne read it in: all of it
 * commits, or none of it. Each drop sets the org context to its Organization first. A deletion
 * goes through the deletion path (deleteOrgRows); leaving deletes the account's chats (with
 * their messages) and notifications there, then its membership: before migration 0017 no chat
 * can be shared, so all of them go. The member a leave promotes becomes an owner.
 */
export async function applyKeepOne(tx: DbTx, plan: KeepOneReady): Promise<void> {
  for (const drop of plan.choices.flatMap((choice) => choice.drops)) {
    const orgId = drop.organization.id;
    const userId = drop.account.id;
    await setOrgContext(tx, orgId);
    if (drop.action === "delete") {
      await deleteOrgRows(tx, orgId);
      continue;
    }
    const sessions = tx
      .select({ id: chatSessions.id })
      .from(chatSessions)
      .where(and(eq(chatSessions.orgId, orgId), eq(chatSessions.userId, userId)));
    await tx
      .delete(chatMessages)
      .where(and(eq(chatMessages.orgId, orgId), inArray(chatMessages.sessionId, sessions)));
    await tx
      .delete(chatSessions)
      .where(and(eq(chatSessions.orgId, orgId), eq(chatSessions.userId, userId)));
    await tx
      .delete(notifications)
      .where(and(eq(notifications.orgId, orgId), eq(notifications.userId, userId)));
    await tx.delete(member).where(and(eq(member.organizationId, orgId), eq(member.userId, userId)));
    if (drop.promote !== undefined) {
      await tx
        .update(member)
        .set({ role: "owner" })
        .where(and(eq(member.organizationId, orgId), eq(member.userId, drop.promote.id)));
    }
  }
}
