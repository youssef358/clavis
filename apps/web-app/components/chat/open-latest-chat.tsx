"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { NO_WIKI_TEXT, chatFailureMessage, chatSessionPath } from "@/lib/chat";
import { listChatSessions, startChatSession } from "@/lib/chat-api";
import { useChatFrame } from "./chat-frame";

/** Shown when something other than the chat service's answer failed (a bug, never expected). */
const UNEXPECTED = "Clavis could not open your chats. Try again in a moment.";

/**
 * Opens the member's most recent chat with the repository, or starts one when they have none,
 * in place of this address (router.replace: Back skips it). While the repository serves no wiki
 * there is nothing to start, and it says so; a refusal is said in the chat's own words. The
 * work waits a tick, so that a component mounted twice in development opens one chat, once.
 * The chats are read by the repository's ids and opened under its `fullName`.
 */
export function OpenLatestChat({
  orgId,
  repoId,
  fullName,
}: {
  orgId: string;
  repoId: string;
  fullName: string;
}) {
  const router = useRouter();
  const { refreshRail } = useChatFrame();
  const [said, setSaid] = useState<{ text: string; failed: boolean } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const open = async () => {
      try {
        const list = await listChatSessions(orgId, repoId, { limit: 1 });
        if (cancelled) return;
        const latest = list.sessions[0];
        if (latest) {
          router.replace(chatSessionPath(fullName, latest.sessionId));
        } else if (list.current === null) {
          setSaid({ text: NO_WIKI_TEXT, failed: false });
        } else {
          const started = await startChatSession(orgId, repoId);
          if (!cancelled) {
            // Reads the rail again, so it lists the chat just started.
            refreshRail();
            router.replace(chatSessionPath(fullName, started.sessionId));
          }
        }
      } catch (caught) {
        if (!cancelled) setSaid({ text: chatFailureMessage(caught, UNEXPECTED), failed: true });
      }
    };
    const timer = setTimeout(() => void open(), 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [orgId, repoId, fullName, router, refreshRail]);

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-2 px-3 py-6">
      <h1 className="text-2xl leading-tight">Chat</h1>
      {said === null ? (
        <p className="text-sm text-muted-foreground">Opening your latest chat…</p>
      ) : (
        <p
          role={said.failed ? "alert" : undefined}
          className={said.failed ? "text-sm text-destructive" : "text-sm text-muted-foreground"}
        >
          {said.text}
        </p>
      )}
    </div>
  );
}
