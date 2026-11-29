"use client";

import { useChat } from "@ai-sdk/react";
import {
  chatAnswerMetadata,
  chatStatusData,
  chatTitle,
  type ChatSessionDetail,
  type ChatSessionSummary,
} from "@clavis/shared";
import { Info, PanelLeftIcon } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useEffect, useEffectEvent, useId, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import useSWR from "swr";
import { PageTrail } from "@/components/dashboard/page-trail";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import { ApiError } from "@/lib/api/errors";
import {
  askAboutPages,
  authorName,
  chatFailureMessage,
  chatSessionApiPath,
  chatSessionsPath,
  messageText,
  toChatMessages,
  withAboutPage,
  type ClavisChatMessage,
} from "@/lib/chat";
import { loadChatSession } from "@/lib/chat-api";
import { NO_STEPS, nextSteps, stepText, type ChatSteps } from "@/lib/chat-steps";
import { createChatTransport } from "@/lib/chat-transport";
import { repoTrail } from "@/lib/trail";
import { formatUtcDay } from "@/lib/utc-time";
import { takeQuestion } from "@/lib/waiting-question";
import { orgWikiBase } from "@/lib/workspace";
import { ChatComposer } from "./chat-composer";
import { useChatFrame } from "./chat-frame";
import { ChatMessage } from "./chat-message";
import { ChatStopped } from "./chat-status";
import { NewChatButton } from "./new-chat-button";
import { ShareControl, type ShareReport } from "./share-control";

/** How long the Share control's "Link copied." or new state stays under the bar. */
const SHARE_REPORT_MS = 6000;

/** Shown when the chat could not be read and the chat service did not say why. */
const LOAD_FAILED = "Clavis could not load this chat. Try again in a moment.";

/** A stream that broke off: what the server saved shows when the page is read again. */
const INTERRUPTED = "The answer was interrupted. Reload the page to see what was saved.";

/**
 * The chat's column, as tall as the chat frame beside the rail (ChatFrame), which is as tall as
 * the window under the Organization's header.
 */
function Pane({ children }: { children: ReactNode }) {
  return <div className="flex min-h-0 flex-1 flex-col">{children}</div>;
}

/** "Chats", which opens the rail's sheet where the rail is not a column of its own. */
function ChatsButton() {
  const { openRail } = useChatFrame();
  if (openRail === null) return null;
  return (
    <Button type="button" variant="outline" size="sm" className="lg:hidden" onClick={openRail}>
      <PanelLeftIcon aria-hidden />
      Chats
    </Button>
  );
}

/**
 * A chat that is no longer current: closed (its wiki is no longer published, so it is
 * read-only) or stale (the repository serves a newer wiki; its answers keep using the one it
 * started with). Either way a new chat starts from the wiki served now. A stale chat keeps its
 * Send, the pane's one oxblood element, so its New chat is an outline button; a closed one has
 * no Send, and New chat takes the oxblood.
 */
function SessionBanner({
  orgId,
  repoId,
  fullName,
  closed,
}: {
  orgId: string;
  repoId: string;
  fullName: string;
  closed: boolean;
}) {
  return (
    <Alert>
      <Info aria-hidden />
      <AlertTitle>
        {closed
          ? "This chat is closed."
          : "A newer wiki of this repository has been published. Start a new chat."}
      </AlertTitle>
      <AlertDescription className="flex flex-col items-start gap-2">
        <p>
          {closed
            ? "The wiki it is based on is no longer published, so it can be read but not continued."
            : "Answers in this chat keep using the wiki it started with."}
        </p>
        <NewChatButton
          orgId={orgId}
          repoId={repoId}
          fullName={fullName}
          variant={closed ? "default" : "outline"}
        />
      </AlertDescription>
    </Alert>
  );
}

/** Who started a chat someone else shared, for the words that name them. */
type ChatAuthor = NonNullable<ChatSessionSummary["author"]>;

/**
 * In place of the composer, in a chat another member shared: only its author asks in it (a
 * former member's chat is asked in no more), and "Start your own chat", the view's oxblood.
 */
function SharedChatNotice({
  orgId,
  repoId,
  fullName,
  author,
}: {
  orgId: string;
  repoId: string;
  fullName: string;
  author: ChatAuthor;
}) {
  const name = authorName(author);
  const text =
    author.name === null
      ? `Shared by ${name}. No one asks here any more.`
      : author.former
        ? `Shared by ${name}, a former member. No one asks here any more.`
        : `Shared by ${name}. Only ${name} can ask here.`;
  return (
    <div className="flex flex-col items-start gap-3 rounded-lg bg-muted p-4 sm:flex-row sm:items-center sm:justify-between">
      <p className="text-sm wrap-anywhere">{text}</p>
      <NewChatButton
        orgId={orgId}
        repoId={repoId}
        fullName={fullName}
        label="Start your own chat"
      />
    </div>
  );
}

/**
 * An empty chat: what it answers from, then "Ask about…" and the wiki's main pages (askAboutPages)
 * as chips, each of which starts the question in the composer. A closed chat, which cannot be
 * asked in, offers none (`pages` empty).
 */
function EmptyChat({
  fullName,
  pages,
  readOnly,
  onPick,
}: {
  fullName: string;
  pages: readonly { slug: string; title: string }[];
  readOnly: boolean;
  onPick: (title: string) => void;
}) {
  const labelId = useId();
  const offered = askAboutPages(pages);
  return (
    <div className="m-auto flex max-w-md flex-col items-center gap-4 px-3 text-center">
      <p className="text-sm text-muted-foreground">
        {readOnly
          ? `Nothing has been asked about ${fullName} in this chat yet.`
          : `Ask anything about ${fullName}. Answers come from its wiki and its code at this commit, with their sources.`}
      </p>
      {offered.length > 0 ? (
        <div className="flex flex-col items-center gap-2">
          <p id={labelId} className="text-xs font-medium text-muted-foreground">
            Ask about…
          </p>
          <ul aria-labelledby={labelId} className="flex flex-wrap justify-center gap-2">
            {offered.map((page) => (
              <li key={page.slug} className="max-w-full">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-auto min-h-7 max-w-full whitespace-normal py-1 text-center"
                  onClick={() => onPick(page.title)}
                >
                  {page.title}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

function SessionView({
  orgId,
  repoId,
  fullName,
  sessionId,
  detail,
  organizationName,
  refresh,
  setSession,
}: {
  orgId: string;
  repoId: string;
  fullName: string;
  sessionId: string;
  detail: ChatSessionDetail;
  organizationName: string;
  refresh: () => void;
  /** Puts the session as the chat service holds it after a change into the detail read. */
  setSession: (session: ChatSessionSummary) => void;
}) {
  const [draft, setDraft] = useState("");
  // What the answer on its way is doing, from its transient status parts.
  const [steps, setSteps] = useState<ChatSteps>(NO_STEPS);
  // The answers the member stopped in this visit: they got no metadata, so no notice says it.
  const [stopped, setStopped] = useState<ReadonlySet<string>>(() => new Set());
  // Whether the member stopped the last answer, even one stopped before its stream started.
  const [stoppedLast, setStoppedLast] = useState(false);
  const [transport] = useState(() => createChatTransport(orgId, repoId, sessionId));
  const { refreshRail, moved } = useChatFrame();
  const heading = useRef<HTMLHeadingElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  // useChat creates its Chat once per id: the stored messages seed it, and from then on it owns
  // them. Leaving the page stops it, which aborts the request and so the answer.
  const { messages, sendMessage, setMessages, status, stop, error } = useChat<ClavisChatMessage>({
    id: sessionId,
    messages: toChatMessages(detail.messages),
    transport,
    messageMetadataSchema: chatAnswerMetadata,
    onData: (part) => {
      // ai 7.0.137 looks a data part's schema up by its type ("data-status") in
      // dataPartSchemas, which is keyed by name ("status"), so it never applies one: the
      // part is checked here.
      const parsed = chatStatusData.safeParse(part.data);
      if (!parsed.success) return;
      setSteps((current) => nextSteps(current, parsed.data));
      // The stream's first part comes once the question is stored: the rail shows it now.
      if (parsed.data.phase === "preparing_source") refreshRail();
    },
    onFinish: ({ message, messages: current, isAbort, isError }) => {
      if (isAbort) {
        setStoppedLast(true);
        setStopped((ids) => new Set(ids).add(message.id));
      }
      if (!isError) return;
      // No answer came back (a refusal: the chat service stored nothing): the question's
      // text goes back into the composer, unless the member has started another.
      const last = current.at(-1);
      if (last?.role === "user") setDraft((typed) => typed || messageText(last));
      // A refusal can come from a session that closed or went stale since it was read.
      refresh();
    },
  });

  const { session, pages } = detail;
  // Someone else's chat, which they shared with the Organization: read here, never asked in. A
  // chat service older than sharing names no author: every session it serves is the reader's.
  const sharedWithYou = session.author !== undefined && !session.author.you ? session.author : null;
  const busy = status === "submitted" || status === "streaming";
  // A question that got no answer is not shown: its text is back in the composer.
  const refused = status === "error" && messages.at(-1)?.role === "user";
  // Someone else's chat is shown as the chat service holds it, so that a read that brings its
  // author's newer messages shows them: useChat owns the messages of a chat asked in here only.
  const stored = useMemo(() => toChatMessages(detail.messages), [detail.messages]);
  const shown = sharedWithYou ? stored : refused ? messages.slice(0, -1) : messages;
  // The answer on its way, once the stream has started it: the steps show in its place.
  const last = shown.at(-1);
  const answering = busy && last?.role === "assistant" ? last : undefined;
  const writing = answering !== undefined && messageText(answering) !== "";
  // The status region's words: the step under way, or the stop that ended the last answer.
  const said = busy ? stepText(steps, writing) : stoppedLast ? "You stopped this answer." : "";
  // What the Share control last said, shown below the bar and announced in the status region.
  const [shareReport, setShareReport] = useState<ShareReport | null>(null);
  useEffect(() => {
    if (shareReport === null || shareReport.kind === "failed") return;
    const timer = setTimeout(() => setShareReport(null), SHARE_REPORT_MS);
    return () => clearTimeout(timer);
  }, [shareReport]);
  // Kept from one render to the next, so that a memoised earlier message is left as it is while
  // an answer streams.
  const base = useMemo(() => orgWikiBase(orgId, repoId, fullName), [orgId, repoId, fullName]);
  const slugs = useMemo(() => new Set(pages.map((page) => page.slug)), [pages]);
  // Named by its first question, as the chat service names it, before the session is read again.
  const asked = shown.find((message) => message.role === "user");
  const title = session.title ?? (asked ? chatTitle(messageText(asked)) : null) ?? "New chat";
  const trail = [...repoTrail(fullName), { label: title }];

  /**
   * Starts a question about a wiki page in the composer, ahead of the text the member wrote, the
   * caret at the end of the text.
   */
  function askAbout(title: string) {
    const text = withAboutPage(draft, title);
    flushSync(() => setDraft(text));
    composer.current?.focus();
    composer.current?.setSelectionRange(text.length, text.length);
  }

  /** Asks `text`, unless it is empty, an answer is on its way or the chat is closed. */
  function ask(text: string): boolean {
    if (text === "" || busy || session.closed) return false;
    // The refused question leaves the chat before it is asked again.
    if (refused) setMessages(shown);
    setSteps(NO_STEPS);
    setStoppedLast(false);
    void sendMessage({ text });
    return true;
  }

  function send() {
    // While an answer is on its way the next question waits in the composer.
    if (ask(draft.trim())) setDraft("");
  }

  // A question asked from a wiki page's box is sent as the chat it started opens. It waits a
  // tick: React mounts a component twice in development, and the first mount's request would be
  // stopped as it unmounts.
  const askWaiting = useEffectEvent(() => {
    const question = takeQuestion(sessionId);
    // A question the chat cannot send stays in the composer.
    if (question !== null && !ask(question)) setDraft(question);
  });
  useEffect(() => {
    const timer = setTimeout(askWaiting, 0);
    return () => clearTimeout(timer);
  }, []);

  // A chat opened from the rail, with the focus left on nothing (the button that opened the
  // chat is gone), takes it at its heading so a screen reader says where it is. The first page
  // load keeps the skip link as the first Tab stop.
  const takeHeadingFocus = useEffectEvent(() => {
    const active = document.activeElement;
    if (moved && (active === null || active === document.body)) heading.current?.focus();
  });
  useEffect(() => takeHeadingFocus(), []);

  return (
    <Pane>
      {/* The slim bar, the messages and the composer share one column, each inset by the same
          px-3: a message needs that room inside its box (see below), and the three line up. */}
      <div className="border-b pt-4 pb-3">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-1.5 px-3">
          <div className="flex items-start justify-between gap-3">
            <PageTrail entries={trail} className="min-w-0" />
            <div className="flex shrink-0 items-center gap-2">
              {sharedWithYou || (session.title === null && shown.length === 0) ? null : (
                <ShareControl
                  orgId={orgId}
                  repoId={repoId}
                  session={session}
                  organizationName={organizationName}
                  onChange={(next) => {
                    setSession(next);
                    refreshRail();
                  }}
                  onReport={setShareReport}
                />
              )}
              <ChatsButton />
            </div>
          </div>
          <h1
            ref={heading}
            tabIndex={-1}
            className="text-2xl leading-tight wrap-break-word outline-hidden"
          >
            {title}
          </h1>
          {sharedWithYou ? (
            <p className="text-sm text-muted-foreground wrap-anywhere">
              Shared by {authorName(sharedWithYou, true)} ·{" "}
              <time dateTime={session.sharedAt ?? session.createdAt}>
                {formatUtcDay(session.sharedAt ?? session.createdAt)}
              </time>
            </p>
          ) : (
            <p className="text-sm text-muted-foreground">
              wiki of{" "}
              <code title={session.commitSha} className="font-mono">
                {session.commitSha.slice(0, 7)}
              </code>{" "}
              · <time dateTime={session.createdAt}>{formatUtcDay(session.createdAt)}</time>
            </p>
          )}
          {shareReport?.kind === "failed" ? (
            <p role="alert" className="text-sm text-destructive wrap-anywhere">
              {shareReport.text}
            </p>
          ) : shareReport?.kind === "copied" ? (
            <p className="text-sm text-muted-foreground wrap-anywhere">{shareReport.text}</p>
          ) : null}
          {!sharedWithYou && (session.closed || session.stale) ? (
            <div className="pt-1.5">
              <SessionBanner
                orgId={orgId}
                repoId={repoId}
                fullName={fullName}
                closed={session.closed}
              />
            </div>
          ) : null}
        </div>
      </div>

      <MessageScrollerProvider autoScroll>
        <MessageScroller className="min-h-0 flex-1">
          {/* The scrollbar's gutter is kept on both sides (classic scrollbars, as on Windows), so
              the column stays centred under the slim bar and above the composer. */}
          <MessageScrollerViewport className="scrollbar-gutter-both">
            {/* The content holds the messages alone, and the hint until the first one: the
                scroller keeps a new question in view by looking for it after the elements it
                already held, and when their number stays the same it goes to the first question
                it has not kept in view yet. A status line after the messages would hide each new
                question, and swapping it for another would send the reader to the first one. */}
            <MessageScrollerContent className="mx-auto w-full max-w-3xl py-6">
              {shown.length === 0 ? (
                <EmptyChat
                  fullName={fullName}
                  pages={session.closed || sharedWithYou ? [] : pages}
                  readOnly={sharedWithYou !== null}
                  onPick={askAbout}
                />
              ) : null}
              {shown.map((message) => (
                // Each question is a scroll anchor: a new one is kept in view as its answer grows.
                // An item clips what it paints to its box (content-visibility, which spares a long
                // chat the work of drawing what is off screen), so its px-3 is the room a focus
                // ring needs (2 px off an edge, 2 px wide) around a code block, a table or a link,
                // and around the Sources trigger, which reaches 8 px out of the answer's column.
                <MessageScrollerItem
                  key={message.id}
                  messageId={message.id}
                  scrollAnchor={message.role === "user"}
                  className="px-3"
                >
                  <ChatMessage
                    message={message}
                    base={base}
                    slugs={slugs}
                    fullName={fullName}
                    commitSha={session.commitSha}
                    steps={message === answering ? steps : null}
                    stopped={stopped.has(message.id)}
                  />
                </MessageScrollerItem>
              ))}
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <MessageScrollerButton />
        </MessageScroller>
      </MessageScrollerProvider>

      <div className="mx-auto flex w-full max-w-3xl flex-col gap-2 px-3 pb-4">
        {sharedWithYou ? (
          <SharedChatNotice
            orgId={orgId}
            repoId={repoId}
            fullName={fullName}
            author={sharedWithYou}
          />
        ) : null}
        {sharedWithYou ? null : (
          // The chat's one live region, there before the first question so that a screen reader
          // hears the words put into it, and mounted in a closed chat too, where its author may
          // still change who reads it. Visually hidden: the steps show in the answer's place.
          <div role="status" className="sr-only">
            <span className="block">{said}</span>
            <span className="block">
              {shareReport && shareReport.kind !== "failed" ? shareReport.text : ""}
            </span>
          </div>
        )}
        {stoppedLast && !busy && last?.role === "user" ? (
          // A stop before the stream started left no answer to say it in.
          <ChatStopped />
        ) : null}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {chatFailureMessage(error, INTERRUPTED)}
          </p>
        ) : null}
        {session.closed || sharedWithYou ? null : (
          <ChatComposer
            value={draft}
            onChange={setDraft}
            onSend={send}
            onStop={() => void stop()}
            busy={busy}
            placeholder={`Ask about ${fullName}`}
            box={composer}
          />
        )}
      </div>
    </Pane>
  );
}

/** Counts the visits to a chat, so that each one reads the session under a key of its own. */
let visits = 0;

/**
 * One Chat Session as the column beside the rail (ChatFrame): a slim bar (the breadcrumbs, the
 * chat's title, its first question or "New chat", as the page's h1, the commit and the day it
 * started, the stale or closed banner, and "Chats" where the rail is a sheet), the conversation
 * in a scroller that follows the answer as it streams, then the composer. The session is read
 * from the chat service; a question goes through useChat, whose transport posts its text only
 * (the server owns the history) and reads the answer's UI message stream, and the rail is read
 * again once the chat service has stored it. Stop, or leaving the page, aborts the request, and
 * with it the answer on the server. A session behind the wiki served now says so, and a closed
 * one is read-only. A question a wiki page's box kept for this chat is sent as it opens. Its
 * author has the Share control, which changes who reads it. A chat another member shared opens
 * read-only: who shared it and when, the messages as the chat service holds them, and in the
 * composer's place who may ask and "Start your own chat"; once its author stops sharing it, the
 * next read says it is no longer shared.
 */
export function ChatSession({
  orgId,
  repoId,
  fullName,
  sessionId,
  organizationName,
}: {
  orgId: string;
  repoId: string;
  /**
   * The repository's "owner/name" as the Workspace stores it, which the chat's text and
   * addresses name it by.
   */
  fullName: string;
  sessionId: string;
  /** The Organization's name, for the Share control's choice. */
  organizationName: string;
}) {
  // Each visit reads the session into a cache entry of its own. useChat is seeded from the
  // detail once and then owns the messages, so a detail that an earlier visit left in SWR's
  // cache would show the chat as it was then, and the read that follows could not correct it.
  const [visit] = useState(() => ++visits);
  // SWR types the error `any` unless told otherwise; the fetcher throws ApiError.
  const { data, error, mutate } = useSWR<ChatSessionDetail, unknown>(
    [chatSessionApiPath(orgId, repoId, sessionId), visit],
    () => loadChatSession(orgId, repoId, sessionId),
  );

  // A chat someone else shared, read again (on the window's focus) once they stopped sharing it:
  // the chat service now answers as for any chat that is not the reader's.
  if (
    data?.session.author?.you === false &&
    error instanceof ApiError &&
    error.code === "no_session"
  ) {
    return (
      <Pane>
        <div className="border-b pt-4 pb-3">
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-1.5 px-3">
            <div className="flex items-start justify-between gap-3">
              <PageTrail
                entries={[...repoTrail(fullName), { label: "No longer shared" }]}
                className="min-w-0"
              />
              <ChatsButton />
            </div>
            <h1 className="text-2xl leading-tight wrap-break-word">
              This chat is no longer shared.
            </h1>
          </div>
        </div>
        <div className="mx-auto flex w-full max-w-3xl flex-col items-start gap-3 px-3 py-6">
          <p role="alert" className="text-sm">
            Its author stopped sharing it, so only they can read it now.
          </p>
          <NewChatButton
            orgId={orgId}
            repoId={repoId}
            fullName={fullName}
            label="Start your own chat"
          />
        </div>
      </Pane>
    );
  }

  if (data === undefined) {
    return (
      <Pane>
        {error === undefined ? (
          <p className="mx-auto w-full max-w-3xl px-3 py-6 text-sm text-muted-foreground">
            Loading the chat…
          </p>
        ) : (
          <div className="mx-auto flex w-full max-w-3xl flex-col items-start gap-2 px-3 py-6">
            <p role="alert" className="text-sm text-destructive">
              {chatFailureMessage(error, LOAD_FAILED)}
            </p>
            <Link
              href={chatSessionsPath(fullName)}
              className="text-sm font-medium text-link underline-offset-4 hover:underline"
            >
              Open your latest chat
            </Link>
          </div>
        )}
      </Pane>
    );
  }

  return (
    <SessionView
      key={sessionId}
      orgId={orgId}
      repoId={repoId}
      fullName={fullName}
      sessionId={sessionId}
      detail={data}
      organizationName={organizationName}
      refresh={() => void mutate()}
      setSession={(session) =>
        void mutate((current) => current && { ...current, session }, { revalidate: false })
      }
    />
  );
}
