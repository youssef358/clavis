import { z } from "zod";
import { WIKI_SLUG, WIKI_SLUG_MAX_LENGTH, citation, type Citation } from "./wiki.js";

// The chat service's bodies and the data its answer stream carries, parsed by
// api-service and the web-app. Every object is strict, as in api.ts: an unknown
// key is a writer bug, and here it could be something that must never reach the
// browser (a provider's response, an answer's token usage). Dates cross as ISO
// 8601 strings in UTC, which is what JSON.stringify makes of a Date.

const uuid = z.uuid();
const timestamp = z.iso.datetime();
const wikiSlug = z.string().max(WIKI_SLUG_MAX_LENGTH).regex(WIKI_SLUG);

/** A full commit SHA as git prints it: 40 lowercase hexadecimal characters. */
const commitSha = z.string().regex(/^[0-9a-f]{40}$/);

/**
 * The longest title a Chat Session gets: its first question, cut to this many
 * characters (UTF-16 code units, what String#length counts), its ellipsis
 * included.
 */
export const CHAT_SESSION_TITLE_MAX_CHARS = 120;

const ELLIPSIS = "…";

/**
 * A session's title, from its first question: every run of whitespace (line
 * breaks included) becomes one space and the ends are trimmed. A line longer
 * than CHAT_SESSION_TITLE_MAX_CHARS keeps as many whole characters as fit
 * before an ellipsis ("…"), never half of a surrogate pair, with the space
 * before the ellipsis trimmed, so the title is at most
 * CHAT_SESSION_TITLE_MAX_CHARS long. Null for a question that is only
 * whitespace. The chat service stores it; the web-app shows it for a question
 * it has just asked, before it reads the session again.
 */
export function chatTitle(question: string): string | null {
  const line = question.replace(/\s+/g, " ").trim();
  if (line === "") return null;
  if (line.length <= CHAT_SESSION_TITLE_MAX_CHARS) return line;
  let kept = "";
  // A string iterates by code point, so an emoji is kept or dropped whole.
  for (const character of line) {
    if (kept.length + character.length > CHAT_SESSION_TITLE_MAX_CHARS - ELLIPSIS.length) break;
    kept += character;
  }
  return `${kept.trimEnd()}${ELLIPSIS}`;
}

/** The most sessions one page of a member's list returns. */
export const CHAT_SESSION_LIST_MAX = 50;

/**
 * The codes of the chat service's refusals: every JSON `{ error, message }` its
 * chat routes answer instead of a body or a stream. The service's message says
 * each one for any client; the web-app words each one for the member itself.
 */
export const CHAT_REFUSAL_CODES = [
  "invalid_body",
  "invalid_query",
  "not_in_workspace",
  "no_session",
  "no_wiki",
  "refresh_required",
  "session_closed",
  "answer_in_progress",
  "llm_config_missing",
  "chat_quota_exceeded",
  "question_budget_spent",
  "visibility_check_failed",
] as const;

/** The longest question a member may ask, in characters, once trimmed. */
export const CHAT_QUESTION_MAX_CHARS = 4_000;

/**
 * What the browser posts to ask a question: the question's text, trimmed before
 * the limits apply. Nothing else: the server owns the history it sends the model.
 */
export const chatQuestion = z.strictObject({
  text: z.string().trim().min(1).max(CHAT_QUESTION_MAX_CHARS),
});

/**
 * How an answer ended. `answered`: the model finished. `stopped`: the member
 * stopped it or left. `incomplete`: the model ended for another reason than
 * finishing, or wrote a tool call as text. `failed`: the model or its provider
 * failed. Whatever was streamed is kept in every case.
 */
export const CHAT_ANSWER_OUTCOMES = ["answered", "stopped", "incomplete", "failed"] as const;

/**
 * What an answer could read: `source`, the wiki and the code at the pinned
 * commit; `wiki_only`, the wiki alone, because the code could not be read in time.
 */
export const CHAT_SOURCE_MODES = ["source", "wiki_only"] as const;

/**
 * A page of the pinned Wiki Revision, by slug and title: one an answer read (its
 * Sources) or one an answer may link to.
 */
export const chatWikiSource = z.strictObject({
  slug: wikiSlug,
  title: z.string().min(1),
});

/** What the member is told about an answer: a stable code and a sentence. */
const chatNotice = z.strictObject({
  code: z.string().min(1),
  message: z.string().min(1),
});

/** The most entries, code ranges and wiki pages together, an answer's `reliedOn` holds. */
export const CHAT_RELIED_ON_MAX_ENTRIES = 30;

/**
 * What an answer rests on, as the model named it and Clavis checked it against
 * what the agent read: code ranges cut to the lines `read_file` returned, merged
 * and sorted as `citations` are, then the wiki pages `read_wiki_page` read, in the
 * model's order, each once, with the title the wiki gave. At least one entry and
 * at most CHAT_RELIED_ON_MAX_ENTRIES in all.
 */
export const chatReliedOn = z
  .strictObject({
    citations: z.array(citation),
    wikiPages: z.array(chatWikiSource),
  })
  .superRefine((reliedOn, ctx) => {
    const entries = reliedOn.citations.length + reliedOn.wikiPages.length;
    if (entries === 0) {
      ctx.addIssue({
        code: "custom",
        message: "an answer that relied on nothing it read has reliedOn null",
      });
    }
    if (entries > CHAT_RELIED_ON_MAX_ENTRIES) {
      ctx.addIssue({
        code: "custom",
        message: `an answer relies on at most ${CHAT_RELIED_ON_MAX_ENTRIES} sources`,
      });
    }
  });

/**
 * Whether `range` lies inside one of `read`: the same path, within one range's
 * lines.
 */
function insideRead(range: Citation, read: readonly Citation[]): boolean {
  return read.some(
    (cited) =>
      cited.path === range.path &&
      cited.startLine <= range.startLine &&
      range.endLine <= cited.endLine,
  );
}

/**
 * An answer's message metadata, sent with the stream's finish part and stored on
 * the answer's row. `citations` are the `read_file` ranges the agent read, sorted
 * by path and then by line, the overlapping or adjacent ranges of a file merged
 * into one; `wikiPages` the pages it read with `read_wiki_page`, first read
 * first, each once. `notice` is null exactly when the answer finished and read
 * the code; otherwise it says what happened, in words for the member, never a
 * provider's response. `wikiOnly` says why the code could not be read, set
 * exactly when the answer read the wiki only, whatever its outcome: a stopped or
 * failed wiki-only answer's notice says what happened to it, and this what it
 * could read. Answers stored before it existed do not have it, nor does an
 * answer that failed before it knew whether it could read the code. `reliedOn`
 * is what the answer rests on (chatReliedOn), every entry inside `citations` or
 * `wikiPages`; null when the answer had no complete answer call, or when nothing
 * the model named was read, and absent on answers stored before it existed.
 */
export const chatAnswerMetadata = z
  .strictObject({
    outcome: z.enum(CHAT_ANSWER_OUTCOMES),
    mode: z.enum(CHAT_SOURCE_MODES),
    citations: z.array(citation),
    wikiPages: z.array(chatWikiSource),
    notice: chatNotice.nullable(),
    wikiOnly: chatNotice.nullable().optional(),
    reliedOn: chatReliedOn.nullable().optional(),
  })
  .superRefine((metadata, ctx) => {
    const reliedOn = metadata.reliedOn ?? null;
    reliedOn?.citations.forEach((range, index) => {
      if (!insideRead(range, metadata.citations)) {
        ctx.addIssue({
          code: "custom",
          path: ["reliedOn", "citations", index],
          message: "an answer relies only on lines it read",
        });
      }
    });
    const reliedPages = new Set<string>();
    reliedOn?.wikiPages.forEach((page, index) => {
      const read = metadata.wikiPages.some(
        (readPage) => readPage.slug === page.slug && readPage.title === page.title,
      );
      if (!read || reliedPages.has(page.slug)) {
        ctx.addIssue({
          code: "custom",
          path: ["reliedOn", "wikiPages", index],
          message: "an answer relies only on wiki pages it read, each once",
        });
      }
      reliedPages.add(page.slug);
    });
    if (
      metadata.wikiOnly !== undefined &&
      (metadata.wikiOnly !== null) !== (metadata.mode === "wiki_only")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["wikiOnly"],
        message: "an answer says why it read the wiki only exactly when it did",
      });
    }
    const clean = metadata.outcome === "answered" && metadata.mode === "source";
    if (clean && metadata.notice !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["notice"],
        message: "an answer that finished from the source has nothing to report",
      });
    }
    if (!clean && metadata.notice === null) {
      ctx.addIssue({
        code: "custom",
        path: ["notice"],
        message: "an answer that did not finish from the source tells the member why",
      });
    }
    const seen = new Set<string>();
    metadata.wikiPages.forEach((page, index) => {
      if (seen.has(page.slug)) {
        ctx.addIssue({
          code: "custom",
          path: ["wikiPages", index, "slug"],
          message: `the page "${page.slug}" is listed once`,
        });
      }
      seen.add(page.slug);
    });
  });

/**
 * One read of the answer agent, as a `reading` step names it: the lines
 * `read_file` returned, with the path and range its ledger records, or a page
 * `read_wiki_page` read, with the title the wiki gave it.
 */
export const chatRead = z.union([
  z
    .strictObject({
      kind: z.literal("file"),
      path: z.string().min(1),
      startLine: z.int().min(1),
      endLine: z.int().min(1),
    })
    .refine((read) => read.endLine >= read.startLine, {
      path: ["endLine"],
      message: "a read ends at or after its first line",
    }),
  z.strictObject({
    kind: z.literal("wiki"),
    slug: wikiSlug,
    title: z.string().min(1),
  }),
]);

/**
 * The transient `data-status` part the stream sends while an answer is on its
 * way: the checkout being made ready, then the model answering (`mode` is null
 * until it is known whether the answer reads the code); then, while the agent
 * works, one `reading` part per successful read and one `searching` part per
 * search (`list_dir`, `glob` or `grep`). None of them is stored.
 */
export const chatStatusData = z.union([
  z.strictObject({
    phase: z.enum(["preparing_source", "answering"]),
    mode: z.enum(CHAT_SOURCE_MODES).nullable(),
  }),
  z.strictObject({ phase: z.literal("reading"), read: chatRead }),
  z.strictObject({ phase: z.literal("searching") }),
]);

/** One stored message of a Chat Session. Only an answer has metadata. */
export const chatMessageView = z
  .strictObject({
    id: uuid,
    role: z.enum(["user", "assistant"]),
    text: z.string(),
    metadata: chatAnswerMetadata.nullable(),
    createdAt: timestamp,
  })
  .superRefine((message, ctx) => {
    if (message.role === "user" && message.metadata !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["metadata"],
        message: "a question carries no answer metadata",
      });
    }
    if (message.role === "assistant" && message.metadata === null) {
      ctx.addIssue({
        code: "custom",
        path: ["metadata"],
        message: "an answer carries its metadata",
      });
    }
  });

/**
 * A Chat Session as its member's list shows it. `title` is the first question,
 * null until one is asked. `stale`: the repository now serves another Wiki
 * Revision than the pinned one. `closed`: the pinned revision is no longer
 * published, so the session is read only.
 */
export const chatSessionSummary = z.strictObject({
  sessionId: uuid,
  revisionId: uuid,
  commitSha,
  title: z.string().min(1).max(CHAT_SESSION_TITLE_MAX_CHARS).nullable(),
  createdAt: timestamp,
  lastMessageAt: timestamp,
  stale: z.boolean(),
  closed: z.boolean(),
  /**
   * When its author shared it with the Organization, whose members then read it; null while it
   * is private to its author. Absent from a chat service older than sharing.
   */
  sharedAt: timestamp.nullable().optional(),
  /**
   * Who started it: their name (null when their account no longer exists), whether they are the
   * reader, and whether they have left the Organization since (their shared chats stay). Absent
   * from a chat service older than sharing, whose every session is the reader's own.
   */
  author: z
    .strictObject({ name: z.string().nullable(), you: z.boolean(), former: z.boolean() })
    .optional(),
});

/** The body that shares a Chat Session with the Organization, or stops sharing it. */
export const chatSharingInput = z.strictObject({ shared: z.boolean() });

/**
 * One page of the member's Chat Sessions on one repository, newest activity
 * first, and what a new session would pin now: null when the repository serves
 * no wiki. `nextCursor` asks for the next page (`?cursor=`); null on the last
 * page. It is optional so that a web-app, deployed first, still reads the list
 * of a chat service that does not page it yet: such a list is one page.
 */
export const chatSessionList = z.strictObject({
  sessions: z.array(chatSessionSummary).max(CHAT_SESSION_LIST_MAX),
  current: z.strictObject({ revisionId: uuid, commitSha }).nullable(),
  nextCursor: z.string().min(1).nullable().optional(),
});

/**
 * One Chat Session with its messages, oldest first, and the pinned revision's
 * pages in position order, against which an answer's wiki links are resolved.
 */
export const chatSessionDetail = z.strictObject({
  repo: z.strictObject({ repoId: uuid, fullName: z.string().min(1) }),
  session: chatSessionSummary,
  pages: z.array(chatWikiSource),
  messages: z.array(chatMessageView),
});

export type ChatRefusalCode = (typeof CHAT_REFUSAL_CODES)[number];
export type ChatQuestion = z.infer<typeof chatQuestion>;
export type ChatAnswerOutcome = (typeof CHAT_ANSWER_OUTCOMES)[number];
export type ChatSourceMode = (typeof CHAT_SOURCE_MODES)[number];
export type ChatWikiSource = z.infer<typeof chatWikiSource>;
export type ChatReliedOn = z.infer<typeof chatReliedOn>;
export type ChatAnswerMetadata = z.infer<typeof chatAnswerMetadata>;
export type ChatRead = z.infer<typeof chatRead>;
export type ChatStatusData = z.infer<typeof chatStatusData>;
export type ChatMessageView = z.infer<typeof chatMessageView>;
export type ChatSessionSummary = z.infer<typeof chatSessionSummary>;
export type ChatSessionList = z.infer<typeof chatSessionList>;
export type ChatSessionDetail = z.infer<typeof chatSessionDetail>;
