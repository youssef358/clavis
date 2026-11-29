import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { InvitationList } from "@/components/invitations/invitations";
import { invitationsPagePath } from "@/lib/members";
import { getAccount } from "@/lib/organizations";
import { requireSession } from "@/lib/session";
import { suggestedRepository, withSuggestion, workspacePath } from "@/lib/workspace";

export const metadata: Metadata = { title: "Invitations · Clavis" };

/**
 * The invitations open to the signed-in account. Someone new sees them at their first sign-in,
 * before any Organization is made for them: accepting one makes them a member; declining every
 * one makes their own (api-service does, at the last decline). Someone with an Organization
 * reviews each before accepting. With none left, the page sends them home. The repository the
 * reader asked to add (`?add=`) is carried to the Workspace they end up in.
 */
export default async function InvitationsPage({ searchParams }: PageProps<"/invitations">) {
  const suggested = suggestedRepository((await searchParams).add);
  await requireSession(invitationsPagePath(suggested));
  const { organization, invitations } = await getAccount();
  if (invitations.length === 0) {
    redirect(organization ? withSuggestion(workspacePath(), suggested) : "/");
  }

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-10 md:px-6">
      <div className="flex flex-col gap-2">
        <h1 className="text-3xl">{organization ? "Invitations" : "You have been invited"}</h1>
        <p className="text-muted-foreground">
          {organization
            ? "Accepting one moves you to its Organization; each says first what that does to yours."
            : "Accept one to join its Organization, or decline them all to start your own."}
        </p>
      </div>
      <InvitationList
        invitations={invitations}
        variant={organization ? "banner" : "first"}
        suggested={suggested}
      />
    </div>
  );
}
