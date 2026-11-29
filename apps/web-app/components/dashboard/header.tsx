import Link from "next/link";
import { ClavisLockup, ClavisMark } from "@/components/brand/logo";
import { ThemeToggle } from "@/components/theme/theme-toggle";
import type { OrganizationContext } from "@/lib/organizations";
import type { WebSession } from "@/lib/session";
import { DashboardNav } from "./dashboard-nav";
import { MobileNav } from "./mobile-nav";
import { NotificationBell } from "./notification-bell";
import { UserMenu } from "./user-menu";

/**
 * The header of every page of the member's Organization (the Workspace, its repositories and the
 * settings) and of a member's public pages (the listing and the public wikis): home, the
 * Organization's name as plain text (an account has one) and its sections, then the theme, the
 * notifications and the user's menu. Below `md` the lockup shrinks to the mark, and the name and
 * the sections move into a menu. A Server Component; the menus are Client Components given plain
 * data. Its height, the row and the rule under it, is --org-header-height (app/globals.css),
 * which a full-height pane subtracts from the window.
 */
export function DashboardHeader({
  organization,
  invitations = [],
  user,
}: {
  organization: OrganizationContext["organization"];
  invitations?: OrganizationContext["invitations"];
  user: WebSession["user"];
}) {
  return (
    <header className="h-(--org-header-height) border-b bg-background">
      <div className="mx-auto flex h-full w-full max-w-6xl items-center gap-2 px-4 md:gap-3 md:px-6">
        <Link href="/" aria-label="Clavis" className="flex shrink-0 rounded-sm">
          <ClavisMark className="h-6 text-primary md:hidden" />
          <ClavisLockup className="hidden md:inline-flex" />
        </Link>
        <span aria-hidden className="hidden text-muted-foreground md:inline">
          /
        </span>
        <span
          className="hidden max-w-56 min-w-0 shrink truncate px-1 text-sm font-medium md:inline"
          title={organization.name}
        >
          <span className="sr-only">Organization: </span>
          {organization.name}
        </span>
        <DashboardNav className="hidden md:flex" />
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <ThemeToggle />
          <NotificationBell orgId={organization.id} invitations={invitations} />
          <UserMenu user={user} />
          <MobileNav organizationName={organization.name} />
        </div>
      </div>
    </header>
  );
}
