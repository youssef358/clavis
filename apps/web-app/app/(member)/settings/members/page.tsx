import { memberList } from "@clavis/shared";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { PageHeader } from "@/components/dashboard/page-header";
import { MembersSettings } from "@/components/settings/members-settings";
import { apiGet } from "@/lib/api/server";
import { membersApiPath, membersPath } from "@/lib/members";
import { requireMember } from "@/lib/organizations";

export const metadata: Metadata = { title: "Members · Settings · Clavis" };

/**
 * Settings › Members: who belongs to the Organization; an admin also invites by GitHub
 * username, changes roles, removes members and cancels invitations. api-service decides what
 * the reader may do (`canManage`) and refuses the rest.
 */
export default async function MembersPage() {
  // Next renders the layout and this page in parallel: the page checks membership itself.
  const { organization } = await requireMember(membersPath());
  // The route answers 404 for an Organization api-service does not know.
  const list = await apiGet(membersApiPath(organization.id), memberList, { session: true });
  if (!list) notFound();

  return (
    <div className="flex max-w-3xl flex-col gap-8">
      <PageHeader
        title="Members"
        description={`Who belongs to ${organization.name}. Admins invite, change roles and remove; members read.`}
      />
      <MembersSettings orgId={organization.id} list={list} />
    </div>
  );
}
