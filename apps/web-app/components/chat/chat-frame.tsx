"use client";

import { CHAT_SESSION_LIST_MAX, type ChatSessionList } from "@clavis/shared";
import { useParams } from "next/navigation";
import { type ReactNode, createContext, useContext, useMemo, useRef, useState } from "react";
import useSWRInfinite from "swr/infinite";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { chatFailureMessage, chatSessionsApiPath, sharedChatsApiPath } from "@/lib/chat";
import { listChatSessions, listSharedChatSessions } from "@/lib/chat-api";
import { ChatRail, type RailList } from "./chat-rail";

/** The chats the rail shows first; "Show more" reads CHAT_SESSION_LIST_MAX more at a time. */
export const RAIL_FIRST_PAGE = 20;

/** Shown when something other than the chat service's answer failed (a bug, never expected). */
const UNEXPECTED = "Clavis could not read your chats. Try again in a moment.";
/** The same, for the list of the chats others shared. */
const UNEXPECTED_SHARED = "Clavis could not read the shared chats. Try again in a moment.";

interface ChatFrameControls {
  /** Opens the rail's sheet, below 1,024 px; null outside the frame. */
  openRail: (() => void) | null;
  /** Reads both lists again, after a question or a change of who reads a chat has changed them. */
  refreshRail: () => void;
  /** Whether the member has moved to another chat since the frame first drew. */
  moved: boolean;
}

const ChatFrameContext = createContext<ChatFrameControls>({
  openRail: null,
  refreshRail: () => undefined,
  moved: false,
});

/** The frame's controls, for the chat it holds; inert outside a frame. */
export function useChatFrame(): ChatFrameControls {
  return useContext(ChatFrameContext);
}

/** A page of a list as SWR keys it: the chat service's path, the page size, the cursor. */
type PageKey = readonly [path: string, limit: number, cursor: string | null];

/**
 * One of the rail's lists, read from the chat service at `path` in pages: the first
 * RAIL_FIRST_PAGE, then CHAT_SESSION_LIST_MAX at a time. `refresh` reads every page again.
 */
function useRailList(
  path: string,
  read: (page: { limit: number; cursor: string | null }) => Promise<ChatSessionList>,
  unexpected: string,
): {
  list: RailList;
  pages: ChatSessionList[] | undefined;
  refresh: () => Promise<unknown>;
} {
  const { data, error, size, setSize, isValidating, mutate } = useSWRInfinite<
    ChatSessionList,
    unknown,
    (index: number, previous: ChatSessionList | null) => PageKey | null
  >(
    (index, previous) => {
      const cursor = previous?.nextCursor ?? null;
      if (previous !== null && cursor === null) return null;
      return [path, index === 0 ? RAIL_FIRST_PAGE : CHAT_SESSION_LIST_MAX, cursor];
    },
    ([, limit, cursor]) => read({ limit, cursor }),
  );

  // A chat that moved between two pages' reads shows once.
  const sessions = data && [
    ...new Map(
      data.flatMap((page) => page.sessions).map((session) => [session.sessionId, session]),
    ).values(),
  ];
  return {
    list: {
      sessions,
      failure: error === undefined ? null : chatFailureMessage(error, unexpected),
      more: (data?.at(-1)?.nextCursor ?? null) !== null,
      showMore: () => void setSize((data?.length ?? 0) + 1),
      loadingMore: isValidating && data !== undefined && data.length < size,
    },
    pages: data,
    // SWR's own, which keeps its identity from one render to the next.
    refresh: mutate,
  };
}

/**
 * A repository's chat pages under the Organization's header, as tall as the window: the rail
 * of the member's chats and of the chats others shared with the Organization beside the page
 * (`children`, a chat or the chat address). From 1,024 px the rail is a column of its own; below,
 * a sheet that the page's "Chats" button opens
 * (useChatFrame), closed again when another chat opens, and giving the focus back to the
 * element that had it when it opened. The rail reads each of its two lists from the chat service
 * in pages, the first RAIL_FIRST_PAGE and then CHAT_SESSION_LIST_MAX at a time. The first page
 * of each is read again, and each later one whose place it moved, when the window regains focus
 * or the frame mounts over a cached list; every page of both, when the chat asks (refreshRail).
 */
export function ChatFrame({
  orgId,
  repoId,
  fullName,
  children,
}: {
  orgId: string;
  repoId: string;
  fullName: string;
  children: ReactNode;
}) {
  const params = useParams<{ sessionId?: string }>();
  const openId = params.sessionId ?? null;
  const [open, setOpen] = useState(false);
  // The chat open when the frame first drew: moving off it is what `moved` reports.
  const [firstId] = useState(() => openId);
  const moved = openId !== firstId;
  // The element that had the focus when the sheet opened, which gets it back on close.
  const opener = useRef<HTMLElement | null>(null);
  // The sheet closes whenever another chat opens, so that coming back to a chat finds it closed.
  const [sheetFor, setSheetFor] = useState(openId);
  if (sheetFor !== openId) {
    setSheetFor(openId);
    setOpen(false);
  }

  const yours = useRailList(
    chatSessionsApiPath(orgId, repoId),
    (page) => listChatSessions(orgId, repoId, page),
    UNEXPECTED,
  );
  const shared = useRailList(
    sharedChatsApiPath(orgId, repoId),
    (page) => listSharedChatSessions(orgId, repoId, page),
    UNEXPECTED_SHARED,
  );
  const refreshYours = yours.refresh;
  const refreshShared = shared.refresh;
  /** The rail; `onNavigate` runs when a chat in it is picked. */
  const railWith = (onNavigate?: () => void) => (
    <ChatRail
      orgId={orgId}
      repoId={repoId}
      fullName={fullName}
      openId={openId}
      noWiki={yours.pages?.[0]?.current === null}
      yours={yours.list}
      shared={shared.list}
      onNavigate={onNavigate}
    />
  );

  const controls = useMemo<ChatFrameControls>(
    () => ({
      openRail: () => {
        opener.current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
        setOpen(true);
      },
      refreshRail: () => {
        void refreshYours();
        void refreshShared();
      },
      moved,
    }),
    [refreshYours, refreshShared, moved],
  );

  return (
    <ChatFrameContext value={controls}>
      <div
        data-pane="full"
        className="grid h-[calc(100dvh-var(--org-header-height))] min-h-0 grid-cols-1 lg:grid-cols-[17rem_minmax(0,1fr)]"
      >
        <nav
          aria-label="Chats"
          className="hidden min-h-0 overflow-y-auto border-r bg-card px-2 py-5 lg:block"
        >
          {railWith()}
        </nav>
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetContent
            side="left"
            className="overflow-y-auto px-2 py-5"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              // A button of a chat that is gone is not in the page: the new chat's heading
              // takes the focus instead.
              const target = opener.current;
              if (target?.isConnected) target.focus();
            }}
          >
            <SheetHeader className="sr-only">
              <SheetTitle>Chats</SheetTitle>
            </SheetHeader>
            <nav aria-label="Chats">{railWith(() => setOpen(false))}</nav>
          </SheetContent>
        </Sheet>
        <div className="flex min-h-0 flex-col">{children}</div>
      </div>
    </ChatFrameContext>
  );
}
