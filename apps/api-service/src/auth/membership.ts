import { orgRole, type OrgRole } from "@clavis/shared";
import { and, eq } from "drizzle-orm";
import { member } from "../db/auth-schema.js";
import type { Db, Queryable } from "../db/client.js";

/**
 * True when the user belongs to the organization.
 *
 * Lives in the auth module because it reads `member`, which is RLS-free by
 * design and must never be queried from feature code. This runs outside
 * withOrgContext on purpose — it is what establishes the context.
 */
export async function isMember(db: Db, userId: string, orgId: string): Promise<boolean> {
  const rows = await db
    .select({ id: member.id })
    .from(member)
    .where(and(eq(member.organizationId, orgId), eq(member.userId, userId)))
    .limit(1);
  return rows.length > 0;
}

/**
 * Every member of the Organization now, by user id, in a stable order: who is
 * told about a run no member asked for. Read when that run ends, so a member
 * who joined meanwhile is told and one who left is not.
 */
export async function orgMemberIds(db: Db, orgId: string): Promise<string[]> {
  const rows = await db
    .select({ userId: member.userId })
    .from(member)
    .where(eq(member.organizationId, orgId))
    .orderBy(member.userId);
  return rows.map((row) => row.userId);
}

/**
 * The user's role in the organization, or null when they are not a member. An
 * account has one membership (member_user_uq) and one of two roles
 * (member_role_ck), so this is one row's one value.
 */
export async function getMemberRole(
  db: Queryable,
  userId: string,
  orgId: string,
): Promise<OrgRole | null> {
  const rows = await db
    .select({ role: member.role })
    .from(member)
    .where(and(eq(member.organizationId, orgId), eq(member.userId, userId)))
    .limit(1);
  return rows[0] ? orgRole.parse(rows[0].role) : null;
}

/**
 * Whether the role may manage the Organization: invite, change roles, remove,
 * rename and delete it, set its LLM Configuration and install the GitHub App.
 * Admins only.
 */
export function canManageOrg(role: OrgRole | null): boolean {
  return role === "admin";
}
