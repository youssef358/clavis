"use client";

import type { ChatSessionSummary } from "@clavis/shared";
import Link from "next/link";
import { useEffect, useId, useRef } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { authorName, chatSessionPath } from "@/lib/chat";
import { cn } from "@/lib/utils";
import { formatUtcDay } from "@/lib/utc-time";
import { wikiBasePath } from "@/lib/wiki/paths";
import { orgWikiBase } from "@/lib/workspace";
import { NewChatButton } from "./new-chat-button";

/** Who shared a chat, as the rail names them (authorName, a former member marked so). */
function sharedBy(author: NonNullable<ChatSessionSummary["author"]>): string {
  // Only the fallback starts a sentence here: a real name is never re-cased.
  return author.name === null ? "A former member" : authorName(author, true);
}

/**
 * One chat in the rail: its first question as its title ("New chat" for the open one, which has
 * none yet), who shared it (`byAuthor`, in the list of others' shared chats), the day of its last
 * activity, today's Closed or Stale badge, and a Shared badge on the member's own shared chat.
 * The open chat is the current page.
 */
function RailEntry({
  href,
  session,
  current,
  byAuthor,
  focusRef,
  onNavigate,
}: {
  href: string;
  session: ChatSessionSummary;
  current: boolean;
  byAuthor: boolean;
  focusRef: (link: HTMLAnchorElement | null) => void;
  onNavigate?: () => void;
}) {
  return (
    <li>
      <Link
        ref={focusRef}
        href={href}
        onClick={onNavigate}
        aria-current={current ? "page" : undefined}
        className={cn(
          "flex flex-col gap-1 rounded-md px-2 py-1.5 text-sm transition-colors hover:bg-muted",
          current && "bg-accent font-medium hover:bg-accent",
        )}
      >
        <span className="line-clamp-2 wrap-break-word">{session.title ?? "New chat"}</span>
        <span className="flex flex-wrap items-center gap-1.5 text-xs font-normal text-muted-foreground">
          {byAuthor && session.author ? (
            <span className="wrap-anywhere">{sharedBy(session.author)} ·</span>
          ) : null}
          <time dateTime={session.lastMessageAt}>{formatUtcDay(session.lastMessageAt)}</time>
          {session.closed ? (
            <Badge variant="secondary" title="Its wiki is no longer published: read only">
              Closed
            </Badge>
          ) : session.stale ? (
            <Badge variant="outline" title="A newer wiki of this repository has been published">
              Stale
            </Badge>
          ) : null}
          {!byAuthor && session.sharedAt ? (
            <Badge variant="secondary" title="Shared with the Organization: its members read it">
              Shared
            </Badge>
          ) : null}
        </span>
      </Link>
    </li>
  );
}

/** The state of one of the rail's lists, as the frame reads it from the chat service. */
export interface RailList {
  /** The chats read so far, newest activity first; undefined until the first page arrives. */
  sessions: ChatSessionSummary[] | undefined;
  /** Why the list could not be read, in the chat's own words; null when it was. */
  failure: string | null;
  /** Whether the chat service has more of them. */
  more: boolean;
  /** Reads the next page. */
  showMore: () => void;
  /** While the next page is being read. */
  loadingMore: boolean;
}

/**
 * One list of the rail under its heading: its chats, then "Show more" while the chat service
 * has more, which moves the focus to the first chat it adds (a page that adds none leaves it on
 * "Show more"). While the first page is read, two
 * quiet placeholders (`loading` for a screen reader); a list that could not be read says why; an
 * empty one says `empty`. `byAuthor` names each chat's author, for the chats others shared.
 */
function RailSection({
  title,
  list,
  fullName,
  openId,
  loading = "Loading your chats…",
  empty = "No chats yet.",
  byAuthor = false,
  onNavigate,
}: {
  title: string;
  list: RailList;
  fullName: string;
  openId: string | null;
  loading?: string;
  empty?: string;
  byAuthor?: boolean;
  onNavigate?: () => void;
}) {
  const headingId = useId();
  /** The index of the first chat "Show more" adds, until it has taken the focus. */
  const focusAt = useRef<number | null>(null);
  const showMoreButton = useRef<HTMLButtonElement>(null);
  const { sessions } = list;

  // A read that ends without a chat to focus drops the claim, so that a chat drawn later
  // (the list grows, a chat gets its first question) does not take the focus.
  useEffect(() => {
    if (list.loadingMore || focusAt.current === null) return;
    focusAt.current = null;
    const active = document.activeElement;
    if (active === null || active === document.body) showMoreButton.current?.focus();
  }, [list.loadingMore]);

  /** Gives the first chat "Show more" added the focus, once it is drawn. */
  function takeFocus(link: HTMLAnchorElement | null, index: number) {
    if (link === null || index !== focusAt.current) return;
    focusAt.current = null;
    link.focus();
  }

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-1">
      <h2 id={headingId} className="px-2 font-sans text-xs font-semibold text-muted-foreground">
        {title}
      </h2>
      {list.failure !== null ? (
        <p role="alert" className="px-2 text-sm text-destructive">
          {list.failure}
        </p>
      ) : null}
      {sessions === undefined && list.failure === null ? (
        <div className="flex flex-col gap-2 px-2 pt-1">
          <span className="sr-only">{loading}</span>
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : null}
      {sessions?.length === 0 && !list.more ? (
        <p className="px-2 text-sm text-muted-foreground">{empty}</p>
      ) : null}
      {sessions && sessions.length > 0 ? (
        <ul aria-labelledby={headingId} className="flex flex-col gap-0.5">
          {sessions.map((session, index) => (
            <RailEntry
              key={session.sessionId}
              href={chatSessionPath(fullName, session.sessionId)}
              session={session}
              current={session.sessionId === openId}
              byAuthor={byAuthor}
              focusRef={(link) => takeFocus(link, index)}
              onNavigate={onNavigate}
            />
          ))}
        </ul>
      ) : null}
      {list.more ? (
        <Button
          ref={showMoreButton}
          type="button"
          variant="ghost"
          size="sm"
          className="self-start text-muted-foreground"
          disabled={list.loadingMore}
          onClick={() => {
            focusAt.current = sessions?.length ?? 0;
            list.showMore();
          }}
        >
          Show more
        </Button>
      ) : null}
    </section>
  );
}

/**
 * The rail beside a chat: the repository and a link back to its wiki, "New chat" (outline: the
 * page's oxblood is Send), then "Your chats", the member's chats with this repository, newest
 * activity first, a shared one marked so, and "Shared with the Organization", the chats other
 * members shared on it, each with its author. A chat with no question yet is left out, except
 * the open one (`openId`). New chat is off while the repository serves no wiki (`noWiki`).
 * `onNavigate` runs when a chat in a list is picked, for a sheet that closes then.
 */
export function ChatRail({
  orgId,
  repoId,
  fullName,
  openId,
  noWiki,
  yours,
  shared,
  onNavigate,
}: {
  orgId: string;
  repoId: string;
  fullName: string;
  openId: string | null;
  noWiki: boolean;
  yours: RailList;
  shared: RailList;
  onNavigate?: () => void;
}) {
  // A chat with no question yet is left out of both lists, except the open one.
  const withQuestion = (list: RailList): RailList => ({
    ...list,
    sessions: list.sessions?.filter(
      (session) => session.title !== null || session.sessionId === openId,
    ),
  });
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-0.5 px-2">
        <p className="font-semibold break-all">{fullName}</p>
        <Link
          href={wikiBasePath(orgWikiBase(orgId, repoId, fullName))}
          className="self-start text-sm text-link underline-offset-4 hover:underline"
        >
          Read the wiki
        </Link>
      </div>
      <NewChatButton
        // A chat opening gives the button a fresh state: it stays mounted, and stays pending
        // after starting a chat otherwise.
        key={openId ?? ""}
        orgId={orgId}
        repoId={repoId}
        fullName={fullName}
        variant="outline"
        disabled={noWiki}
        className="items-stretch"
      />
      <RailSection
        title="Your chats"
        list={withQuestion(yours)}
        fullName={fullName}
        openId={openId}
        onNavigate={onNavigate}
      />
      <RailSection
        title="Shared with the Organization"
        list={withQuestion(shared)}
        fullName={fullName}
        openId={openId}
        loading="Loading the shared chats…"
        empty="No one has shared a chat on this repository."
        byAuthor
        onNavigate={onNavigate}
      />
    </div>
  );
}
