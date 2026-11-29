import Link from "next/link";
import { ClavisLockup, ClavisMark } from "@/components/brand/logo";
import { UserMenu } from "@/components/dashboard/user-menu";
import { ThemeToggle } from "@/components/theme/theme-toggle";
import { Button } from "@/components/ui/button";
import type { WebSession } from "@/lib/session";
import { SiteNav } from "./site-nav";

/**
 * The header of the pages the site frames: the lockup, linking home; the public listing; the
 * theme; and, on the right, the account's menu when `user` is set, else "Sign in" (none when
 * `signInHref` is null: the page is the way in itself, or the reader is signed in). Below `md`
 * the lockup shrinks to the mark, as in the Organization's header, so the listing's link fits
 * beside "Sign in" on a phone.
 */
export function SiteHeader({
  signInHref,
  user,
}: {
  signInHref: string | null;
  user?: WebSession["user"];
}) {
  return (
    <header className="border-b bg-background">
      <div className="mx-auto flex h-14 w-full max-w-6xl items-center gap-2 px-4 md:gap-3 md:px-6">
        <Link href="/" aria-label="Clavis" className="flex shrink-0 rounded-sm">
          <ClavisMark className="h-6 text-primary md:hidden" />
          <ClavisLockup className="hidden md:inline-flex" />
        </Link>
        <SiteNav />
        <div className="ml-auto flex items-center gap-1">
          <ThemeToggle />
          {user ? <UserMenu user={user} /> : null}
          {!user && signInHref ? (
            <Button asChild variant="outline">
              <Link href={signInHref}>Sign in</Link>
            </Button>
          ) : null}
        </div>
      </div>
    </header>
  );
}
