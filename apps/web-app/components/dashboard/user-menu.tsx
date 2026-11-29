"use client";

import { LogOutIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { authClient } from "@/lib/auth-client";
import type { WebSession } from "@/lib/session";

/** Up to two initials for the avatar: no image is loaded from GitHub's CDN. */
function initials(name: string): string {
  const letters = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word.charAt(0).toUpperCase());
  return letters.join("") || "?";
}

/** The signed-in user's name and email, and Sign out. */
export function UserMenu({ user }: { user: WebSession["user"] }) {
  const router = useRouter();
  const [failed, setFailed] = useState(false);

  async function signOut() {
    setFailed(false);
    try {
      const { error } = await authClient.signOut();
      if (!error) {
        router.replace("/");
        // Server Components read the session per request: drop what was rendered with it.
        router.refresh();
        return;
      }
    } catch {
      // No answer from the API: still signed in.
    }
    setFailed(true);
  }

  return (
    <div className="relative flex items-center gap-2">
      {failed ? (
        <p
          role="alert"
          className="absolute top-full right-0 z-50 mt-2 w-max max-w-[calc(100vw-2rem)] rounded-md border bg-popover px-3 py-2 text-sm text-destructive shadow-md"
        >
          Signing out failed. Try again.
        </p>
      ) : null}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon">
            {/* Named by screen-reader text; the initials are decorative (aria-hidden), like an avatar. */}
            <span className="sr-only">Account: {user.name || user.email}</span>
            <span
              aria-hidden
              className="flex size-7 items-center justify-center rounded-full bg-muted text-xs font-medium"
            >
              {initials(user.name || user.email)}
            </span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60">
          <DropdownMenuLabel className="flex flex-col gap-0.5">
            <span className="truncate text-sm text-foreground">{user.name}</span>
            <span className="truncate">{user.email}</span>
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => void signOut()}>
            <LogOutIcon />
            Sign out
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
