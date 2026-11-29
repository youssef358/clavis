import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  CHAT_ANSWER_OUTCOMES,
  CHAT_REFUSAL_CODES,
  CHAT_QUESTION_MAX_CHARS,
  CHAT_RELIED_ON_MAX_ENTRIES,
  CHAT_SESSION_TITLE_MAX_CHARS,
  CHAT_SOURCE_MODES,
  chatAnswerMetadata,
  chatMessageView,
  chatQuestion,
  chatReliedOn,
  chatSessionDetail,
  chatSessionList,
  chatSessionSummary,
  chatStatusData,
  chatTitle,
  chatWikiSource,
} from "../src/index.js";

const AT = "2026-11-13T09:30:00.000Z";
const LATER = "2026-11-13T09:31:12.408Z";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const REPO_ID = "8a1f0c52-5d0e-4a8e-9a4c-2f1f8f7f6b11";
const REVISION_ID = "0b7c6a8e-1a2b-4c3d-8e9f-0a1b2c3d4e5f";
const SESSION_ID = "3c2b1a0f-9e8d-4c7b-a6f5-e4d3c2b1a0f9";
const QUESTION_ID = "6f5e4d3c-2b1a-4f0e-9d8c-7b6a59483726";
const ANSWER_ID = "7a6f5e4d-3c2b-4a1f-8e9d-8c7b6a594837";

const routing = { slug: "request-routing", title: "Request routing" };

/** An answer that finished and read the code: the one case with no notice. */
const answered = {
  outcome: "answered",
  mode: "source",
  citations: [{ path: "src/router.ts", startLine: 12, endLine: 40 }],
  wikiPages: [routing, { slug: "overview", title: "Overview" }],
  notice: null,
};

const checkoutPending = {
  code: "checkout_pending",
  message: "The code was not ready in time, so this answer comes from the wiki only.",
};

const question = {
  id: QUESTION_ID,
  role: "user",
  text: "How does a request find its handler?",
  metadata: null,
  createdAt: AT,
};

const answer = {
  id: ANSWER_ID,
  role: "assistant",
  text: "The router matches it first; see [Request routing](./request-routing).",
  metadata: answered,
  createdAt: LATER,
};

const summary = {
  sessionId: SESSION_ID,
  revisionId: REVISION_ID,
  commitSha: SHA,
  title: "How does a request find its handler?",
  createdAt: AT,
  lastMessageAt: LATER,
  stale: false,
  closed: false,
};

const detail = {
  repo: { repoId: REPO_ID, fullName: "acme/widgets" },
  session: summary,
  pages: [{ slug: "overview", title: "Overview" }, routing],
  messages: [question, answer],
};

/** Every chat schema with a realistic body, as the chat service sends it. */
const strict: Array<{ name: string; schema: z.ZodType; sample: Record<string, unknown> }> = [
  { name: "chatQuestion", schema: chatQuestion, sample: { text: question.text } },
  { name: "chatWikiSource", schema: chatWikiSource, sample: routing },
  { name: "chatAnswerMetadata", schema: chatAnswerMetadata, sample: answered },
  {
    name: "chatStatusData",
    schema: chatStatusData,
    sample: { phase: "answering", mode: "source" },
  },
  { name: "chatMessageView", schema: chatMessageView, sample: answer },
  { name: "chatSessionSummary", schema: chatSessionSummary, sample: summary },
  {
    name: "chatSessionList",
    schema: chatSessionList,
    sample: { sessions: [summary], current: { revisionId: REVISION_ID, commitSha: SHA } },
  },
  { name: "chatSessionDetail", schema: chatSessionDetail, sample: detail },
];

/** Whether `schema` accepts `value`. */
function accepts(schema: z.ZodType, value: unknown): boolean {
  return schema.safeParse(value).success;
}

describe("strict chat schemas", () => {
  it.each(strict)("$name accepts a realistic body unchanged", ({ schema, sample }) => {
    expect(schema.parse(sample)).toEqual(sample);
  });

  it.each(strict)("$name rejects an extra key", ({ schema, sample }) => {
    expect(accepts(schema, { ...sample, extra: true })).toBe(false);
  });

  it("rejects an extra key in a nested object", () => {
    const withUsage = { ...answer, metadata: { ...answered, tokenUsage: { inputTokens: 1 } } };
    expect(accepts(chatMessageView, withUsage)).toBe(false);
    const withDetail = {
      ...answered,
      mode: "wiki_only",
      notice: { ...checkoutPending, detail: "x" },
    };
    expect(accepts(chatAnswerMetadata, withDetail)).toBe(false);
    const withSha = { ...answered, citations: [{ ...answered.citations[0], sha: SHA }] };
    expect(accepts(chatAnswerMetadata, withSha)).toBe(false);
    const current = { revisionId: REVISION_ID, commitSha: SHA, scope: "public" };
    expect(accepts(chatSessionList, { sessions: [], current })).toBe(false);
    expect(
      accepts(chatSessionDetail, { ...detail, repo: { ...detail.repo, private: false } }),
    ).toBe(false);
    expect(accepts(chatSessionDetail, { ...detail, pages: [{ ...routing, position: 2 }] })).toBe(
      false,
    );
  });
});

describe("chatQuestion", () => {
  it("trims the question", () => {
    expect(chatQuestion.parse({ text: "  How is a page cited?\n" })).toEqual({
      text: "How is a page cited?",
    });
  });

  it("rejects an empty or blank question, and anything but text", () => {
    for (const body of [{ text: "" }, { text: " \n\t " }, {}, { text: 42 }]) {
      expect(accepts(chatQuestion, body)).toBe(false);
    }
  });

  it("holds at most CHAT_QUESTION_MAX_CHARS characters once trimmed", () => {
    expect(CHAT_QUESTION_MAX_CHARS).toBe(4_000);
    const longest = "q".repeat(CHAT_QUESTION_MAX_CHARS);
    expect(accepts(chatQuestion, { text: longest })).toBe(true);
    expect(accepts(chatQuestion, { text: `  ${longest}\n` })).toBe(true);
    expect(accepts(chatQuestion, { text: `${longest}q` })).toBe(false);
  });

  it("refuses history or a role: the server owns the conversation", () => {
    expect(accepts(chatQuestion, { text: "Why?", messages: [] })).toBe(false);
    expect(accepts(chatQuestion, { text: "Why?", role: "user" })).toBe(false);
  });
});

describe("CHAT_REFUSAL_CODES", () => {
  it("lists every refusal the chat routes answer", () => {
    expect(CHAT_REFUSAL_CODES).toEqual([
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
    ]);
  });
});

describe("chatAnswerMetadata", () => {
  it("lists every outcome and source mode", () => {
    expect(CHAT_ANSWER_OUTCOMES).toEqual(["answered", "stopped", "incomplete", "failed"]);
    expect(CHAT_SOURCE_MODES).toEqual(["source", "wiki_only"]);
  });

  it("carries a notice exactly when the answer did not finish from the source", () => {
    for (const outcome of CHAT_ANSWER_OUTCOMES) {
      for (const mode of CHAT_SOURCE_MODES) {
        const clean = outcome === "answered" && mode === "source";
        const label = `${outcome} in ${mode}`;
        const silent = { ...answered, outcome, mode, notice: null };
        const told = { ...answered, outcome, mode, notice: checkoutPending };
        expect(accepts(chatAnswerMetadata, silent), label).toBe(clean);
        expect(accepts(chatAnswerMetadata, told), label).toBe(!clean);
      }
    }
  });

  it("says why it read the wiki only exactly when it did, whatever its outcome", () => {
    const stopped = { code: "stopped", message: "This answer was stopped before it finished." };
    const wikiOnlyStopped = {
      ...answered,
      outcome: "stopped",
      mode: "wiki_only",
      notice: stopped,
      wikiOnly: checkoutPending,
    };
    expect(accepts(chatAnswerMetadata, wikiOnlyStopped)).toBe(true);
    expect(accepts(chatAnswerMetadata, { ...wikiOnlyStopped, wikiOnly: null })).toBe(false);
    expect(accepts(chatAnswerMetadata, { ...answered, wikiOnly: null })).toBe(true);
    expect(accepts(chatAnswerMetadata, { ...answered, wikiOnly: checkoutPending })).toBe(false);
    // Stored before the field existed.
    expect(accepts(chatAnswerMetadata, { ...wikiOnlyStopped, wikiOnly: undefined })).toBe(true);
  });

  it("rejects a notice with an empty code or message", () => {
    const failed = { ...answered, outcome: "failed" };
    expect(accepts(chatAnswerMetadata, { ...failed, notice: { code: "", message: "m" } })).toBe(
      false,
    );
    expect(accepts(chatAnswerMetadata, { ...failed, notice: { code: "c", message: "" } })).toBe(
      false,
    );
  });

  it("rejects an unknown outcome or mode", () => {
    expect(accepts(chatAnswerMetadata, { ...answered, outcome: "refused" })).toBe(false);
    expect(accepts(chatAnswerMetadata, { ...answered, mode: "code_only" })).toBe(false);
  });

  it("reads citations through the shared citation schema", () => {
    const reversed = { path: "src/router.ts", startLine: 40, endLine: 12 };
    expect(accepts(chatAnswerMetadata, { ...answered, citations: [reversed] })).toBe(false);
    expect(accepts(chatAnswerMetadata, { ...answered, citations: [], wikiPages: [] })).toBe(true);
  });

  it("lists each wiki page read once", () => {
    const twice = { ...answered, wikiPages: [routing, { ...routing, title: "Routing" }] };
    expect(accepts(chatAnswerMetadata, twice)).toBe(false);
  });
});

describe("chatAnswerMetadata's reliedOn", () => {
  const relied = {
    citations: [{ path: "src/router.ts", startLine: 20, endLine: 31 }],
    wikiPages: [routing],
  };

  it("is optional, so an answer stored before it still parses, and null when nothing survived", () => {
    expect(accepts(chatAnswerMetadata, answered)).toBe(true);
    expect(accepts(chatAnswerMetadata, { ...answered, reliedOn: null })).toBe(true);
    expect(chatAnswerMetadata.parse({ ...answered, reliedOn: relied })).toEqual({
      ...answered,
      reliedOn: relied,
    });
    expect(accepts(chatReliedOn, relied)).toBe(true);
  });

  it("holds only lines the answer read: inside one read range of the same file", () => {
    for (const range of [
      { path: "src/router.ts", startLine: 12, endLine: 40 },
      { path: "src/router.ts", startLine: 40, endLine: 40 },
    ]) {
      const reliedOn = { citations: [range], wikiPages: [] };
      expect(accepts(chatAnswerMetadata, { ...answered, reliedOn })).toBe(true);
    }
    for (const range of [
      { path: "src/router.ts", startLine: 11, endLine: 20 },
      { path: "src/router.ts", startLine: 30, endLine: 41 },
      { path: "src/table.ts", startLine: 12, endLine: 20 },
    ]) {
      const reliedOn = { citations: [range], wikiPages: [] };
      const label = `${range.path} ${range.startLine}-${range.endLine}`;
      expect(accepts(chatAnswerMetadata, { ...answered, reliedOn }), label).toBe(false);
    }
    // Two read ranges of one file with a gap: a range must lie inside one of them.
    const gapped = {
      ...answered,
      citations: [
        { path: "src/router.ts", startLine: 12, endLine: 20 },
        { path: "src/router.ts", startLine: 30, endLine: 40 },
      ],
    };
    const across = {
      citations: [{ path: "src/router.ts", startLine: 15, endLine: 35 }],
      wikiPages: [],
    };
    const inSecond = {
      citations: [{ path: "src/router.ts", startLine: 31, endLine: 40 }],
      wikiPages: [],
    };
    expect(accepts(chatAnswerMetadata, { ...gapped, reliedOn: across }), "across the gap").toBe(
      false,
    );
    expect(accepts(chatAnswerMetadata, { ...gapped, reliedOn: inSecond }), "inside 30-40").toBe(
      true,
    );
  });

  it("holds only wiki pages the answer read, with the title the wiki gave, each once", () => {
    const unread = { citations: [], wikiPages: [{ slug: "storage", title: "Storage" }] };
    const retitled = { citations: [], wikiPages: [{ ...routing, title: "Routing" }] };
    const twice = { citations: [], wikiPages: [routing, routing] };
    for (const reliedOn of [unread, retitled, twice]) {
      expect(accepts(chatAnswerMetadata, { ...answered, reliedOn })).toBe(false);
    }
  });

  it("holds at least one entry and at most CHAT_RELIED_ON_MAX_ENTRIES", () => {
    expect(CHAT_RELIED_ON_MAX_ENTRIES).toBe(30);
    expect(accepts(chatReliedOn, { citations: [], wikiPages: [] })).toBe(false);
    const lines = (count: number) =>
      Array.from({ length: count }, (_, at) => ({
        path: "src/router.ts",
        startLine: 12 + at,
        endLine: 12 + at,
      }));
    expect(accepts(chatReliedOn, { citations: lines(29), wikiPages: [routing] })).toBe(true);
    expect(accepts(chatReliedOn, { citations: lines(30), wikiPages: [routing] })).toBe(false);
  });

  it("is strict, like the rest of the metadata", () => {
    const withTitle = { ...relied, citations: [{ ...relied.citations[0], title: "x" }] };
    expect(accepts(chatAnswerMetadata, { ...answered, reliedOn: { ...relied, extra: 1 } })).toBe(
      false,
    );
    expect(accepts(chatAnswerMetadata, { ...answered, reliedOn: withTitle })).toBe(false);
  });
});

describe("wiki slugs", () => {
  it("rejects a slug the pipeline cannot write, wherever a page is named", () => {
    for (const slug of ["Request-Routing", "a_b", "", "a".repeat(61), "../x", "./overview"]) {
      const page = { ...routing, slug };
      expect(accepts(chatWikiSource, page), slug).toBe(false);
      expect(accepts(chatAnswerMetadata, { ...answered, wikiPages: [page] }), slug).toBe(false);
      expect(accepts(chatSessionDetail, { ...detail, pages: [page] }), slug).toBe(false);
    }
    expect(accepts(chatWikiSource, { ...routing, slug: "a".repeat(60) })).toBe(true);
  });

  it("rejects a page with no title", () => {
    expect(accepts(chatWikiSource, { ...routing, title: "" })).toBe(false);
  });
});

describe("chatStatusData", () => {
  it("accepts the preparing phase before the mode is known, and answering in either mode", () => {
    for (const status of [
      { phase: "preparing_source", mode: null },
      { phase: "answering", mode: "source" },
      { phase: "answering", mode: "wiki_only" },
    ]) {
      expect(chatStatusData.parse(status)).toEqual(status);
    }
  });

  it("rejects an unknown phase or mode", () => {
    expect(accepts(chatStatusData, { phase: "cloning", mode: null })).toBe(false);
    expect(accepts(chatStatusData, { phase: "answering", mode: "code" })).toBe(false);
    expect(accepts(chatStatusData, { phase: "answering" })).toBe(false);
  });

  it("names a read: the lines of a file, or a wiki page by its slug and title", () => {
    for (const status of [
      {
        phase: "reading",
        read: { kind: "file", path: "src/router.ts", startLine: 1, endLine: 80 },
      },
      { phase: "reading", read: { kind: "file", path: "README.md", startLine: 7, endLine: 7 } },
      { phase: "reading", read: { kind: "wiki", ...routing } },
      { phase: "searching" },
    ]) {
      expect(chatStatusData.parse(status)).toEqual(status);
    }
  });

  it("rejects a read that is not a range of lines or a page of the wiki", () => {
    const file = { kind: "file", path: "src/router.ts", startLine: 12, endLine: 40 };
    for (const read of [
      { ...file, endLine: 11 },
      { ...file, startLine: 0 },
      { ...file, startLine: 1.5 },
      { ...file, path: "" },
      { kind: "wiki", slug: "Not a slug", title: "Request routing" },
      { kind: "wiki", ...routing, title: "" },
      { kind: "grep", pattern: "route" },
      { ...file, kind: "wiki" },
    ]) {
      expect(accepts(chatStatusData, { phase: "reading", read })).toBe(false);
    }
  });

  it("keeps each phase to its own fields", () => {
    expect(accepts(chatStatusData, { phase: "reading", mode: "source" })).toBe(false);
    expect(accepts(chatStatusData, { phase: "searching", mode: null })).toBe(false);
    expect(
      accepts(chatStatusData, {
        phase: "searching",
        read: { kind: "wiki", ...routing },
      }),
    ).toBe(false);
    expect(
      accepts(chatStatusData, {
        phase: "answering",
        mode: "source",
        read: { kind: "wiki", ...routing },
      }),
    ).toBe(false);
  });
});

describe("chatMessageView", () => {
  it("accepts a question with no metadata, and an answer that streamed nothing before failing", () => {
    expect(chatMessageView.parse(question)).toEqual(question);
    const failed = {
      ...answer,
      text: "",
      metadata: {
        ...answered,
        outcome: "failed",
        citations: [],
        wikiPages: [],
        notice: { code: "llm_unavailable", message: "The model could not be reached. Try again." },
      },
    };
    expect(chatMessageView.parse(failed)).toEqual(failed);
  });

  it("gives metadata to answers only", () => {
    expect(accepts(chatMessageView, { ...question, metadata: answered })).toBe(false);
    expect(accepts(chatMessageView, { ...answer, metadata: null })).toBe(false);
  });

  it("rejects another role, an id that is not a uuid and a date that is not ISO 8601", () => {
    expect(accepts(chatMessageView, { ...question, role: "system" })).toBe(false);
    expect(accepts(chatMessageView, { ...question, id: "message-1" })).toBe(false);
    for (const createdAt of [new Date(), "2026-11-13", "2026-11-13 09:30:00+00"]) {
      expect(accepts(chatMessageView, { ...question, createdAt })).toBe(false);
    }
  });
});

describe("chatSessionSummary", () => {
  it("accepts a session with no question yet, stale or closed", () => {
    for (const session of [
      { ...summary, title: null },
      { ...summary, stale: true },
      { ...summary, stale: true, closed: true },
    ]) {
      expect(chatSessionSummary.parse(session)).toEqual(session);
    }
  });

  it("names the pinned commit by its full lowercase SHA", () => {
    for (const commitSha of [
      SHA.toUpperCase(),
      SHA.slice(0, 39),
      `${SHA}0`,
      SHA.slice(0, 7),
      `${SHA.slice(0, 39)}g`,
      `${SHA}${SHA.slice(0, 24)}`,
      "",
    ]) {
      expect(accepts(chatSessionSummary, { ...summary, commitSha }), commitSha).toBe(false);
      const current = { revisionId: REVISION_ID, commitSha };
      expect(accepts(chatSessionList, { sessions: [], current }), commitSha).toBe(false);
    }
  });

  it("keeps a title of 1 to 120 characters", () => {
    expect(accepts(chatSessionSummary, { ...summary, title: "t".repeat(120) })).toBe(true);
    expect(accepts(chatSessionSummary, { ...summary, title: "t".repeat(121) })).toBe(false);
    expect(accepts(chatSessionSummary, { ...summary, title: "" })).toBe(false);
  });

  it("rejects ids that are not uuids", () => {
    expect(accepts(chatSessionSummary, { ...summary, sessionId: "session-1" })).toBe(false);
    expect(accepts(chatSessionSummary, { ...summary, revisionId: "" })).toBe(false);
  });
});

describe("chatSessionList", () => {
  it("has no current revision when the repository serves no wiki", () => {
    const empty = { sessions: [], current: null };
    expect(chatSessionList.parse(empty)).toEqual(empty);
  });

  it("lists at most 50 sessions a page", () => {
    const sessions = (count: number) => Array.from({ length: count }, () => summary);
    expect(accepts(chatSessionList, { sessions: sessions(50), current: null })).toBe(true);
    expect(accepts(chatSessionList, { sessions: sessions(51), current: null })).toBe(false);
  });

  it("names the next page with a cursor, null on the last page, absent from an older service", () => {
    for (const nextCursor of ["MjAyNi0xMS0yMFQxMDowMDowMC4xMjM0NTZafGFiYw", null]) {
      const page = { sessions: [summary], current: null, nextCursor };
      expect(chatSessionList.parse(page)).toEqual(page);
    }
    expect(chatSessionList.parse({ sessions: [], current: null })).toEqual({
      sessions: [],
      current: null,
    });
    expect(accepts(chatSessionList, { sessions: [], current: null, nextCursor: "" })).toBe(false);
  });
});

describe("chatTitle", () => {
  it("puts the question on one line", () => {
    expect(chatTitle("  How does the repo cache\nevict\t\tcheckouts?  ")).toBe(
      "How does the repo cache evict checkouts?",
    );
    expect(chatTitle(" \n\t ")).toBeNull();
  });

  it("keeps a line of CHAT_SESSION_TITLE_MAX_CHARS whole and cuts a longer one before an ellipsis", () => {
    const exact = "a".repeat(CHAT_SESSION_TITLE_MAX_CHARS);
    expect(chatTitle(exact)).toBe(exact);
    expect(chatTitle("a".repeat(200))).toBe(`${"a".repeat(119)}…`);
    // No space is left before the ellipsis.
    expect(chatTitle(`${"a".repeat(118)} ${"b".repeat(50)}`)).toBe(`${"a".repeat(118)}…`);
  });

  it("never splits a character in half", () => {
    // Each emoji is two UTF-16 code units: 59 of them and the ellipsis make 119.
    const title = chatTitle("😀".repeat(100));
    expect(title).toBe(`${"😀".repeat(59)}…`);
    expect(title!.length).toBeLessThanOrEqual(CHAT_SESSION_TITLE_MAX_CHARS);
  });

  it("is a title chatSessionSummary accepts", () => {
    expect(chatSessionSummary.shape.title.parse(chatTitle("why ".repeat(100)))).toHaveLength(
      CHAT_SESSION_TITLE_MAX_CHARS,
    );
  });
});

describe("chatSessionDetail", () => {
  it("reads every message through chatMessageView", () => {
    const broken = { ...answer, metadata: { ...answered, notice: checkoutPending } };
    expect(accepts(chatSessionDetail, { ...detail, messages: [question, broken] })).toBe(false);
    expect(accepts(chatSessionDetail, { ...detail, messages: [] })).toBe(true);
  });
});
