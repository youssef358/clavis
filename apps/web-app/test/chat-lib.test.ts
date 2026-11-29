import {
  CHAT_REFUSAL_CODES,
  chatSessionDetail,
  chatSessionList,
  chatSessionSummary,
} from "@clavis/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/errors";
import {
  NO_WIKI_TEXT,
  aboutPage,
  askAboutPages,
  authorName,
  chatApiBase,
  chatFailureMessage,
  chatMessagesApiPath,
  chatSessionApiPath,
  chatSessionPath,
  chatSessionsApiPath,
  chatSessionsPath,
  messageText,
  toChatMessages,
  withAboutPage,
  type ClavisChatMessage,
} from "@/lib/chat";
import { listChatSessions, loadChatSession, startChatSession } from "@/lib/chat-api";
import {
  FULL_NAME,
  MESSAGE_IDS,
  REPO_ID,
  SESSION_IDS,
  answer,
  metadata,
  question,
} from "./helpers/chat";

// lib/chat-api.ts calls the chat service through the web-app's client, faked here; the client
// itself is tested in api-client.test.ts.
const client = vi.hoisted(() => ({ clientGet: vi.fn(), clientSend: vi.fn() }));
vi.mock("@/lib/api/client", () => client);

const PAGES = `/repos/${FULL_NAME}/chat`;
const API = `/api/orgs/org_a/repos/${REPO_ID}/chat`;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("chat paths", () => {
  it("builds the pages' paths and the chat service's, under the web-app's /api", () => {
    expect(chatSessionsPath(FULL_NAME)).toBe(PAGES);
    expect(chatSessionPath(FULL_NAME, SESSION_IDS.routing)).toBe(`${PAGES}/${SESSION_IDS.routing}`);
    expect(chatApiBase("org_a", REPO_ID)).toBe(API);
    expect(chatSessionsApiPath("org_a", REPO_ID)).toBe(`${API}/sessions`);
    expect(chatSessionApiPath("org_a", REPO_ID, SESSION_IDS.routing)).toBe(
      `${API}/sessions/${SESSION_IDS.routing}`,
    );
    expect(chatMessagesApiPath("org_a", REPO_ID, SESSION_IDS.routing)).toBe(
      `${API}/sessions/${SESSION_IDS.routing}/messages`,
    );
  });

  it("keeps each id, and each part of the repository's name, one path segment", () => {
    expect(chatSessionPath("a?b/c#d", "e/f")).toBe("/repos/a%3Fb/c%23d/chat/e%2Ff");
    expect(chatMessagesApiPath("a/b", "c?d", "e#f")).toBe(
      "/api/orgs/a%2Fb/repos/c%3Fd/chat/sessions/e%23f/messages",
    );
  });
});

describe("toChatMessages", () => {
  it("gives useChat each stored message as one text part, with an answer's metadata", () => {
    const answered = metadata();
    expect(
      toChatMessages([
        question(MESSAGE_IDS.q1, "How are routes matched?"),
        answer(MESSAGE_IDS.a1, "By **path**.", answered),
      ]),
    ).toEqual([
      {
        id: MESSAGE_IDS.q1,
        role: "user",
        metadata: undefined,
        parts: [{ type: "text", text: "How are routes matched?", state: "done" }],
      },
      {
        id: MESSAGE_IDS.a1,
        role: "assistant",
        metadata: answered,
        parts: [{ type: "text", text: "By **path**.", state: "done" }],
      },
    ]);
  });
});

describe("messageText", () => {
  it("joins the text parts of a multi-step answer as paragraphs, skipping everything else", () => {
    const streamed: ClavisChatMessage = {
      id: "streamed",
      role: "assistant",
      parts: [
        { type: "step-start" },
        { type: "text", text: "Let me read the router.", state: "done" },
        { type: "data-status", data: { phase: "answering", mode: "source" } },
        { type: "step-start" },
        { type: "text", text: " \n", state: "done" },
        { type: "text", text: "Routes are matched by path.", state: "streaming" },
      ],
    };
    expect(messageText(streamed)).toBe("Let me read the router.\n\nRoutes are matched by path.");
  });
});

describe("authorName", () => {
  it("names the author, or a former member whose account no longer exists", () => {
    expect(authorName({ name: "Ada Lovelace", former: false })).toBe("Ada Lovelace");
    expect(authorName({ name: "Ada Lovelace", former: true })).toBe("Ada Lovelace");
    expect(authorName({ name: "Ada Lovelace", former: true }, true)).toBe(
      "Ada Lovelace (former member)",
    );
    expect(authorName({ name: null, former: true })).toBe("a former member");
    expect(authorName({ name: null, former: true }, true)).toBe("a former member");
  });
});

describe("asking about a wiki page", () => {
  it("names the page at the start of the question", () => {
    expect(aboutPage("Request routing")).toBe('About the page "Request routing": ');
  });

  it("puts a page's opening words ahead of what the composer holds", () => {
    expect(withAboutPage("", "Architecture")).toBe('About the page "Architecture": ');
    expect(withAboutPage('About the page "Overview": ', "Architecture")).toBe(
      'About the page "Architecture": ',
    );
    expect(withAboutPage('About the page "Overview":', "Architecture")).toBe(
      'About the page "Architecture": ',
    );
    expect(withAboutPage("how does routing work?", "Architecture")).toBe(
      'About the page "Architecture": how does routing work?',
    );
    expect(withAboutPage('About the page "Overview": how does routing work?', "Architecture")).toBe(
      'About the page "Architecture": how does routing work?',
    );
  });

  it("offers the overview, the architecture and six topic pages, in the wiki's order", () => {
    const page = (slug: string) => ({ slug, title: slug });
    const topics = ["a", "b", "c", "d", "e", "f", "g"].map(page);
    expect(
      askAboutPages([
        page("overview"),
        ...topics.slice(0, 3),
        page("architecture"),
        ...topics.slice(3),
      ]).map((offered) => offered.slug),
    ).toEqual(["overview", "a", "b", "c", "architecture", "d", "e", "f"]);
    expect(askAboutPages([page("overview")])).toEqual([page("overview")]);
    expect(askAboutPages([])).toEqual([]);
  });
});

describe("chatFailureMessage", () => {
  const REFUSALS: Array<[code: string, sentence: string]> = [
    ["no_wiki", NO_WIKI_TEXT],
    [
      "refresh_required",
      "This repository reads as public on GitHub now. Refresh it, then start a new chat.",
    ],
    [
      "llm_config_missing",
      "Chat on this private repository is not available just now. Try again later.",
    ],
    [
      "visibility_check_failed",
      "Clavis could not check the repository on GitHub just now. Try again in a moment.",
    ],
    ["not_in_workspace", "This repository is not in the organization's Workspace."],
    ["no_session", "This chat could not be found."],
    [
      "session_closed",
      "This chat is closed: the wiki it is based on is no longer published. Start a new chat " +
        "to keep asking.",
    ],
    [
      "answer_in_progress",
      "An answer is still being written in this chat. Wait for it to finish, then ask again.",
    ],
    [
      "chat_quota_exceeded",
      "This organization has asked as many questions as it can in 24 hours. Try again later.",
    ],
    [
      "question_budget_spent",
      "This organization has used today's budget for questions on Clavis's key. Try again later.",
    ],
    ["invalid_body", "A question holds 1 to 4,000 characters."],
    ["invalid_query", "Clavis could not read more chats. Reload the page."],
  ];

  it.each(REFUSALS)("says %s in the chat's own words", (code, sentence) => {
    const refusal = new ApiError(409, code, "The service's own sentence.");
    expect(chatFailureMessage(refusal, "fallback")).toBe(sentence);
  });

  it("has its own words for every refusal code the chat service answers", () => {
    expect(REFUSALS.map(([code]) => code).sort()).toEqual([...CHAT_REFUSAL_CODES].sort());
  });

  it("falls back to the ApiError's message for any other code", () => {
    expect(chatFailureMessage(new ApiError(500, "http_500"), "fallback")).toBe(
      "Clavis could not complete the request. Try again in a moment.",
    );
    expect(chatFailureMessage(new ApiError(400, "constructor", "As sent."), "fallback")).toBe(
      "As sent.",
    );
  });

  it("never shows what was not an answer of the chat service", () => {
    expect(chatFailureMessage(new Error("Upstream said: secret"), "fallback")).toBe("fallback");
    expect(chatFailureMessage("thrown", "fallback")).toBe("fallback");
  });
});

describe("the chat service's JSON routes", () => {
  it("reads the member's sessions, parsed with chatSessionList", async () => {
    client.clientGet.mockResolvedValue({ parsed: true });
    await expect(listChatSessions("org_a", REPO_ID)).resolves.toEqual({ parsed: true });
    expect(client.clientGet).toHaveBeenCalledExactlyOnceWith(`${API}/sessions`, chatSessionList);
  });

  it("asks for a page of the sessions by its limit and the previous page's cursor", async () => {
    client.clientGet.mockResolvedValue({ parsed: true });
    await listChatSessions("org_a", REPO_ID, { limit: 20 });
    await listChatSessions("org_a", REPO_ID, { limit: 50, cursor: "a+b/c==" });
    await listChatSessions("org_a", REPO_ID, { cursor: null });
    expect(client.clientGet.mock.calls.map(([path]: unknown[]) => path)).toEqual([
      `${API}/sessions?limit=20`,
      `${API}/sessions?limit=50&cursor=a%2Bb%2Fc%3D%3D`,
      `${API}/sessions`,
    ]);
  });

  it("starts a session with a typed-JSON POST, parsed with chatSessionSummary", async () => {
    client.clientSend.mockResolvedValue({ parsed: true });
    await expect(startChatSession("org_a", REPO_ID)).resolves.toEqual({ parsed: true });
    expect(client.clientSend).toHaveBeenCalledExactlyOnceWith(
      "POST",
      `${API}/sessions`,
      undefined,
      chatSessionSummary,
    );
  });

  it("reads one session, parsed with chatSessionDetail", async () => {
    client.clientGet.mockResolvedValue({ parsed: true });
    await expect(loadChatSession("org_a", REPO_ID, SESSION_IDS.routing)).resolves.toEqual({
      parsed: true,
    });
    expect(client.clientGet).toHaveBeenCalledExactlyOnceWith(
      `${API}/sessions/${SESSION_IDS.routing}`,
      chatSessionDetail,
    );
  });

  it("passes a refusal on as the client's ApiError", async () => {
    const refusal = new ApiError(409, "no_wiki");
    client.clientSend.mockRejectedValue(refusal);
    await expect(startChatSession("org_a", REPO_ID)).rejects.toBe(refusal);
  });
});
