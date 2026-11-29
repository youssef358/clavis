import "server-only";
import { accountView, type AccountOrganization, type AccountView } from "@clavis/shared";
import { redirect } from "next/navigation";
import { cache } from "react";
import { ApiError } from "@/lib/api/errors";
import { apiGet } from "@/lib/api/server";
import { invitationsPagePath } from "@/lib/members";
import { requireSession, type WebSession } from "@/lib/session";

/** GET: the signed-in account's Organization and the invitations open to it. */
const ACCOUNT_API_PATH = "/api/account";

/**
 * The signed-in account as api-service sees it: its one Organization, which api-service
 * creates at the account's first sign-in unless invitations wait for its answer (then null),
 * and the invitations open to it. Memoised per request. Throws an ApiError when the user is
 * signed out or api-service fails.
 */
export const getAccount = cache(async (): Promise<AccountView> => {
  const account = await apiGet(ACCOUNT_API_PATH, accountView, { session: true });
  // apiGet reads a 404 as null: api-service always serves this route.
  if (!account) throw new ApiError(404, "http_404");
  return account;
});

/** What every page of an Organization knows of its reader. */
export interface OrganizationContext {
  session: WebSession;
  /** The reader's one Organization, and their role there. */
  organization: AccountOrganization;
  /** The invitations open to the reader: the bell lists them, the Workspace shows a banner. */
  invitations: AccountView["invitations"];
}

/**
 * For every page of the member's Organization: the session (or a redirect to /sign-in, back to
 * `nextPath`) and the account's one Organization, which the session names. An account with no
 * Organization yet has invitations waiting for its answer, and goes to them: a link an inviter
 * shared is likely its first.
 */
export async function requireMember(nextPath: string): Promise<OrganizationContext> {
  const session = await requireSession(nextPath);
  const { organization, invitations } = await getAccount();
  if (!organization) redirect(invitationsPagePath());
  return { session, organization, invitations };
}
