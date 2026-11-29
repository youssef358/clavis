import { z } from "zod";

// An Organization and its members: every account belongs to exactly one, as its
// admin or a member. The bodies api-service's Organization routes send and the web-app reads;
// strict, as in api.ts, with dates as ISO 8601 strings in UTC.

const id = z.string().min(1);
const timestamp = z.iso.datetime();

/** The two roles of an Organization: an admin manages it, a member uses it. */
export const ORG_ROLES = ["admin", "member"] as const;

export const orgRole = z.enum(ORG_ROLES);

/**
 * The longest name an Organization takes, once trimmed, in UTF-16 code units, as zod's `max`
 * and an input's `maxLength` count them.
 */
export const ORGANIZATION_NAME_MAX_LENGTH = 100;

/**
 * An Organization's name: trimmed, 1 to ORGANIZATION_NAME_MAX_LENGTH code units, with no control
 * character (a NUL cannot be stored, a newline breaks the headers that show it).
 */
export const organizationName = z
  .string()
  .trim()
  .min(1)
  .max(ORGANIZATION_NAME_MAX_LENGTH)
  .regex(/^[^\p{Cc}]*$/u, "An Organization's name has no control character.");

/**
 * A GitHub username as GitHub allows one: letters, digits and single hyphens, not at either
 * end, at most 39 characters.
 */
export const GITHUB_LOGIN = /^[A-Za-z0-9](?:-?[A-Za-z0-9])*$/;
export const GITHUB_LOGIN_MAX_LENGTH = 39;

export const githubLogin = z.string().trim().max(GITHUB_LOGIN_MAX_LENGTH).regex(GITHUB_LOGIN);

/** How many days an invitation stays open. */
export const INVITATION_DAYS = 7;

/** The account's Organization and its role there. */
export const accountOrganization = z.strictObject({ id, name: z.string().min(1), role: orgRole });

/** An invitation open to the signed-in account. */
export const invitationForYou = z.strictObject({
  id,
  organizationName: z.string().min(1),
  role: orgRole,
  inviterName: z.string(),
  expiresAt: timestamp,
});

/**
 * GET /api/account: the account's Organization (null while invitations wait for its answer at
 * its first sign-in) and the invitations open to it.
 */
export const accountView = z.strictObject({
  organization: accountOrganization.nullable(),
  invitations: z.array(invitationForYou),
});

/** What a flow that moves the account leaves it in: its Organization after. */
export const accountMoved = z.strictObject({ organization: accountOrganization.nullable() });

/** A member, as Settings › Members lists them. */
export const orgMember = z.strictObject({
  userId: id,
  name: z.string(),
  githubLogin: z.string().nullable(),
  role: orgRole,
  joinedAt: timestamp,
  /** The signed-in account itself. */
  you: z.boolean(),
});

/** A pending invitation, as the Organization's admins see it. */
export const pendingInvitation = z.strictObject({
  id,
  githubLogin: z.string().min(1),
  role: orgRole,
  inviterName: z.string(),
  createdAt: timestamp,
  expiresAt: timestamp,
});

/**
 * GET /api/orgs/:orgId/members: the members, the pending invitations (null for a member, who
 * sees the list alone) and whether the reader is an admin.
 */
export const memberList = z.strictObject({
  members: z.array(orgMember),
  invitations: z.array(pendingInvitation).nullable(),
  canManage: z.boolean(),
});

/** POST /api/orgs/:orgId/invitations. */
export const invitationInput = z.strictObject({ githubLogin, role: orgRole });

/** PATCH /api/orgs/:orgId/members/:userId. */
export const memberRoleInput = z.strictObject({ role: orgRole });

/** PATCH /api/orgs/:orgId. */
export const organizationInput = z.strictObject({ name: organizationName });

/** What deleting an Organization deletes (GET /api/orgs/:orgId/deletion). */
export const orgInventory = z.strictObject({
  members: z.int().min(0),
  repositories: z.int().min(0),
  privateWikis: z.int().min(0),
  chats: z.int().min(0),
  llmConfiguration: z.boolean(),
  githubAccounts: z.array(z.string()),
  generationRuns: z.int().min(0),
  notifications: z.int().min(0),
  pendingInvitations: z.int().min(0),
});

/**
 * The confirmation a deletion needs: the Organization's name as typed (DELETE
 * /api/orgs/:orgId, and accepting an invitation that deletes the account's Organization).
 */
export const confirmation = z.strictObject({
  // Room for a typed name wider than a stored one (the whitespace a user may add around it), so
  // that too long a body is refused as one rather than as a mismatch.
  confirm: z
    .string()
    .max(ORGANIZATION_NAME_MAX_LENGTH * 4)
    .optional(),
});

const named = z.strictObject({ id, name: z.string().min(1) });

/** What accepting an invitation does to the account's current Organization. */
export const invitationOutcome = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("join") }),
  z.strictObject({ kind: z.literal("discard"), organization: named }),
  z.strictObject({ kind: z.literal("delete"), organization: named, inventory: orgInventory }),
  z.strictObject({ kind: z.literal("leave"), organization: named }),
  z.strictObject({ kind: z.literal("last_admin"), organization: named }),
]);

/** GET /api/account/invitations/:invitationId. */
export const invitationReview = z.strictObject({
  invitation: invitationForYou,
  outcome: invitationOutcome,
});

/** Whether the name a person typed confirms deleting the Organization that bears `name`. */
export function confirmsName(typed: string | null | undefined, name: string): boolean {
  return typed != null && typed.trim() === name.trim();
}

export type OrgRole = z.infer<typeof orgRole>;
export type AccountOrganization = z.infer<typeof accountOrganization>;
export type OrgMember = z.infer<typeof orgMember>;
export type PendingInvitation = z.infer<typeof pendingInvitation>;
export type MemberList = z.infer<typeof memberList>;
export type OrgInventory = z.infer<typeof orgInventory>;
export type InvitationForYou = z.infer<typeof invitationForYou>;
export type AccountView = z.infer<typeof accountView>;
export type InvitationOutcome = z.infer<typeof invitationOutcome>;
export type InvitationReview = z.infer<typeof invitationReview>;
