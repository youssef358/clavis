"use client";

import type { ChatSessionSummary } from "@clavis/shared";
import { CheckIcon, LinkIcon, UsersIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ApiError, noLongerMember } from "@/lib/api/errors";
import { chatFailureMessage } from "@/lib/chat";
import { setChatSharing } from "@/lib/chat-api";

/**
 * Shown when something other than the chat service's answer failed (a bug, never expected), and
 * for a refusal the chat's words do not describe (any outside SHARING_REFUSALS).
 */
const UNEXPECTED = "Clavis could not change who reads this chat. Try again in a moment.";

/** The refusals of the sharing route that the chat's own words describe. */
const SHARING_REFUSALS: ReadonlySet<string> = new Set(["no_session", "not_in_workspace"]);

/** What the control says after the member acts, for the chat to place and announce. */
export interface ShareReport {
  /** A refusal (an alert), a copied link, or the new state of the chat. */
  kind: "failed" | "copied" | "changed";
  text: string;
}

/**
 * Who reads a chat, for its author: "Share" (or "Shared" once it is), opening a small choice,
 * "Only you" or everyone in the Organization ("Members read it; only you ask in it."), which
 * applies at once, and "Copy link", the chat's own address, offered once the chat is shared (any
 * member may open it then). `onChange` gets the session as the chat service holds it after a
 * change. `onReport` gets what the control says (null when it takes that back, as the menu opens):
 * the chat places it, away from the bar's buttons, and announces it in its own status region.
 * The trigger stays focusable while a change is in flight, so that the menu gives the focus back
 * to it.
 */
export function ShareControl({
  orgId,
  repoId,
  session,
  organizationName,
  onChange,
  onReport,
}: {
  orgId: string;
  repoId: string;
  session: ChatSessionSummary;
  organizationName: string;
  onChange: (session: ChatSessionSummary) => void;
  onReport: (report: ShareReport | null) => void;
}) {
  const router = useRouter();
  const shared = session.sharedAt != null;
  const [pending, setPending] = useState(false);
  const labelId = useId();

  async function choose(value: string) {
    const share = value === "organization";
    if (pending || share === shared) return;
    setPending(true);
    onReport(null);
    try {
      const next = await setChatSharing(orgId, repoId, session.sessionId, share);
      onChange(next);
      onReport({
        kind: "changed",
        text: share
          ? `Everyone in ${organizationName} can read this chat.`
          : "Only you can read this chat.",
      });
    } catch (caught) {
      // Removed, or the Organization deleted: the chat is gone for the reader, who goes home.
      if (noLongerMember(caught)) {
        router.replace("/");
        return;
      }
      const known = caught instanceof ApiError && SHARING_REFUSALS.has(caught.code);
      onReport({
        kind: "failed",
        text: known ? chatFailureMessage(caught, UNEXPECTED) : UNEXPECTED,
      });
    } finally {
      setPending(false);
    }
  }

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(window.location.href);
      onReport({ kind: "copied", text: "Link copied." });
    } catch {
      onReport({
        kind: "failed",
        text: "Clavis could not copy the link. Copy it from the address bar.",
      });
    }
  }

  return (
    <DropdownMenu onOpenChange={(open) => (open ? onReport(null) : undefined)}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-disabled={pending || undefined}
          className="aria-disabled:opacity-50"
        >
          {shared ? <CheckIcon aria-hidden /> : <UsersIcon aria-hidden />}
          {shared ? "Shared" : "Share"}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-80 max-w-[calc(100vw-2rem)]">
        <DropdownMenuLabel id={labelId}>Who can read this chat</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          aria-labelledby={labelId}
          value={shared ? "organization" : "you"}
          onValueChange={(value) => void choose(value)}
        >
          <DropdownMenuRadioItem value="you">
            <span className="flex flex-col gap-0.5">
              <span>Only you</span>
              <span className="text-xs text-muted-foreground">No one else can open it.</span>
            </span>
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="organization">
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="wrap-anywhere">Everyone in {organizationName}</span>
              <span className="text-xs text-muted-foreground">
                Members read it; only you ask in it.
              </span>
            </span>
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        {shared ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => void copyLink()}>
              <LinkIcon aria-hidden />
              Copy link
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
