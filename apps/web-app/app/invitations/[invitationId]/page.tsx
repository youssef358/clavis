import { invitationReview } from "@clavis/shared";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { InvitationReviewForm } from "@/components/invitations/invitations";
import { apiGet } from "@/lib/api/server";
import { accountInvitationApiPath, invitationPath, invitationsPagePath } from "@/lib/members";
import { getAccount } from "@/lib/organizations";
import { requireSession } from "@/lib/session";
import { suggestedRepository, withSuggestion, workspacePath } from "@/lib/workspace";

export const metadata: Metadata = { title: "Invitation · Clavis" };

/**
 * One invitation open to the account, reviewed before it is accepted: what accepting does to
 * the account's current Organization (discarded when empty, deleted with its name typed when it
 * holds content, left when it has other members, refused for its last admin), then Accept. An
 * invitation that is not the account's, or has expired, is not found. The repository the reader
 * asked to add (`?add=`) is kept for the Workspace they go to.
 */
export default async function InvitationPage({
  params,
  searchParams,
}: PageProps<"/invitations/[invitationId]">) {
  const { invitationId } = await params;
  const suggested = suggestedRepository((await searchParams).add);
  await requireSession(invitationPath(invitationId, suggested));
  const [review, { organization }] = await Promise.all([
    apiGet(accountInvitationApiPath(invitationId), invitationReview, { session: true }),
    getAccount(),
  ]);
  if (!review) notFound();

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-10 md:px-6">
      <h1 className="text-3xl wrap-anywhere">Join {review.invitation.organizationName}</h1>
      <InvitationReviewForm
        review={review}
        backHref={
          organization ? withSuggestion(workspacePath(), suggested) : invitationsPagePath(suggested)
        }
        suggested={suggested}
      />
    </div>
  );
}
