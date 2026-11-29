"use client";

import { notificationList, type InvitationForYou, type NotificationList } from "@clavis/shared";
import { BellIcon, CheckCheckIcon } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useState } from "react";
import useSWR from "swr";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { clientGet, clientSend } from "@/lib/api/client";
import { failureMessage } from "@/lib/api/errors";
import { expiryText, invitationPath, invitationText } from "@/lib/members";
import {
  BELL_REFRESH_MS,
  bellListPath,
  markAllReadPath,
  markReadPath,
  notificationHref,
  notificationText,
  unreadBadge,
} from "@/lib/notifications";
import { formatUtc } from "@/lib/utc-time";
import { cn } from "@/lib/utils";

function fetchList(path: string): Promise<NotificationList> {
  return clientGet(path, notificationList);
}

/** Shown when something other than an API answer failed (a bug, never expected). */
const UNEXPECTED = "Clavis could not complete the request. Try again in a moment.";

/** One line of the dropdown that is not a notification: loading, empty, or why it failed. */
function Note({ children, alert = false }: { children: ReactNode; alert?: boolean }) {
  return (
    <p
      role={alert ? "alert" : undefined}
      className={cn("px-1.5 py-1 text-sm text-muted-foreground", alert && "text-destructive")}
    >
      {children}
    </p>
  );
}

/** The bell's name: how many invitations wait and how many notifications are unread. */
export function bellLabel(invitations: number, unread: number): string {
  const parts = [
    invitations > 0 ? `${invitations} invitation${invitations === 1 ? "" : "s"}` : null,
    unread > 0 ? `${unread} unread` : null,
  ].filter((part) => part !== null);
  return parts.length > 0 ? `Notifications: ${parts.join(", ")}` : "Notifications";
}

/**
 * The signed-in member's notifications in this Organization, read in the browser so the bell
 * stays current on every page: SWR reads the newest ten every 30 s and when the window regains
 * focus. Opening an unread one marks it read and
 * goes to its repository's page; "Mark all as read" keeps the list open and says so if it
 * failed. After every write the list is read again, so the badge shows what api-service holds,
 * not a local guess: a notification whose mark failed simply stays unread. The invitations open
 * to the member (`invitations`, read with the page) come first, each leading to its review, and
 * count in the badge until they are answered.
 */
export function NotificationBell({
  orgId,
  invitations = [],
}: {
  orgId: string;
  invitations?: InvitationForYou[];
}) {
  // SWR types the error `any` unless told otherwise; the fetcher throws ApiError.
  const { data, error, mutate } = useSWR<NotificationList, unknown>(
    bellListPath(orgId),
    fetchList,
    {
      refreshInterval: BELL_REFRESH_MS,
      revalidateOnFocus: true,
    },
  );
  const [writeError, setWriteError] = useState<string | null>(null);

  async function markRead(path: string): Promise<void> {
    setWriteError(null);
    try {
      await clientSend("POST", path);
    } catch (caught) {
      setWriteError(failureMessage(caught, UNEXPECTED));
    }
    await mutate();
  }

  const unread = data?.unreadCount ?? 0;
  const badge = unreadBadge(unread + invitations.length);
  const label = bellLabel(invitations.length, unread);

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        // A failure belongs to the write that caused it, not to the next look at the list.
        if (open) setWriteError(null);
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" className="relative" aria-label={label}>
          <BellIcon />
          {badge ? (
            <span
              aria-hidden
              className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-foreground px-1 text-[0.625rem] leading-none font-medium text-background outline-2 outline-background"
            >
              {badge}
            </span>
          ) : null}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-80">
        {invitations.length > 0 ? (
          <>
            <DropdownMenuLabel>Invitations</DropdownMenuLabel>
            {invitations.map((invitation) => (
              <DropdownMenuItem key={invitation.id} asChild>
                <Link href={invitationPath(invitation.id)} prefetch={false}>
                  <span className="flex flex-col gap-0.5">
                    <span className="text-sm font-medium wrap-anywhere">
                      {invitationText(invitation)}
                    </span>
                    <span className="text-xs text-muted-foreground">{expiryText(invitation)}</span>
                  </span>
                </Link>
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
          </>
        ) : null}
        <DropdownMenuLabel>Notifications</DropdownMenuLabel>
        {!data && !error ? <Note>Loading…</Note> : null}
        {!data && error ? <Note alert>{failureMessage(error, UNEXPECTED)}</Note> : null}
        {data && data.notifications.length === 0 ? <Note>No notifications yet.</Note> : null}
        {data?.notifications.map((view) => {
          const unread = view.readAt === null;
          return (
            <DropdownMenuItem
              key={view.id}
              asChild
              onSelect={() => {
                if (unread) void markRead(markReadPath(orgId, view.id));
              }}
            >
              {/* No prefetch: ten dynamic, per-user pages each time the list opens. */}
              <Link href={notificationHref(view)} prefetch={false}>
                <span className="flex flex-col gap-0.5">
                  <span className={cn("text-sm", unread ? "font-medium" : "text-muted-foreground")}>
                    {notificationText(view)}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {unread ? (
                      <>
                        <span className="font-medium text-popover-foreground">Unread</span>
                        {" · "}
                      </>
                    ) : null}
                    {formatUtc(view.createdAt)}
                  </span>
                </span>
              </Link>
            </DropdownMenuItem>
          );
        })}
        {writeError ? <Note alert>{writeError}</Note> : null}
        {data && data.unreadCount > 0 ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={(event) => {
                // Keep the list open to show the result.
                event.preventDefault();
                void markRead(markAllReadPath(orgId));
              }}
            >
              <CheckCheckIcon />
              Mark all as read
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
