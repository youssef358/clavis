import type { AccountView, OrgRole } from "@clavis/shared";

/**
 * api-service's `GET /api/account` body for a reader of one Organization: what lib/organizations
 * reads on every signed-in page.
 */
export function accountOf(
  organization: { id: string; name: string },
  role: OrgRole = "admin",
  invitations: AccountView["invitations"] = [],
): AccountView {
  return { organization: { id: organization.id, name: organization.name, role }, invitations };
}

/** The same, for an account with no Organization yet: invitations wait for its answer. */
export function invitedAccount(invitations: AccountView["invitations"]): AccountView {
  return { organization: null, invitations };
}

/** An invitation open to the reader, as `/api/account` lists it. */
export const INVITATION: AccountView["invitations"][number] = {
  id: "5f0c2a8e-7d1b-4c3a-9e8f-1a2b3c4d5e6f",
  organizationName: "Acme Widgets Research Laboratory",
  role: "member",
  inviterName: "Charles Babbage",
  expiresAt: "2026-11-28T10:00:00.000Z",
};
