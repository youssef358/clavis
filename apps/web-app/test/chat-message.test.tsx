import type { ChatAnswerOutcome, ChatMessageView } from "@clavis/shared";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ChatMessage } from "@/components/chat/chat-message";
import { toChatMessages, type ClavisChatMessage } from "@/lib/chat";
import type { WikiBase } from "@/lib/wiki/paths";
import {
  FULL_NAME,
  MESSAGE_IDS,
  PINNED_SHA,
  REPO_ID,
  answer,
  metadata,
  question,
} from "./helpers/chat";

// The real component lazy-loads mermaid, which jsdom cannot lay out: an answer only has to hand
// it the fence's source.
vi.mock("@/components/wiki/mermaid-diagram", () => ({
  MermaidDiagram: ({ source }: { source: string }) => (
    <div data-testid="mermaid-diagram">{source}</div>
  ),
}));

const BASE: WikiBase = { kind: "org", orgId: "org_a", repoId: REPO_ID, fullName: FULL_NAME };
const SLUGS: ReadonlySet<string> = new Set(["overview", "request-routing"]);
const WIKI = `/repos/${FULL_NAME}/wiki`;
const BLOB = `https://github.com/${FULL_NAME}/blob/${PINNED_SHA}`;
const EXTERNAL_REL = "nofollow ugc noopener noreferrer";
const CHECKOUT_PENDING = {
  code: "checkout_pending",
  message: "The code was not ready in time, so this answer comes from the wiki only.",
};

function show(message: ClavisChatMessage): HTMLElement {
  return render(
    <ChatMessage
      message={message}
      base={BASE}
      slugs={SLUGS}
      fullName={FULL_NAME}
      commitSha={PINNED_SHA}
    />,
  ).container;
}

/** A stored message as the chat hands it to useChat. */
function stored(view: ChatMessageView): ClavisChatMessage {
  const [message] = toChatMessages([view]);
  if (!message) throw new Error("toChatMessages dropped the message");
  return message;
}

function anchors(container: HTMLElement) {
  return [...container.querySelectorAll("a")].map((a) => ({
    text: a.textContent,
    href: a.getAttribute("href"),
    rel: a.getAttribute("rel"),
  }));
}

/** Opens an answer's folded Sources. */
function openSources(): void {
  fireEvent.click(screen.getByRole("button", { name: /^Sources \(\d+\)$/ }));
}

describe("ChatMessage", () => {
  it("shows a question as the member wrote it, in a muted bubble on the right", () => {
    const written = "Is **this** <b>bold</b>? [see](https://evil.example)\nSecond line";
    const container = show(stored(question(MESSAGE_IDS.q1, written)));
    expect(container.querySelectorAll("strong, b, a, img")).toHaveLength(0);
    const bubble = container.querySelector("[data-slot=bubble-content]");
    // Said to a screen reader as the member's, then exactly as written, never as markdown.
    expect(bubble?.querySelector(".sr-only")?.textContent).toBe("You asked: ");
    expect(bubble?.textContent).toBe(`You asked: ${written}`);
    expect(bubble?.closest("[data-slot=bubble]")?.getAttribute("data-variant")).toBe("muted");
    expect(bubble?.closest("[data-slot=message]")?.getAttribute("data-align")).toBe("end");
  });

  it("renders an answer across the column with the wiki's rules, its Sources folded", () => {
    const container = show(
      stored(
        answer(
          MESSAGE_IDS.a1,
          "The [router](./request-routing) matches [routes](./removed-page); see " +
            "[the docs](https://example.com/docs), not [this](javascript:alert(1)).\n\n" +
            "![flow](https://tracker.example/pixel.png)\n\n<script>alert(2)</script>",
          metadata({
            citations: [
              { path: "src/router.ts", startLine: 12, endLine: 40 },
              { path: "../secrets.txt", startLine: 1, endLine: 2 },
            ],
            wikiPages: [
              { slug: "request-routing", title: "Request routing" },
              { slug: "gone-page", title: "Gone page" },
            ],
          }),
        ),
      ),
    );
    const message = container.querySelector("[data-slot=message]");
    expect(message?.getAttribute("data-align")).toBe("start");
    expect(container.querySelector("[data-slot=bubble]")).toBeNull();
    expect(container.querySelector(".sr-only")?.textContent).toBe("Clavis answered:");

    // Inline, only a page of the pinned revision and an http(s) URL become links.
    const prose = container.querySelector(".wiki-prose");
    expect(prose).not.toBeNull();
    expect(anchors(prose as HTMLElement)).toEqual([
      { text: "router", href: `${WIKI}/request-routing`, rel: null },
      { text: "the docs", href: "https://example.com/docs", rel: EXTERNAL_REL },
    ]);
    expect(prose?.textContent).toContain("routes");
    expect(prose?.textContent).toContain("[image: flow]");
    expect(prose?.textContent).toContain("<script>alert(2)</script>");
    expect(container.querySelectorAll("img, script")).toHaveLength(0);

    // The Sources are folded until asked for.
    expect(screen.queryByRole("link", { name: "src/router.ts, lines 12–40" })).toBeNull();
    openSources();
    // Code Sources link to the read lines at the pinned commit; a path citationUrl refuses
    // is left out.
    expect(screen.getByRole("heading", { name: "Code read" })).toBeDefined();
    expect(
      screen.getByRole("link", { name: "src/router.ts, lines 12–40" }).getAttribute("href"),
    ).toBe(`${BLOB}/src/router.ts#L12-L40`);
    expect(container.textContent).not.toContain("secrets");
    // The wiki pages read link to their page; one the pinned revision lacks is its title.
    const read = screen.getByRole("navigation", { name: "Wiki pages read" });
    expect(anchors(read)).toEqual([
      { text: "Request routing", href: `${WIKI}/request-routing`, rel: null },
    ]);
    expect(within(read).getByText("Gone page")).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("sets an answer's headings one level down, so none is a page title", () => {
    const container = show(
      stored(answer(MESSAGE_IDS.a1, "# Routing\n\nRoutes are matched.\n\n## Order\n\nIn order.")),
    );
    // The renderer's chat variant sets them compactly.
    expect(container.querySelector(".wiki-prose.wiki-prose-chat")).not.toBeNull();
    expect(screen.queryAllByRole("heading", { level: 1 })).toHaveLength(0);
    expect(screen.getByRole("heading", { level: 2, name: "Routing" })).toBeDefined();
    expect(screen.getByRole("heading", { level: 3, name: "Order" })).toBeDefined();
  });

  it("shows what an answer relied on first, and everything it read folded under it", () => {
    show(
      stored(
        answer(
          MESSAGE_IDS.a1,
          "The router matches routes in order.",
          metadata({
            citations: [{ path: "src/router.ts", startLine: 12, endLine: 40 }],
            wikiPages: [{ slug: "request-routing", title: "Request routing" }],
            reliedOn: {
              citations: [{ path: "src/router.ts", startLine: 20, endLine: 31 }],
              wikiPages: [],
            },
          }),
        ),
      ),
    );
    const sources = screen.getByRole("region", { name: "Sources" });
    const cited = within(sources).getByRole("link", { name: "src/router.ts, lines 20–31" });
    expect(cited.textContent).toBe("20–31");
    expect(cited.getAttribute("href")).toBe(`${BLOB}/src/router.ts#L20-L31`);
    const everything = screen.getByRole("button", { name: "Everything read (2)" });
    expect(everything.getAttribute("aria-expanded")).toBe("false");
    expect(
      sources.compareDocumentPosition(everything) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("hands a mermaid fence in an answer to the diagram component", () => {
    const container = show(
      stored(answer(MESSAGE_IDS.a1, "```mermaid\nflowchart TD\n  A --> B\n```")),
    );
    expect(container.querySelector("[data-testid=mermaid-diagram]")?.textContent).toBe(
      "flowchart TD\n  A --> B",
    );
  });

  it("says when an answer came from the wiki only", () => {
    show(
      stored(
        answer(
          MESSAGE_IDS.a1,
          "From the wiki: requests are matched in order.",
          metadata({
            mode: "wiki_only",
            citations: [],
            notice: CHECKOUT_PENDING,
            wikiOnly: CHECKOUT_PENDING,
          }),
        ),
      ),
    );
    // Its one notice is said once, outside the fold.
    expect(screen.getByRole("alert").textContent).toBe(CHECKOUT_PENDING.message);
    // No code was read: the Sources hold the wiki page alone.
    fireEvent.click(screen.getByRole("button", { name: "Sources (1)" }));
    expect(screen.queryByRole("heading", { name: "Code read" })).toBeNull();
    expect(screen.queryByRole("link", { name: /^src\// })).toBeNull();
    expect(screen.getByRole("link", { name: "Request routing" }).getAttribute("href")).toBe(
      `${WIKI}/request-routing`,
    );
  });

  it("says an answer came from the wiki only even when it did not finish", () => {
    show(
      stored(
        answer(
          MESSAGE_IDS.a1,
          "From the wiki so far",
          metadata({
            outcome: "stopped",
            mode: "wiki_only",
            citations: [],
            notice: { code: "stopped", message: "This answer was stopped before it finished." },
            wikiOnly: CHECKOUT_PENDING,
          }),
        ),
      ),
    );
    expect(screen.getAllByRole("alert").map((alert) => alert.textContent)).toEqual([
      "This answer was stopped before it finished.",
      CHECKOUT_PENDING.message,
    ]);
  });

  const NOTICES: Array<[outcome: ChatAnswerOutcome, code: string, message: string]> = [
    ["stopped", "stopped", "You stopped this answer."],
    ["incomplete", "incomplete", "The answer stopped before it was finished."],
    ["failed", "llm_unreachable", "The model provider could not be reached. Try again later."],
  ];

  it.each(NOTICES)("shows a %s answer's notice as an alert", (outcome, code, message) => {
    show(
      stored(
        answer(MESSAGE_IDS.a1, "Routes are", metadata({ outcome, notice: { code, message } })),
      ),
    );
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe(message);
    // Only a failure is shown as one.
    expect(alert.className.includes("text-destructive")).toBe(outcome === "failed");
    expect(screen.getByText("Routes are")).toBeDefined();
  });

  it("shows an answer still streaming as its text alone", () => {
    show({
      id: "streaming",
      role: "assistant",
      parts: [
        { type: "step-start" },
        { type: "text", text: "Routes are matched", state: "streaming" },
      ],
    });
    expect(screen.getByText("Routes are matched")).toBeDefined();
    expect(screen.queryByRole("button", { name: /^Sources/ })).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Wiki pages read" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
