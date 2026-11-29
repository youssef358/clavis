import { CHAT_QUESTION_MAX_CHARS, type ChatStatusData } from "@clavis/shared";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { InferUIMessageChunk } from "ai";
import { StrictMode, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ChatSessionPage from "@/app/(member)/repos/[owner]/[repo]/chat/[sessionId]/page";
import { ChatFrame } from "@/components/chat/chat-frame";
import { ChatSession } from "@/components/chat/chat-session";
import { ApiError } from "@/lib/api/errors";
import { toChatMessages, type ClavisChatMessage } from "@/lib/chat";
import { createChatTransport } from "@/lib/chat-transport";
import { keepQuestion, takeQuestion } from "@/lib/waiting-question";
import {
  FULL_NAME,
  MESSAGE_IDS,
  ACCOUNT,
  PINNED_SHA,
  REPO_ID,
  SESSION_IDS,
  SIGNED_IN,
  answer,
  detail,
  jsonBody,
  metadata,
  question,
  services,
  sessions,
  summary,
} from "./helpers/chat";
import { incomingRequest, isNotFound, redirectOf, redirectStatusOf, urlOf } from "./helpers/next";
import { ORG_ID, lookup, renderWithSwr } from "./helpers/workspace";

// The chat runs the real useChat, the real transport and the web-app's real client
// against a fake chat service behind fetch, which answers a question with a UI message stream
// framed exactly as the AI SDK frames one (SSE `data:` lines), chunk by chunk as the test
// writes them. jsdom has no layout, so mermaid is a stand-in, and the scroller never has
// anything to scroll.
vi.mock("@/components/wiki/mermaid-diagram", () => ({
  MermaidDiagram: ({ source }: { source: string }) => (
    <div data-testid="mermaid-diagram">{source}</div>
  ),
}));
vi.mock("next/headers", () => ({ headers: vi.fn() }));

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => router,
  useParams: () => ({ sessionId: SESSION_IDS.routing }),
}));

const SESSIONS = `/api/orgs/org_a/repos/${REPO_ID}/chat/sessions`;
const SESSION = `${SESSIONS}/${SESSION_IDS.routing}`;
const MESSAGES = `${SESSION}/messages`;
const BLOB = `https://github.com/${FULL_NAME}/blob/${PINNED_SHA}`;

/** The stream headers createUIMessageStreamResponse sends, with the chat service's own. */
const STREAM_HEADERS = {
  "content-type": "text/event-stream",
  "cache-control": "no-cache, no-transform",
  "x-accel-buffering": "no",
  "x-vercel-ai-ui-message-stream": "v1",
};

type Chunk = InferUIMessageChunk<ClavisChatMessage>;

/**
 * An answer's response body that the test writes chunk by chunk, each framed as the AI SDK's
 * JsonToSseTransformStream frames it, then `[DONE]`.
 */
function answerStream() {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(started) {
      controller = started;
    },
  });
  return {
    response: () => new Response(body, { headers: STREAM_HEADERS }),
    send(...chunks: Chunk[]) {
      for (const chunk of chunks) {
        controller?.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      }
    },
    close() {
      controller?.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller?.close();
    },
    fail(error: Error) {
      controller?.error(error);
    },
  };
}

/** A whole answer from the code: its text, then the finish part with its metadata. */
function answered(text: string): Chunk[] {
  return [
    { type: "start" },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: text },
    { type: "text-end", id: "t1" },
    { type: "finish", finishReason: "stop", messageMetadata: metadata() },
  ];
}

/** A session with one question already answered from the code. */
const EARLIER = detail({
  messages: [
    question(MESSAGE_IDS.q1, "What does the router do?"),
    answer(
      MESSAGE_IDS.a1,
      "It matches a request to its handler: see [Overview](./overview).",
      metadata({
        citations: [{ path: "src/router.ts", startLine: 1, endLine: 9 }],
        wikiPages: [{ slug: "overview", title: "Overview" }],
      }),
    ),
  ],
});

const fetchMock = vi.fn<typeof fetch>();

/** The requests sent with `method` to `path`. */
function sent(method: string, path: string) {
  return fetchMock.mock.calls.filter(
    ([input, init]) =>
      (init?.method ?? "GET") === method &&
      new URL(urlOf(input), "http://localhost:3000").pathname === path,
  );
}

function renderChat() {
  return renderWithSwr(
    <ChatSession
      orgId={ORG_ID}
      repoId={REPO_ID}
      fullName={FULL_NAME}
      sessionId={SESSION_IDS.routing}
      organizationName="Acme"
    />,
  );
}

/**
 * The chat and the page the member leaves it for, as one browser tab shows them. Rendered under
 * one SWR cache, which outlives each visit to the chat as the browser's does.
 */
function Tab() {
  const [onChat, setOnChat] = useState(true);
  return onChat ? (
    <>
      <ChatSession
        orgId={ORG_ID}
        repoId={REPO_ID}
        fullName={FULL_NAME}
        sessionId={SESSION_IDS.routing}
        organizationName="Acme"
      />
      <button type="button" onClick={() => setOnChat(false)}>
        Leave the chat
      </button>
    </>
  ) : (
    <button type="button" onClick={() => setOnChat(true)}>
      Open the chat
    </button>
  );
}

/** Types a question into the composer and presses Enter. */
async function ask(text: string): Promise<HTMLTextAreaElement> {
  const box = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Your question" });
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: "Enter" });
  return box;
}

/** The conversation: the scroller's region, named "Messages", holds it as a log. */
function conversation(): HTMLElement {
  return within(screen.getByRole("region", { name: "Messages" })).getByRole("log");
}

/** The conversation's `count`th answer (from 1), once it is there. */
async function nthAnswer(count: number): Promise<HTMLElement> {
  return waitFor(() => {
    const answers = conversation().querySelectorAll<HTMLElement>(
      "[data-slot=message][data-align=start]",
    );
    const found = answers[count - 1];
    if (!found) throw new Error(`no answer ${count} yet`);
    return found;
  });
}

/** The rows of the steps in an answer's place, as their words read. */
function stepRows(answer: HTMLElement): string[] {
  return [...answer.querySelectorAll("li")].map((row) => row.textContent);
}

/** A transient status part, as the chat service streams it. */
function status(data: ChatStatusData): Chunk {
  return { type: "data-status", data, transient: true };
}

/** A `reading` part for `path`, lines `startLine` to `endLine`. */
function readFile(path: string, startLine: number, endLine: number): Chunk {
  return status({ phase: "reading", read: { kind: "file", path, startLine, endLine } });
}

async function readAll<T>(stream: ReadableStream<T>): Promise<T[]> {
  const read: T[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return read;
    read.push(value);
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  incomingRequest("better-auth.session_token=t.sig");
  // No question waits from an earlier test.
  takeQuestion(SESSION_IDS.routing);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createChatTransport", () => {
  it("posts the last question's text only, typed JSON, and reads the UI message stream", async () => {
    const stream = answerStream();
    fetchMock.mockResolvedValue(stream.response());
    const transport = createChatTransport(ORG_ID, REPO_ID, SESSION_IDS.routing);
    const chunks = transport.sendMessages({
      trigger: "submit-message",
      chatId: SESSION_IDS.routing,
      messageId: undefined,
      abortSignal: undefined,
      messages: toChatMessages([
        question(MESSAGE_IDS.q1, "What does the router do?"),
        answer(MESSAGE_IDS.a1, "It matches requests."),
        question(MESSAGE_IDS.q2, "And the cache?"),
      ]),
    });
    stream.send(...answered("It keeps checkouts."));
    stream.close();
    const read = await readAll(await chunks);
    expect(read.map((chunk) => chunk.type)).toEqual([
      "start",
      "text-start",
      "text-delta",
      "text-end",
      "finish",
    ]);
    // The chat service's start carries no id: the transport gives one, so useChat adds the
    // answer's message at once, and the steps have a place before the answer's first words.
    const [start] = read;
    expect(start?.type === "start" && start.messageId).toEqual(expect.any(String));

    const [input, init] = fetchMock.mock.calls[0] ?? [];
    expect(urlOf(input)).toBe(MESSAGES);
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
    expect(init?.credentials).toBe("same-origin");
    // The server owns the history: nothing but the question is sent.
    expect(jsonBody(init)).toEqual({ text: "And the cache?" });
  });

  it("keeps the id of a start that carries one", async () => {
    const stream = answerStream();
    fetchMock.mockResolvedValue(stream.response());
    const chunks = createChatTransport(ORG_ID, REPO_ID, SESSION_IDS.routing).sendMessages({
      trigger: "submit-message",
      chatId: SESSION_IDS.routing,
      messageId: undefined,
      abortSignal: undefined,
      messages: toChatMessages([question(MESSAGE_IDS.q1, "And the cache?")]),
    });
    stream.send({ type: "start", messageId: MESSAGE_IDS.a2 });
    stream.close();
    expect(await readAll(await chunks)).toEqual([{ type: "start", messageId: MESSAGE_IDS.a2 }]);
  });

  it("turns a refusal into the ApiError its body names", async () => {
    fetchMock.mockResolvedValue(
      Response.json({ error: "answer_in_progress", message: "Busy." }, { status: 409 }),
    );
    const failure = await createChatTransport(ORG_ID, REPO_ID, SESSION_IDS.routing)
      .sendMessages({
        trigger: "submit-message",
        chatId: SESSION_IDS.routing,
        messageId: undefined,
        abortSignal: undefined,
        messages: toChatMessages([question(MESSAGE_IDS.q1, "Again?")]),
      })
      .catch((caught: unknown) => caught);
    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).toMatchObject({ status: 409, code: "answer_in_progress", message: "Busy." });
  });
});

describe("ChatSession", () => {
  it("shows the chat under its title, its commit and its day, then the conversation", async () => {
    fetchMock.mockImplementation(services({ [`GET ${SESSION}`]: () => Response.json(EARLIER) }));
    renderChat();
    // The chat's title, its first question, is the page's h1.
    expect(
      await screen.findByRole("heading", { level: 1, name: "How are routes matched?" }),
    ).toBeDefined();
    expect(screen.getByText(/^wiki of/).textContent).toBe("wiki of 4fd3b9a · 13 Nov 2026");
    // Outside a chat frame there is no rail to open.
    expect(screen.queryByRole("button", { name: "Chats" })).toBeNull();

    // Workspace › the repository › this chat, named by its first question.
    const trail = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(
      within(trail)
        .getAllByRole("link")
        .filter((link) => link.getAttribute("aria-current") !== "page")
        .map((link) => [link.textContent, link.getAttribute("href")]),
    ).toEqual([
      ["Workspace", "/workspace"],
      [FULL_NAME, `/repos/${FULL_NAME}`],
    ]);
    expect(within(trail).getByText("How are routes matched?").getAttribute("aria-current")).toBe(
      "page",
    );

    // The scroller is a region a keyboard can reach, with the brand's ring drawn inside it.
    const region = screen.getByRole("region", { name: "Messages" });
    expect(region.tabIndex).toBe(0);
    expect(region.className).toContain("focus-visible:ring-ring");
    expect(region.className).toContain("focus-visible:ring-inset");
    // Inert while there is nothing below to scroll to, as in jsdom, which lays nothing out.
    expect(screen.getByRole("button", { name: "Scroll to end", hidden: true })).toBeDefined();
    // Its scrollbar's gutter is kept on both sides, so the column stays centred under the bar.
    expect(region.className).toContain("scrollbar-gutter-both");
    expect(region.className).not.toContain("scrollbar-gutter-stable");

    // A question in a muted bubble on the right; an answer across the column, no bubble.
    const log = conversation();
    // Each message keeps room inside its box, which clips what it paints (content-visibility),
    // for a focus ring and the Sources trigger's overhang; the slim bar and the composer share
    // that inset, so the column lines up.
    const items = [...log.querySelectorAll("[data-slot=message-scroller-item]")];
    expect(items).toHaveLength(2);
    for (const item of items) expect(item.className).toContain("px-3");
    expect(screen.getByRole("heading", { level: 1 }).parentElement?.className).toContain("px-3");
    expect(
      screen.getByRole("textbox", { name: "Your question" }).closest("form")?.parentElement
        ?.className,
    ).toContain("px-3");
    const asked = within(log).getByText("What does the router do?");
    expect(asked.closest("[data-slot=bubble]")?.getAttribute("data-variant")).toBe("muted");
    expect(asked.closest("[data-slot=message]")?.getAttribute("data-align")).toBe("end");
    const replied = within(log).getByText(/^It matches a request to its handler/);
    expect(replied.closest("[data-slot=message]")?.getAttribute("data-align")).toBe("start");
    expect(replied.closest("[data-slot=bubble]")).toBeNull();
    expect(within(log).getByRole("link", { name: "Overview" }).getAttribute("href")).toBe(
      `/repos/${FULL_NAME}/wiki/overview`,
    );

    // The Sources fold under the answer, closed until asked for.
    expect(within(log).queryByRole("link", { name: "src/router.ts, lines 1–9" })).toBeNull();
    fireEvent.click(within(log).getByRole("button", { name: "Sources (2)" }));
    expect(
      within(log).getByRole("link", { name: "src/router.ts, lines 1–9" }).getAttribute("href"),
    ).toBe(`${BLOB}/src/router.ts#L1-L9`);
    expect(
      within(log)
        .getAllByRole("link", { name: "Overview" })
        .map((link) => link.getAttribute("href")),
    ).toEqual([`/repos/${FULL_NAME}/wiki/overview`, `/repos/${FULL_NAME}/wiki/overview`]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("posts the question's text only, as JSON, and renders the answer as it streams", async () => {
    const stream = answerStream();
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => Response.json(EARLIER),
        [`POST ${MESSAGES}`]: () => stream.response(),
      }),
    );
    renderChat();
    await screen.findByRole("textbox", { name: "Your question" });
    // One live region says what the answer is doing, visually hidden: the steps show in the
    // answer's place. It is there, empty, before the question is sent, so a screen reader hears
    // its first words.
    const live = screen.getByRole("status");
    expect(live.textContent).toBe("");
    expect(live.className).toContain("sr-only");
    const box = await ask("  How are routes matched?  ");

    // The question shows at once, and Stop replaces Send while the answer is on its way.
    expect(await within(conversation()).findByText("How are routes matched?")).toBeDefined();
    expect(await within(live).findByText("Sending your question…")).toBeDefined();
    expect(screen.getByRole("status")).toBe(live);
    expect(screen.getByRole("button", { name: "Stop" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    await waitFor(() => expect(sent("POST", MESSAGES)).toHaveLength(1));
    const [input, init] = sent("POST", MESSAGES)[0] ?? [];
    expect(urlOf(input)).toBe(MESSAGES);
    expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
    expect(init?.credentials).toBe("same-origin");
    expect(jsonBody(init)).toEqual({ text: "How are routes matched?" });

    // The stream's start makes the answer's place, where the steps show from then on.
    stream.send({ type: "start" });
    const answer = await nthAnswer(2);
    expect(stepRows(answer)).toEqual(["Sending your question…"]);
    stream.send(status({ phase: "preparing_source", mode: null }));
    expect(await within(answer).findByText("Fetching the code…")).toBeDefined();
    expect(live.textContent).toBe("Fetching the code…");
    // Each read done gets a check; the last one is the step under way, with the spinner.
    stream.send(
      status({ phase: "answering", mode: "source" }),
      status({
        phase: "reading",
        read: { kind: "wiki", slug: "request-routing", title: "Request routing" },
      }),
      readFile("src/router.ts", 1, 80),
    );
    await waitFor(() =>
      expect(stepRows(answer)).toEqual([
        "Read the wiki page Request routing",
        "Reading src/router.ts…",
      ]),
    );
    expect(live.textContent).toBe("Reading src/router.ts…");
    const [doneRow, nowRow] = answer.querySelectorAll("li");
    expect(doneRow?.querySelector(".text-success")).not.toBeNull();
    expect(nowRow?.querySelector("[data-slot=spinner]")).not.toBeNull();
    expect(within(answer).getByText("src/router.ts").tagName).toBe("CODE");
    // A search is the step under way, never a step of the list.
    stream.send(status({ phase: "searching" }));
    await waitFor(() =>
      expect(stepRows(answer)).toEqual([
        "Read the wiki page Request routing",
        "Read src/router.ts, lines 1–80",
        "Searching the code…",
      ]),
    );
    stream.send(readFile("src/table.ts", 7, 7));
    await waitFor(() =>
      expect(stepRows(answer)).toEqual([
        "Read the wiki page Request routing",
        "Read src/router.ts, lines 1–80",
        "Reading src/table.ts…",
      ]),
    );

    // The answer's first words fold the steps into one line, which opens them again.
    stream.send(
      { type: "start-step" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "Routes are matched by " },
    );
    expect(await screen.findByText("Routes are matched by")).toBeDefined();
    expect(live.textContent).toBe("Writing the answer…");
    const fold = within(answer).getByRole("button", { name: "Read 2 files and 1 wiki page" });
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(stepRows(answer)).toEqual([]);
    fireEvent.click(fold);
    expect(stepRows(answer)).toEqual([
      "Read the wiki page Request routing",
      "Read src/router.ts, lines 1–80",
      "Read src/table.ts, line 7",
    ]);

    // The finish part's metadata brings the Sources: what the agent read.
    stream.send(
      { type: "text-delta", id: "t1", delta: "[the router](./request-routing)." },
      { type: "text-end", id: "t1" },
      { type: "finish-step" },
      { type: "finish", finishReason: "stop", messageMetadata: metadata() },
    );
    stream.close();
    expect(await screen.findByRole("button", { name: "Send" })).toBeDefined();
    expect(screen.getByRole("link", { name: "the router" }).getAttribute("href")).toBe(
      `/repos/${FULL_NAME}/wiki/request-routing`,
    );
    const folds = within(conversation()).getAllByRole("button", { name: /^Sources/ });
    expect(folds).toHaveLength(2);
    const [, latest] = folds as [HTMLElement, HTMLElement];
    fireEvent.click(latest);
    const cited = await screen.findByRole("link", { name: "src/router.ts, lines 12–40" });
    expect(cited.getAttribute("href")).toBe(`${BLOB}/src/router.ts#L12-L40`);
    expect(screen.getByRole("link", { name: "Request routing" }).getAttribute("href")).toBe(
      `/repos/${FULL_NAME}/wiki/request-routing`,
    );
    expect(box.value).toBe("");
    // The Sources take the steps' place.
    expect(within(answer).queryByRole("button", { name: /^Read 2 files/ })).toBeNull();
    // The region stays, empty, for the next answer.
    expect(screen.getByRole("status")).toBe(live);
    expect(live.textContent).toBe("");
    expect(screen.queryByRole("alert")).toBeNull();
    // A finished answer needs no second read of the session.
    expect(sent("GET", SESSION)).toHaveLength(1);
  });

  it("is titled New chat until its first question, then by that question at once", async () => {
    const stream = answerStream();
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => Response.json(detail({ session: summary({ title: null }) })),
        [`POST ${MESSAGES}`]: () => stream.response(),
      }),
    );
    renderChat();
    expect(await screen.findByRole("heading", { level: 1, name: "New chat" })).toBeDefined();
    await ask(`  Where are\n\nthe ${"routes ".repeat(30)}kept?  `);
    // Named as the chat service names it: one line, cut before an ellipsis.
    const title = `Where are the ${"routes ".repeat(30)}kept?`.slice(0, 119).trimEnd() + "…";
    expect(await screen.findByRole("heading", { level: 1, name: title })).toBeDefined();
  });

  it("opens the rail from Chats, and reads the chats again once the question is stored", async () => {
    const stream = answerStream();
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSIONS}`]: () => Response.json(sessions([summary()])),
        [`GET ${SESSION}`]: () => Response.json(EARLIER),
        [`POST ${MESSAGES}`]: () => stream.response(),
      }),
    );
    renderWithSwr(
      <ChatFrame orgId={ORG_ID} repoId={REPO_ID} fullName={FULL_NAME}>
        <ChatSession
          orgId={ORG_ID}
          repoId={REPO_ID}
          fullName={FULL_NAME}
          sessionId={SESSION_IDS.routing}
          organizationName="Acme"
        />
      </ChatFrame>,
    );
    const chats = await screen.findByRole("button", { name: "Chats" });
    // Shown where the rail is not a column of its own.
    expect(chats.className).toContain("lg:hidden");
    fireEvent.click(chats);
    const sheet = await screen.findByRole("dialog", { name: "Chats" });
    expect(
      within(sheet)
        .getByRole("link", { name: /^How are routes matched\?/ })
        .getAttribute("href"),
    ).toBe(`/repos/${FULL_NAME}/chat/${SESSION_IDS.routing}`);
    fireEvent.keyDown(sheet, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const reads = sent("GET", SESSIONS).length;
    await ask("And the cache?");
    stream.send({ type: "start" });
    // Nothing changed in the list yet: the chat service stores the question before its first part.
    await act(() => Promise.resolve());
    expect(sent("GET", SESSIONS)).toHaveLength(reads);
    stream.send(status({ phase: "preparing_source", mode: null }));
    await waitFor(() => expect(sent("GET", SESSIONS).length).toBeGreaterThan(reads));
  });

  it("offers the wiki's main pages in an empty chat, each starting a question about it", async () => {
    const topics = Array.from({ length: 7 }, (_, index) => ({
      slug: `topic-${index + 1}`,
      title: `Topic ${index + 1}`,
    }));
    const pages = [
      { slug: "overview", title: "Overview" },
      { slug: "architecture", title: "Architecture" },
      ...topics,
    ];
    const stream = answerStream();
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => Response.json(detail({ pages })),
        [`POST ${MESSAGES}`]: () => stream.response(),
      }),
    );
    renderChat();
    const chips = await screen.findByRole("list", { name: "Ask about…" });
    // The overview, the architecture and six topic pages, in the wiki's order.
    expect(
      within(chips)
        .getAllByRole("button")
        .map((chip) => chip.textContent),
    ).toEqual([
      "Overview",
      "Architecture",
      "Topic 1",
      "Topic 2",
      "Topic 3",
      "Topic 4",
      "Topic 5",
      "Topic 6",
    ]);
    expect(
      within(chips).getByRole("button", { name: "Topic 2" }).getAttribute("data-variant"),
    ).toBe("outline");

    fireEvent.click(within(chips).getByRole("button", { name: "Architecture" }));
    const box = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Your question" });
    expect(box.value).toBe('About the page "Architecture": ');
    expect(document.activeElement).toBe(box);
    expect(box.selectionStart).toBe(box.value.length);

    // The first question takes the empty chat's place, chips and all.
    await ask(`${box.value}how is it layered?`);
    expect(await within(conversation()).findByText(/how is it layered\?$/)).toBeDefined();
    expect(screen.queryByRole("list", { name: "Ask about…" })).toBeNull();
    expect(jsonBody(sent("POST", MESSAGES)[0]?.[1])).toEqual({
      text: 'About the page "Architecture": how is it layered?',
    });
  });

  it("lets a chip wrap a long title instead of overflowing a narrow screen", async () => {
    const title =
      "A page whose title is long enough to be wider than a phone's screen when unbroken";
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => Response.json(detail({ pages: [{ slug: "overview", title }] })),
      }),
    );
    renderChat();
    const chips = await screen.findByRole("list", { name: "Ask about…" });
    const chip = within(chips).getByRole("button", { name: title });
    // jsdom has no layout: the classes that make the chip wrap are what is pinned.
    expect(chip.classList.contains("whitespace-normal")).toBe(true);
    expect(chip.classList.contains("max-w-full")).toBe(true);
    expect(chip.closest("li")?.classList.contains("max-w-full")).toBe(true);
  });

  it("keeps what the member wrote when a page's chip is clicked", async () => {
    const pages = [
      { slug: "overview", title: "Overview" },
      { slug: "architecture", title: "Architecture" },
    ];
    fetchMock.mockImplementation(
      services({ [`GET ${SESSION}`]: () => Response.json(detail({ pages })) }),
    );
    renderChat();
    const chips = await screen.findByRole("list", { name: "Ask about…" });
    const box = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Your question" });
    fireEvent.change(box, { target: { value: "how does routing work?" } });

    fireEvent.click(within(chips).getByRole("button", { name: "Overview" }));
    expect(box.value).toBe('About the page "Overview": how does routing work?');
    // Another page's chip takes the place of the first one's words.
    fireEvent.click(within(chips).getByRole("button", { name: "Architecture" }));
    expect(box.value).toBe('About the page "Architecture": how does routing work?');
    expect(document.activeElement).toBe(box);
    expect(box.selectionStart).toBe(box.value.length);
    expect(box.selectionEnd).toBe(box.value.length);
  });

  it("keeps a refused question when a page's chip is clicked after it", async () => {
    const pages = [{ slug: "architecture", title: "Architecture" }];
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => Response.json(detail({ pages })),
        [`POST ${MESSAGES}`]: () =>
          Response.json({ error: "chat_quota_exceeded", message: "No." }, { status: 429 }),
      }),
    );
    renderChat();
    const box = await ask("Why is it slow?");
    await screen.findByRole("alert");
    expect(box.value).toBe("Why is it slow?");

    const chips = await screen.findByRole("list", { name: "Ask about…" });
    fireEvent.click(within(chips).getByRole("button", { name: "Architecture" }));
    expect(box.value).toBe('About the page "Architecture": Why is it slow?');
    expect(box.selectionStart).toBe(box.value.length);
  });

  it("offers no page to ask about in a closed chat", async () => {
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () =>
          Response.json(detail({ session: summary({ title: null, closed: true }) })),
      }),
    );
    renderChat();
    expect(await screen.findByText(/^Ask anything about/)).toBeDefined();
    expect(screen.queryByRole("list", { name: "Ask about…" })).toBeNull();
  });

  it("lets the member write the next question while an answer streams, and sends it after", async () => {
    const first = answerStream();
    const second = answerStream();
    let posts = 0;
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => Response.json(detail()),
        [`POST ${MESSAGES}`]: () => {
          posts += 1;
          return (posts === 1 ? first : second).response();
        },
      }),
    );
    renderChat();
    const box = await ask("Explain the cache.");
    await waitFor(() => expect(sent("POST", MESSAGES)).toHaveLength(1));

    // The composer stays open, but Enter waits for the answer.
    expect(box).toHaveProperty("disabled", false);
    fireEvent.change(box, { target: { value: "And its size?" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await act(() => Promise.resolve());
    expect(sent("POST", MESSAGES)).toHaveLength(1);

    first.send(...answered("It keeps checkouts."));
    first.close();
    expect(await screen.findByText("It keeps checkouts.")).toBeDefined();
    expect(box.value).toBe("And its size?");
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(sent("POST", MESSAGES)).toHaveLength(2));
    expect(jsonBody(sent("POST", MESSAGES)[1]?.[1])).toEqual({ text: "And its size?" });
  });

  it("gives the composer its focus back when an answer ends and nothing holds it", async () => {
    const stream = answerStream();
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => Response.json(detail()),
        [`POST ${MESSAGES}`]: () => stream.response(),
      }),
    );
    renderChat();
    const box = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Your question" });
    fireEvent.change(box, { target: { value: "Explain the cache." } });
    // Sent with the button, which a click focuses, as a browser does. It is one button that
    // reads "Stop" while the answer is on its way, so the focus stays on it.
    const send = screen.getByRole("button", { name: "Send" });
    send.focus();
    fireEvent.click(send);
    await waitFor(() => expect(sent("POST", MESSAGES)).toHaveLength(1));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Stop" }));

    stream.send(...answered("It keeps checkouts."));
    stream.close();
    await waitFor(() => expect(document.activeElement).toBe(box));
  });

  it("gives the composer its focus back after Stop", async () => {
    const stream = answerStream();
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => Response.json(detail()),
        [`POST ${MESSAGES}`]: () => stream.response(),
      }),
    );
    renderChat();
    const box = await ask("Explain the cache.");
    await waitFor(() => expect(sent("POST", MESSAGES)).toHaveLength(1));
    const stop = screen.getByRole("button", { name: "Stop" });
    stop.focus();
    fireEvent.click(stop);
    expect(
      await within(screen.getByRole("status")).findByText("You stopped this answer."),
    ).toBeDefined();
    await waitFor(() => expect(document.activeElement).toBe(box));
  });

  it("says the stop and the Share control's confirmation together in the status region", async () => {
    const stream = answerStream();
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => Response.json(detail()),
        [`POST ${MESSAGES}`]: () => stream.response(),
        [`PUT ${SESSION}/sharing`]: () =>
          Response.json(summary({ sharedAt: "2026-11-15T10:00:00.000Z" })),
      }),
    );
    renderChat();
    await ask("Explain the cache.");
    await waitFor(() => expect(sent("POST", MESSAGES)).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    const status = screen.getByRole("status");
    expect(await within(status).findByText("You stopped this answer.")).toBeDefined();
    fireEvent.keyDown(screen.getByRole("button", { name: "Share" }), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Everyone in Acme/ }));
    await waitFor(() =>
      expect(status.textContent).toContain("Everyone in Acme can read this chat."),
    );
    expect(status.textContent).toContain("You stopped this answer.");
  });

  it("leaves the focus where the member moved it when an answer ends", async () => {
    const stream = answerStream();
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => Response.json(EARLIER),
        [`POST ${MESSAGES}`]: () => stream.response(),
      }),
    );
    renderChat();
    await ask("And the cache?");
    await waitFor(() => expect(sent("POST", MESSAGES)).toHaveLength(1));
    const earlier = within(conversation()).getByRole("link", { name: "Overview" });
    earlier.focus();

    stream.send(...answered("It keeps checkouts."));
    stream.close();
    expect(await screen.findByRole("button", { name: "Send" })).toBeDefined();
    expect(document.activeElement).toBe(earlier);
  });

  it("leaves the earlier answers alone while a new one streams", async () => {
    const stream = answerStream();
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => Response.json(EARLIER),
        [`POST ${MESSAGES}`]: () => stream.response(),
      }),
    );
    renderChat();
    await ask("And the cache?");
    await waitFor(() => expect(sent("POST", MESSAGES)).toHaveLength(1));
    const earlier = within(conversation()).getByRole("link", { name: "Overview" });
    earlier.focus();

    stream.send(
      { type: "start" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "It keeps " },
    );
    expect(await screen.findByText("It keeps")).toBeDefined();
    stream.send({ type: "text-delta", id: "t1", delta: "checkouts." });
    expect(await screen.findByText("It keeps checkouts.")).toBeDefined();
    // The earlier answer is not rendered again with each piece of the new one: its link is the
    // same element, and keeps the focus.
    expect(within(conversation()).getByRole("link", { name: "Overview" })).toBe(earlier);
    expect(document.activeElement).toBe(earlier);
  });

  it("leaves the conversation where the member was reading when they stop an answer", async () => {
    const stream = answerStream();
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => Response.json(EARLIER),
        [`POST ${MESSAGES}`]: () => stream.response(),
      }),
    );
    renderChat();
    await ask("And the cache?");
    await waitFor(() => expect(sent("POST", MESSAGES)).toHaveLength(1));
    stream.send(
      { type: "start" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "The cache keeps" },
    );
    expect(await screen.findByText("The cache keeps")).toBeDefined();
    // jsdom lays nothing out, so every message sits at the top of the scroller: a jump to any
    // question would move the position the member scrolled to.
    const region = screen.getByRole("region", { name: "Messages" });
    region.scrollTop = 500;

    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(
      await within(screen.getByRole("status")).findByText("You stopped this answer."),
    ).toBeDefined();
    await act(() => Promise.resolve());
    expect(region.scrollTop).toBe(500);
  });

  it("sends the question a wiki page's box kept for it as it opens, once", async () => {
    const stream = answerStream();
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => Response.json(detail({ session: summary({ title: null }) })),
        [`POST ${MESSAGES}`]: () => stream.response(),
      }),
    );
    keepQuestion(SESSION_IDS.routing, 'About the page "Request routing": what wins?');
    // Mounted twice, as React does in development: the question still goes once.
    renderWithSwr(
      <StrictMode>
        <ChatSession
          orgId={ORG_ID}
          repoId={REPO_ID}
          fullName={FULL_NAME}
          sessionId={SESSION_IDS.routing}
          organizationName="Acme"
        />
      </StrictMode>,
    );
    await screen.findByRole("textbox", { name: "Your question" });
    expect(
      await within(conversation()).findByText('About the page "Request routing": what wins?'),
    ).toBeDefined();
    await waitFor(() => expect(sent("POST", MESSAGES)).toHaveLength(1));
    expect(jsonBody(sent("POST", MESSAGES)[0]?.[1])).toEqual({
      text: 'About the page "Request routing": what wins?',
    });
    stream.send(...answered("The first route that matches."));
    stream.close();
    expect(await screen.findByText("The first route that matches.")).toBeDefined();
    expect(sent("POST", MESSAGES)).toHaveLength(1);
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Your question" }).value).toBe(
      "",
    );
  });

  it("opens with an empty composer and sends nothing when no question waits for it", async () => {
    fetchMock.mockImplementation(services({ [`GET ${SESSION}`]: () => Response.json(detail()) }));
    renderChat();
    const box = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Your question" });
    expect(box.value).toBe("");
    expect(document.activeElement).not.toBe(box);
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
    expect(sent("POST", MESSAGES)).toHaveLength(0);
  });

  it("draws the brand's focus ring around the composer, never a translucent one", async () => {
    fetchMock.mockImplementation(services({ [`GET ${SESSION}`]: () => Response.json(detail()) }));
    renderChat();
    const box = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Your question" });
    expect(box.maxLength).toBe(CHAT_QUESTION_MAX_CHARS);
    expect(box.closest("[data-slot=input-group]")?.className).toContain(
      "has-[[data-slot=input-group-control]:focus-visible]:ring-ring",
    );
    const classes = [...(box.closest("form")?.querySelectorAll("*") ?? [])].flatMap((element) => [
      ...element.classList,
    ]);
    expect(classes.filter((name) => /ring-ring\/|ring-3|outline-none/.test(name))).toEqual([]);
    // The keys are said beside the box, and read with it.
    const keys = document.getElementById(box.getAttribute("aria-describedby") ?? "");
    expect(keys?.textContent).toBe("Enter sends · Shift+Enter adds a line");
    expect(keys?.querySelectorAll("kbd")).toHaveLength(3);
    // Send is the chat's one oxblood element.
    expect(screen.getByRole("button", { name: "Send" }).getAttribute("data-variant")).toBe(
      "default",
    );
  });

  it("shows what the chat service stored when the member opens the chat again", async () => {
    const asked = "What does the router do?";
    const reply = "It matches a request to its handler.";
    // A new chat: the chat service has stored no message yet.
    let stored = detail();
    const stream = answerStream();
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => Response.json(stored),
        [`POST ${MESSAGES}`]: () => stream.response(),
      }),
    );
    renderWithSwr(<Tab />);
    expect(await screen.findByText(/^Ask anything about/)).toBeDefined();

    await ask(asked);
    await waitFor(() => expect(sent("POST", MESSAGES)).toHaveLength(1));
    stream.send(...answered(reply));
    stream.close();
    // The chat service stored the question and its answer: the session now holds both.
    stored = detail({
      messages: [question(MESSAGE_IDS.q1, asked), answer(MESSAGE_IDS.a1, reply)],
    });
    expect(await screen.findByText(reply)).toBeDefined();
    expect(await screen.findByRole("button", { name: "Send" })).toBeDefined();

    // The member goes back to their chats, then opens this one again.
    fireEvent.click(screen.getByRole("button", { name: "Leave the chat" }));
    expect(screen.queryByText(reply)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open the chat" }));

    expect(await screen.findByText(reply)).toBeDefined();
    const log = conversation();
    expect(within(log).getByText(asked)).toBeDefined();
    expect(within(log).getByText(reply)).toBeDefined();
    expect(screen.queryByText(/^Ask anything about/)).toBeNull();
    // Each visit read the session once.
    expect(sent("GET", SESSION)).toHaveLength(2);
  });

  it("stops the answer: the request is aborted, and what was streamed stays", async () => {
    const stream = answerStream();
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => Response.json(detail()),
        [`POST ${MESSAGES}`]: () => stream.response(),
      }),
    );
    renderChat();
    const box = await ask("Explain the cache.");
    await waitFor(() => expect(sent("POST", MESSAGES)).toHaveLength(1));
    stream.send(
      { type: "start" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "The cache keeps" },
    );
    expect(await screen.findByText("The cache keeps")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    // Said by the live region that said what the answer was doing, and in the answer's place,
    // where its Sources would have been.
    expect(
      await within(screen.getByRole("status")).findByText("You stopped this answer."),
    ).toBeDefined();
    expect(within(await nthAnswer(1)).getByText("You stopped this answer.")).toBeDefined();
    const [, init] = sent("POST", MESSAGES)[0] ?? [];
    expect(init?.signal?.aborted).toBe(true);
    expect(screen.getByText("The cache keeps")).toBeDefined();
    expect(screen.getByText("Explain the cache.")).toBeDefined();
    expect(box).toHaveProperty("disabled", false);
    expect(screen.getByRole("button", { name: "Send" })).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says a stop before the stream started above the composer, until the next question", async () => {
    const first = answerStream();
    const second = answerStream();
    let posts = 0;
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => Response.json(detail()),
        [`POST ${MESSAGES}`]: () => {
          posts += 1;
          return (posts === 1 ? first : second).response();
        },
      }),
    );
    renderChat();
    await ask("Explain the cache.");
    await waitFor(() => expect(sent("POST", MESSAGES)).toHaveLength(1));

    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    const live = screen.getByRole("status");
    expect(await within(live).findByText("You stopped this answer.")).toBeDefined();
    // No answer was made to say it in, so a visible line says it outside the conversation.
    const lines = screen.getAllByText("You stopped this answer.");
    expect(lines).toHaveLength(2);
    expect(lines.filter((line) => live.contains(line))).toHaveLength(1);
    expect(
      lines.filter((line) => !live.contains(line) && !conversation().contains(line)),
    ).toHaveLength(1);
    expect(within(conversation()).getByText("Explain the cache.")).toBeDefined();
    expect(conversation().querySelectorAll("[data-slot=message][data-align=start]")).toHaveLength(
      0,
    );

    await ask("And the store?");
    await waitFor(() => expect(sent("POST", MESSAGES)).toHaveLength(2));
    expect(screen.queryByText("You stopped this answer.")).toBeNull();
  });

  it("keeps a refused question out of the chat, gives it back, and says why", async () => {
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => Response.json(detail()),
        [`POST ${MESSAGES}`]: () =>
          Response.json(
            { error: "chat_quota_exceeded", message: "The service's own sentence." },
            { status: 429 },
          ),
      }),
    );
    renderChat();
    const box = await ask("Why is it slow?");
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This organization has asked as many questions as it can in 24 hours. Try again later.",
    );
    expect(box.value).toBe("Why is it slow?");
    expect(within(conversation()).queryByText("Why is it slow?")).toBeNull();
    // The session is read again: a refusal can come from a session that changed.
    await waitFor(() => expect(sent("GET", SESSION)).toHaveLength(2));

    // Asked again, the question shows once.
    const stream = answerStream();
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => Response.json(detail()),
        [`POST ${MESSAGES}`]: () => stream.response(),
      }),
    );
    fireEvent.keyDown(box, { key: "Enter" });
    expect(await within(conversation()).findAllByText("Why is it slow?")).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("turns read-only when a question finds the session closed", async () => {
    let closed = false;
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () =>
          Response.json(detail({ session: summary({ stale: closed, closed }) })),
        [`POST ${MESSAGES}`]: () => {
          closed = true;
          return Response.json({ error: "session_closed" }, { status: 409 });
        },
      }),
    );
    renderChat();
    await ask("Still there?");
    expect(await screen.findByText("This chat is closed.")).toBeDefined();
    expect(
      screen.getByText(
        "This chat is closed: the wiki it is based on is no longer published. Start a new " +
          "chat to keep asking.",
      ),
    ).toBeDefined();
    expect(screen.queryByRole("textbox", { name: "Your question" })).toBeNull();
  });

  it("keeps what was streamed when the stream breaks off, and says so", async () => {
    const stream = answerStream();
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => Response.json(detail()),
        [`POST ${MESSAGES}`]: () => stream.response(),
      }),
    );
    renderChat();
    const box = await ask("Explain the cache.");
    await waitFor(() => expect(sent("POST", MESSAGES)).toHaveLength(1));
    stream.send(
      { type: "start" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "The cache keeps" },
    );
    expect(await screen.findByText("The cache keeps")).toBeDefined();

    stream.fail(new TypeError("network error"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The answer was interrupted. Reload the page to see what was saved.",
    );
    // The question was answered in part, so it stays, and the composer stays empty.
    expect(screen.getByText("Explain the cache.")).toBeDefined();
    expect(screen.getByText("The cache keeps")).toBeDefined();
    expect(box.value).toBe("");
  });

  it("keeps the question and says the answer was interrupted when the stream breaks before its first words", async () => {
    const stream = answerStream();
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => Response.json(detail()),
        [`POST ${MESSAGES}`]: () => stream.response(),
      }),
    );
    renderChat();
    const box = await ask("Explain the cache.");
    await waitFor(() => expect(sent("POST", MESSAGES)).toHaveLength(1));
    stream.send({ type: "start" }, status({ phase: "preparing_source", mode: null }));
    const answer = await nthAnswer(1);
    expect(await within(answer).findByText("Fetching the code…")).toBeDefined();

    stream.fail(new TypeError("network error"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The answer was interrupted. Reload the page to see what was saved.",
    );
    // The chat service stored the question before it streamed, so it stays, and is not given
    // back to be asked twice.
    expect(within(conversation()).getByText("Explain the cache.")).toBeDefined();
    expect(box.value).toBe("");
    await waitFor(() => expect(stepRows(answer)).toEqual([]));
    expect(within(answer).queryByText("Clavis answered:")).toBeNull();
  });

  it("says a stop in the answer's place when it comes before the answer's first words", async () => {
    const stream = answerStream();
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => Response.json(detail()),
        [`POST ${MESSAGES}`]: () => stream.response(),
      }),
    );
    renderChat();
    await ask("Explain the cache.");
    await waitFor(() => expect(sent("POST", MESSAGES)).toHaveLength(1));
    stream.send({ type: "start" }, readFile("src/cache.ts", 1, 40));
    const answer = await nthAnswer(1);
    await waitFor(() => expect(stepRows(answer)).toEqual(["Reading src/cache.ts…"]));

    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(await within(answer).findByText("You stopped this answer.")).toBeDefined();
    expect(stepRows(answer)).toEqual([]);
    // A stopped answer says who answered.
    expect(within(answer).getByText("Clavis answered:")).toBeDefined();
  });

  it("starts a second answer's steps afresh", async () => {
    const first = answerStream();
    const second = answerStream();
    let posts = 0;
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => Response.json(detail()),
        [`POST ${MESSAGES}`]: () => {
          posts += 1;
          return (posts === 1 ? first : second).response();
        },
      }),
    );
    renderChat();
    await ask("Explain the cache.");
    await waitFor(() => expect(sent("POST", MESSAGES)).toHaveLength(1));
    first.send(
      { type: "start" },
      readFile("src/a.ts", 1, 9),
      readFile("src/b.ts", 1, 9),
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "The cache keeps entries." },
      { type: "text-end", id: "t1" },
      { type: "finish", finishReason: "stop", messageMetadata: metadata() },
    );
    first.close();
    expect(await screen.findByRole("button", { name: "Send" })).toBeDefined();

    await ask("And the store?");
    await waitFor(() => expect(sent("POST", MESSAGES)).toHaveLength(2));
    second.send({ type: "start" });
    const answer = await nthAnswer(2);
    await waitFor(() => expect(stepRows(answer)).toEqual(["Sending your question…"]));
    expect(screen.getByRole("status").textContent).toBe("Sending your question…");
  });

  it("says when a newer wiki exists, and starts a new chat from there", async () => {
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => Response.json(detail({ session: summary({ stale: true }) })),
        [`POST ${SESSIONS}`]: () =>
          Response.json(summary({ sessionId: SESSION_IDS.started, title: null }), { status: 201 }),
      }),
    );
    renderChat();
    expect(
      await screen.findByText(
        "A newer wiki of this repository has been published. Start a new chat.",
      ),
    ).toBeDefined();
    // A stale chat stays open: it keeps answering from the wiki it started with.
    expect(screen.getByRole("textbox", { name: "Your question" })).toBeDefined();
    // Send stays the pane's one oxblood element; New chat beside it is an outline button.
    expect(screen.getByRole("button", { name: "Send" }).getAttribute("data-variant")).toBe(
      "default",
    );
    expect(screen.getByRole("button", { name: "New chat" }).getAttribute("data-variant")).toBe(
      "outline",
    );
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    await waitFor(() =>
      expect(router.push).toHaveBeenCalledExactlyOnceWith(
        `/repos/${FULL_NAME}/chat/${SESSION_IDS.started}`,
      ),
    );
  });

  it("is read-only when the session is closed", async () => {
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () =>
          Response.json({ ...EARLIER, session: summary({ stale: true, closed: true }) }),
      }),
    );
    renderChat();
    expect(await screen.findByText("This chat is closed.")).toBeDefined();
    expect(
      screen.queryByText("A newer wiki of this repository has been published. Start a new chat."),
    ).toBeNull();
    expect(within(conversation()).getByText("What does the router do?")).toBeDefined();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    // With no Send, New chat is the pane's one oxblood element.
    expect(screen.getByRole("button", { name: "New chat" }).getAttribute("data-variant")).toBe(
      "default",
    );
  });

  it("sends with Enter only: never with Shift+Enter, nor an empty question", async () => {
    fetchMock.mockImplementation(services({ [`GET ${SESSION}`]: () => Response.json(detail()) }));
    renderChat();
    const box = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Your question" });
    expect(screen.getByRole("button", { name: "Send" })).toHaveProperty("disabled", true);
    fireEvent.change(box, { target: { value: "   " } });
    fireEvent.keyDown(box, { key: "Enter" });
    fireEvent.change(box, { target: { value: "One line" } });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    // Safari ends the composition before the Enter that confirms a candidate: its keyCode is 229.
    fireEvent.keyDown(box, { key: "Enter", keyCode: 229 });
    await act(() => Promise.resolve());
    expect(sent("POST", MESSAGES)).toHaveLength(0);
    expect(box.value).toBe("One line");
  });

  it("says why the chat could not be read, in the same pane", async () => {
    fetchMock.mockImplementation(
      services({
        [`GET ${SESSION}`]: () => Response.json({ error: "no_session" }, { status: 404 }),
      }),
    );
    renderChat();
    expect((await screen.findByRole("alert")).textContent).toBe("This chat could not be found.");
    expect(screen.getByRole("link", { name: "Open your latest chat" }).getAttribute("href")).toBe(
      `/repos/${FULL_NAME}/chat`,
    );
  });
});

describe("/repos/[owner]/[repo]/chat/[sessionId]", () => {
  function props(owner = "sindresorhus", repo = "is") {
    return {
      params: Promise.resolve({ owner, repo, sessionId: SESSION_IDS.routing }),
      searchParams: Promise.resolve({}),
    };
  }

  function serve(signedIn: unknown = SIGNED_IN, session = EARLIER) {
    fetchMock.mockImplementation(
      services({
        "GET /api/auth/get-session": () => Response.json(signedIn),
        "GET /api/account": () => Response.json(ACCOUNT),
        ...lookup(FULL_NAME, REPO_ID),
        ...lookup(FULL_NAME, REPO_ID, "SindreSorhus/IS"),
        [`GET ${SESSION}`]: () => Response.json(session),
      }),
    );
  }

  it("checks the member, then shows the chat the browser reads", async () => {
    serve();
    renderWithSwr(await ChatSessionPage(props()));
    expect(
      await screen.findByRole("heading", { level: 1, name: "How are routes matched?" }),
    ).toBeDefined();
    expect(within(conversation()).getByText("What does the router do?")).toBeDefined();
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Your question" }).value).toBe(
      "",
    );
  });

  it("is not found for a repository outside the Workspace", async () => {
    serve();
    expect(await isNotFound(ChatSessionPage(props("acme", "gone")))).toBe(true);
    expect(sent("GET", SESSION)).toHaveLength(0);
  });

  it("moves a name spelt in another case permanently to the stored spelling, with the chat", async () => {
    serve();
    expect(await redirectStatusOf(ChatSessionPage(props("SindreSorhus", "IS")))).toEqual({
      url: `/repos/${FULL_NAME}/chat/${SESSION_IDS.routing}`,
      status: 308,
    });
    expect(sent("GET", SESSION)).toHaveLength(0);
  });

  it("sends a signed-out visitor to sign in, and back to this chat after", async () => {
    serve(null);
    expect(await redirectOf(ChatSessionPage(props()))).toBe(
      `/sign-in?next=${encodeURIComponent(`/repos/${FULL_NAME}/chat/${SESSION_IDS.routing}`)}`,
    );
  });
});
