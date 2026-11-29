"use client";

import { MessageSquarePlus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { chatFailureMessage, chatSessionPath } from "@/lib/chat";
import { startChatSession } from "@/lib/chat-api";
import { cn } from "@/lib/utils";
import { useChatFrame } from "./chat-frame";

/** Shown when something other than the chat service's answer failed (a bug, never expected). */
const UNEXPECTED = "Could not start a chat. Try again.";

/**
 * Starts a Chat Session pinned to the wiki the repository serves now, and opens it. It stays
 * pending while the browser moves to the new chat, so a second click cannot start a second one.
 * A refusal, whichever code of the shared CHAT_REFUSAL_CODES it carries, is said in the chat's
 * own words (chatFailureMessage) and the button can be used again. Oxblood by default, the
 * view's one action; `outline` where the view already has its oxblood. `label` names it where
 * "New chat" would not fit ("Start your own chat" in someone else's shared chat). The refusal
 * stays narrow; `className` places the button and its refusal in their container. The chat is
 * started by the repository's ids and opened at its address under the repository's `fullName`.
 */
export function NewChatButton({
  orgId,
  repoId,
  fullName,
  disabled = false,
  label = "New chat",
  variant = "default",
  className,
}: {
  orgId: string;
  repoId: string;
  fullName: string;
  disabled?: boolean;
  label?: string;
  variant?: "default" | "outline";
  className?: string;
}) {
  const router = useRouter();
  const { refreshRail } = useChatFrame();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function start() {
    setPending(true);
    setError(null);
    try {
      const session = await startChatSession(orgId, repoId);
      // Reads the rail again, so it lists the chat just started.
      refreshRail();
      router.push(chatSessionPath(fullName, session.sessionId));
    } catch (failure) {
      setError(chatFailureMessage(failure, UNEXPECTED));
      setPending(false);
    }
  }

  return (
    <div className={cn("flex flex-col items-start gap-1", className)}>
      <Button
        type="button"
        variant={variant}
        disabled={disabled || pending}
        onClick={() => void start()}
      >
        <MessageSquarePlus aria-hidden />
        {label}
      </Button>
      {error ? (
        <p role="alert" className="max-w-xs text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
