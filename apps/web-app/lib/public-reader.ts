import "server-only";
import { cache } from "react";
import { ApiError } from "@/lib/api/errors";
import { getAccount, type OrganizationContext } from "@/lib/organizations";
import { getOptionalSession, type WebSession } from "@/lib/session";

/**
 * Who reads a public page (the listing, a public wiki), which decides its frame and what it
 * offers: a visitor; a member, framed by their Organization's header; or an account with no
 * Organization yet (invitations wait for its answer at its first sign-in).
 */
export type PublicReader =
  | { kind: "visitor" }
  | ({ kind: "member" } & OrganizationContext)
  | { kind: "account"; session: WebSession };

/**
 * The reader of this request, memoised so a layout and its page ask api-service once. A public
 * page must never fail for want of a session: the session is read as `/` reads it, so an API
 * that fails or cannot be reached reads as a visitor; a failure to read the account reads as a
 * visitor too, logged by its code only.
 */
export const getPublicReader = cache(async (): Promise<PublicReader> => {
  const session = await getOptionalSession();
  if (!session) return { kind: "visitor" };
  try {
    const { organization, invitations } = await getAccount();
    return organization
      ? { kind: "member", session, organization, invitations }
      : { kind: "account", session };
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    console.error(`Could not read the reader's account: ${error.code} (${error.status})`);
    return { kind: "visitor" };
  }
});
