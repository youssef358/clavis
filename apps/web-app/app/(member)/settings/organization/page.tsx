import { memberList, orgInventory } from "@clavis/shared";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { PageHeader } from "@/components/dashboard/page-header";
import { OrganizationSettings, type LeaveBlock } from "@/components/settings/organization-settings";
import { ApiError } from "@/lib/api/errors";
import { apiGet } from "@/lib/api/server";
import { deletionApiPath, membersApiPath, organizationSettingsPath } from "@/lib/members";
import { requireMember } from "@/lib/organizations";

export const metadata: Metadata = { title: "Organization · Settings · Clavis" };

/** What deleting deletes; null when the reader is no longer an admin (a 403 or a 404). */
async function deletionInventory(orgId: string) {
  try {
    return await apiGet(deletionApiPath(orgId), orgInventory, { session: true });
  } catch (caught) {
    if (caught instanceof ApiError && caught.code === "forbidden_role") return null;
    throw caught;
  }
}

/**
 * Settings › Organization: its name, which an admin changes; leaving it; and, for an admin,
 * deleting it, after the list of what goes. Whether the reader may leave is read from the
 * member list (the only member deletes instead; the last admin promotes someone first), which
 * api-service enforces anyway.
 */
export default async function OrganizationPage() {
  // Next renders the layout and this page in parallel: the page checks membership itself.
  const { organization } = await requireMember(organizationSettingsPath());
  const admin = organization.role === "admin";
  const [list, inventory] = await Promise.all([
    apiGet(membersApiPath(organization.id), memberList, { session: true }),
    // An admin's alone: a member's answer is 403.
    admin ? deletionInventory(organization.id) : null,
  ]);
  if (!list) notFound();
  const admins = list.members.filter((member) => member.role === "admin").length;
  const leave: LeaveBlock =
    list.members.length === 1 ? "only_member" : admin && admins === 1 ? "last_admin" : null;

  return (
    <div className="flex max-w-3xl flex-col gap-8">
      <PageHeader title="Organization" description={organization.name} />
      <OrganizationSettings organization={organization} leave={leave} inventory={inventory} />
    </div>
  );
}
