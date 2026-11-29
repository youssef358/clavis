"use client";

import { CHAT_QUESTION_MAX_CHARS, repoAdded } from "@clavis/shared";
import { FileTextIcon, LogInIcon, SendHorizontal, XIcon } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { type FocusEvent, type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@/components/ui/input-group";
import { clientSend } from "@/lib/api/client";
import { failureMessage } from "@/lib/api/errors";
import { aboutPage, chatFailureMessage, chatSessionPath } from "@/lib/chat";
import { startChatSession } from "@/lib/chat-api";
import { keepQuestionForSignIn, takeKeptQuestion } from "@/lib/kept-question";
import { signInPath } from "@/lib/next-path";
import { cn } from "@/lib/utils";
import { keepQuestion } from "@/lib/waiting-question";
import { workspaceApiPath } from "@/lib/workspace";

/** Shown when something other than a service's answer failed (a bug, never expected). */
const UNEXPECTED = "Could not start a chat. Try again.";

/** Who asks, which decides what Ask does. */
export type Asker =
  /** A member whose Workspace holds the repository: Ask starts a chat on it. */
  | { kind: "member"; orgId: string; repoId: string }
  /** A member on a public wiki their Workspace lacks: Ask adds it, with no Generation, first. */
  | { kind: "adding"; orgId: string }
  /** A visitor: Ask keeps the question in the tab and goes to sign in, back to this page. */
  | { kind: "visitor" };

/** An asker who is signed in, with a Workspace to ask in. */
type SignedInAsker = Exclude<Asker, { kind: "visitor" }>;

/**
 * The question box at the foot of a wiki page. Ask starts a new Chat Session on the repository
 * pinned to the wiki served now, keeps the question for it (waiting-question.ts: never in the
 * address) and opens it, where it is sent. On a public wiki the member's Workspace lacks, Ask
 * first adds the repository to it without a Generation (the public wiki is what the chat reads)
 * and says so under the box. While the page's chip is kept, the question is about the page,
 * named as a chat names it (`About the page "Request routing": `); the chip can be removed.
 * Enter asks; Shift+Enter, and the Enter that ends an IME composition, add a line. Ask stays
 * off while the box is empty and while the chat starts; a refusal is said under the box, the
 * question kept: an add's in api-service's words, a chat's in the chat's.
 *
 * A visitor's Ask reads "Sign in to ask", with a sign-in icon, and is never off, though Enter in
 * an empty box does nothing: it keeps the question in the tab (kept-question.ts) and goes to
 * sign in, back to this page. Any box of the repository's wiki takes it back as it mounts and
 * holds the focus; the page's chip comes back only on the page it was asked from, and nothing
 * is sent until Ask.
 *
 * Ask is the teal secondary button: a wiki page's oxblood is the current page's rule. Below
 * 768 px the box is one line with Ask as an icon until it holds the focus or a question.
 */
export function AskBox({
  fullName,
  page,
  asker,
}: {
  fullName: string;
  page: { title: string };
  asker: Asker;
}) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [withPage, setWithPage] = useState(true);
  const [focused, setFocused] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const boxId = useId();
  const pageId = useId();
  const addsId = useId();
  const errorId = useId();
  const prefix = withPage ? aboutPage(page.title) : "";
  const open = focused || text !== "";
  const pathname = usePathname();

  useEffect(() => {
    // A question kept through sign-in fills the box a tick after it mounts, so React's double
    // mount in development takes it once. Nothing is sent until Ask.
    const timer = setTimeout(() => {
      const kept = takeKeptQuestion(fullName);
      if (kept === null) return;
      // The chip names this page: a question asked from another page goes without it.
      const keepsPage = kept.withPage && kept.page === page.title;
      // A value set from code skips the box's maxLength: it is cut to the room left here.
      const room = CHAT_QUESTION_MAX_CHARS - (keepsPage ? aboutPage(page.title).length : 0);
      setText(kept.question.slice(0, room));
      setWithPage(keepsPage);
      textarea.current?.focus({ preventScroll: true });
    }, 0);
    return () => clearTimeout(timer);
  }, [fullName, page.title]);

  function failed(message: string) {
    setError(message);
    setPending(false);
  }

  /**
   * The Workspace entry to ask in: the member's, or the one Ask adds now, named as GitHub
   * spells it; null when the add is refused.
   */
  async function workspaceEntry(
    signedIn: SignedInAsker,
  ): Promise<{ repoId: string; fullName: string } | null> {
    if (signedIn.kind === "member") return { repoId: signedIn.repoId, fullName };
    try {
      const added = await clientSend(
        "POST",
        workspaceApiPath(signedIn.orgId),
        { ref: fullName, generate: false },
        repoAdded,
      );
      return { repoId: added.repoId, fullName: added.fullName };
    } catch (failure) {
      failed(failureMessage(failure, UNEXPECTED));
      return null;
    }
  }

  async function ask() {
    const question = text.trim();
    if (asker.kind === "visitor") {
      if (question !== "") {
        keepQuestionForSignIn(fullName, { question, withPage, page: page.title });
      }
      router.push(signInPath(pathname));
      return;
    }
    if (question === "" || pending) return;
    setPending(true);
    setError(null);
    const entry = await workspaceEntry(asker);
    if (entry === null) return;
    try {
      const session = await startChatSession(asker.orgId, entry.repoId);
      keepQuestion(session.sessionId, `${prefix}${question}`);
      router.push(chatSessionPath(entry.fullName, session.sessionId));
    } catch (failure) {
      failed(chatFailureMessage(failure, UNEXPECTED));
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Safari ends the composition before the Enter that confirms a candidate; that Enter's
    // keyCode is 229.
    const composing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
    if (event.key !== "Enter" || event.shiftKey || composing) return;
    event.preventDefault();
    // A visitor's button signs in even with nothing typed; an Enter in an empty box does not.
    if (asker.kind === "visitor" && text.trim() === "") return;
    void ask();
  }

  function onBlur(event: FocusEvent<HTMLFormElement>) {
    if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
  }

  const describedBy = [
    withPage ? pageId : null,
    asker.kind === "adding" ? addsId : null,
    error ? errorId : null,
  ].filter(Boolean);

  return (
    <form
      data-open={open}
      aria-label={`Ask about ${fullName}`}
      className="flex flex-col gap-1.5"
      onFocus={() => setFocused(true)}
      onBlur={onBlur}
      onSubmit={(event) => {
        event.preventDefault();
        void ask();
      }}
    >
      <label htmlFor={boxId} className="sr-only">
        Your question
      </label>
      <InputGroup
        className={cn(
          // Ask is off while the box is empty: the group keeps its ground and its colour,
          // as the chat's composer does.
          "bg-background shadow-md has-disabled:bg-background has-disabled:opacity-100 dark:bg-background dark:has-disabled:bg-background",
          // One line: the group's own has-[…]:flex-col, stacked under max-md, sorts after it.
          !open && "max-md:has-[>[data-align=block-end]]:flex-row",
        )}
      >
        <InputGroupTextarea
          ref={textarea}
          id={boxId}
          name="question"
          rows={open ? 2 : 1}
          maxLength={CHAT_QUESTION_MAX_CHARS - prefix.length}
          value={text}
          placeholder={`Ask about ${fullName}`}
          aria-describedby={describedBy.join(" ") || undefined}
          className="max-h-40 min-h-0 px-3 md:min-h-14"
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKeyDown}
        />
        <InputGroupAddon
          align="block-end"
          className={cn("justify-between gap-3", !open && "max-md:w-auto max-md:py-1.5")}
        >
          {withPage ? (
            <span className={cn("flex min-w-0 items-center gap-2", !open && "max-md:hidden")}>
              <span className="inline-flex min-w-0 items-center gap-1 rounded-md border bg-background py-0.5 pr-0.5 pl-1.5 text-xs font-medium text-foreground">
                <FileTextIcon aria-hidden className="size-3.5 shrink-0" />
                <span className="truncate">{page.title}</span>
                <InputGroupButton
                  size="icon-xs"
                  aria-label={`Ask without the page ${page.title}`}
                  onClick={() => {
                    // The button leaves the page as it goes: the focus moves to the box first.
                    textarea.current?.focus();
                    setWithPage(false);
                  }}
                >
                  <XIcon aria-hidden />
                </InputGroupButton>
              </span>
              <span id={pageId} className="text-xs font-normal max-sm:hidden">
                This page goes with your question
              </span>
            </span>
          ) : (
            <span />
          )}
          <InputGroupButton
            type="submit"
            variant="secondary"
            size="sm"
            disabled={asker.kind !== "visitor" && (text.trim() === "" || pending)}
          >
            {asker.kind === "visitor" ? <LogInIcon aria-hidden /> : <SendHorizontal aria-hidden />}
            <span className={cn(!open && "max-md:sr-only")}>
              {asker.kind === "visitor" ? "Sign in to ask" : "Ask"}
            </span>
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
      {asker.kind === "adding" ? (
        <p id={addsId} className="text-xs text-muted-foreground">
          Asking adds {fullName} to your Workspace
        </p>
      ) : null}
      {error ? (
        <p id={errorId} role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </form>
  );
}
