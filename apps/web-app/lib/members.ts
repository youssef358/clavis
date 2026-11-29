import type { InvitationForYou, OrgInventory, OrgRole } from "@clavis/shared";
import { formatUtcDay } from "@/lib/utc-time";
import { settingsPath, withSuggestion } from "@/lib/workspace";

// An Organization's members, the invitations around it, its own routes (rename, leave, delete)
// and the words of what a deletion removes, as the web-app names and reaches them.
// api-service owns every rule; these are words and addresses.

/** The invitations open to the signed-in account: where someone new answers them. */
export const INVITATIONS_PATH = "/invitations";

/** The invitations page, carrying the repository the reader asked to add (`?add=`), if any. */
export function invitationsPagePath(suggested = ""): string {
  return withSuggestion(INVITATIONS_PATH, suggested);
}

/** One invitation open to the account: what accepting it does, then Accept. */
export function invitationPath(invitationId: string, suggested = ""): string {
  return withSuggestion(`${INVITATIONS_PATH}/${encodeURIComponent(invitationId)}`, suggested);
}

/** GET what accepting an invitation would do; POST `<this>/accept` or `<this>/decline`. */
export function accountInvitationApiPath(invitationId: string): string {
  return `/api/account/invitations/${encodeURIComponent(invitationId)}`;
}

/** "Charles Babbage invited you to join Acme as a member." */
export function invitationText(invitation: InvitationForYou): string {
  const role = invitation.role === "admin" ? "an admin" : "a member";
  return `${invitation.inviterName} invited you to join ${invitation.organizationName} as ${role}.`;
}

/** "Expires 28 Nov 2026." */
export function expiryText(invitation: Pick<InvitationForYou, "expiresAt">): string {
  return `Expires ${formatUtcDay(invitation.expiresAt)}.`;
}

/** The words for a role, in sentence case. */
export const ROLE_NAMES: Record<OrgRole, string> = { admin: "Admin", member: "Member" };

/** GET the members, and for an admin the pending invitations. */
export function membersApiPath(orgId: string): string {
  return `/api/orgs/${encodeURIComponent(orgId)}/members`;
}

/** PATCH a member's role; DELETE to remove them. */
export function memberApiPath(orgId: string, userId: string): string {
  return `${membersApiPath(orgId)}/${encodeURIComponent(userId)}`;
}

/** POST an invitation; DELETE `<this>/<id>` to cancel one. */
export function invitationsApiPath(orgId: string): string {
  return `/api/orgs/${encodeURIComponent(orgId)}/invitations`;
}

/** DELETE to cancel one pending invitation. */
export function invitationApiPath(orgId: string, invitationId: string): string {
  return `${invitationsApiPath(orgId)}/${encodeURIComponent(invitationId)}`;
}

/** PATCH the Organization's name; DELETE it, its name typed as confirmation. */
export function organizationApiPath(orgId: string): string {
  return `/api/orgs/${encodeURIComponent(orgId)}`;
}

/** GET what deleting the Organization deletes. */
export function deletionApiPath(orgId: string): string {
  return `${organizationApiPath(orgId)}/deletion`;
}

/** POST: the reader leaves the Organization. */
export function leaveApiPath(orgId: string): string {
  return `${organizationApiPath(orgId)}/leave`;
}

/** Settings › Members. */
export function membersPath(): string {
  return `${settingsPath()}/members`;
}

/** Settings › Organization. */
export function organizationSettingsPath(): string {
  return `${settingsPath()}/organization`;
}

/** Two letters for a name's tile: the first letters of its first two words, else its first two. */
export function initialsOf(name: string): string {
  const words = name
    .trim()
    .split(/[\s._-]+/)
    .filter(Boolean);
  const letters =
    words.length >= 2
      ? [Array.from(words[0]!)[0], Array.from(words[1]!)[0]]
      : Array.from(words[0] ?? "?").slice(0, 2);
  return letters.join("").toUpperCase();
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** What deleting an Organization deletes, one line each, leaving out what it holds none of. */
export function inventoryLines(inventory: OrgInventory): string[] {
  const lines: string[] = [];
  if (inventory.repositories > 0) {
    lines.push(
      `${count(inventory.repositories, "repository", "repositories")} in its Workspace (their public wikis stay)`,
    );
  }
  if (inventory.privateWikis > 0) {
    lines.push(count(inventory.privateWikis, "private wiki", "private wikis"));
  }
  if (inventory.chats > 0) lines.push(count(inventory.chats, "chat", "chats"));
  if (inventory.llmConfiguration) lines.push("Its LLM Configuration");
  for (const login of inventory.githubAccounts) {
    lines.push(`The GitHub App's link to ${login}`);
  }
  if (inventory.generationRuns > 0) {
    lines.push(
      `The record of ${count(inventory.generationRuns, "Generation Run", "Generation Runs")}`,
    );
  }
  if (inventory.notifications > 0) {
    lines.push(count(inventory.notifications, "notification", "notifications"));
  }
  if (inventory.pendingInvitations > 0) {
    lines.push(count(inventory.pendingInvitations, "pending invitation", "pending invitations"));
  }
  if (lines.length === 0) lines.push("Nothing but the Organization itself");
  return lines;
}
