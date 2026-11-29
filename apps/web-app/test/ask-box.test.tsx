import { CHAT_QUESTION_MAX_CHARS, repoAdded } from "@clavis/shared";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { type Asker, AskBox } from "@/components/chat/ask-box";
import { keepQuestionForSignIn, takeKeptQuestion } from "@/lib/kept-question";
import { takeQuestion } from "@/lib/waiting-question";
import { REPO_ID, SESSION_IDS, jsonBody, services, summary } from "./helpers/chat";
import { ORG_ID } from "./helpers/workspace";

// The box goes through the web-app's real client (lib/api/client.ts) to a fake chat service
// behind fetch, so the session it starts parses with the shared schema as in the browser.
const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/wiki/acme/widgets/request-routing",
}));

const fetchMock = vi.fn<typeof fetch>();
const SESSIONS = `/api/orgs/org_a/repos/${REPO_ID}/chat/sessions`;
const STARTED = `/repos/acme/widgets/chat/${SESSION_IDS.started}`;
const ROUTING = { title: "Request routing" };

function serveStart() {
  fetchMock.mockImplementation(
    services({
      [`POST ${SESSIONS}`]: () =>
        Response.json(summary({ sessionId: SESSION_IDS.started, title: null }), { status: 201 }),
    }),
  );
}

function renderBox() {
  render(
    <AskBox
      fullName="acme/widgets"
      page={ROUTING}
      asker={{ kind: "member", orgId: ORG_ID, repoId: REPO_ID }}
    />,
  );
  return screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Your question" });
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  takeQuestion(SESSION_IDS.started);
});

afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe("AskBox", () => {
  it("names the repository and the page that goes with the question; Ask is teal, off while empty", () => {
    const box = renderBox();
    expect(box.getAttribute("placeholder")).toBe("Ask about acme/widgets");
    expect(screen.getByText("Request routing")).toBeDefined();
    expect(box.getAttribute("aria-describedby")).toBe(
      screen.getByText("This page goes with your question").id,
    );
    // The member's Workspace holds the repository: asking adds nothing.
    expect(screen.queryByText(/Asking adds/)).toBeNull();
    const ask = screen.getByRole("button", { name: "Ask" });
    // The page's oxblood is the current page's rule: Ask is the teal secondary.
    expect(ask.getAttribute("data-variant")).toBe("secondary");
    expect(ask).toHaveProperty("disabled", true);
    fireEvent.change(box, { target: { value: "   " } });
    expect(ask).toHaveProperty("disabled", true);
    // The page's words count toward the question's limit.
    expect(box.maxLength).toBe(
      CHAT_QUESTION_MAX_CHARS - 'About the page "Request routing": '.length,
    );
  });

  it("starts a chat, keeps the question about the page for it, and opens it", async () => {
    serveStart();
    const box = renderBox();
    fireEvent.change(box, { target: { value: "  How does a request find its handler?  " } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    await waitFor(() => expect(router.push).toHaveBeenCalledExactlyOnceWith(STARTED));
    expect(takeQuestion(SESSION_IDS.started)).toBe(
      'About the page "Request routing": How does a request find its handler?',
    );
    // Nothing of the question goes into the address.
    expect(String(router.push.mock.calls[0]?.[0])).not.toContain("?");
    // It stays pending while the browser moves to the chat: a second Ask starts nothing.
    expect(screen.getByRole("button", { name: "Ask" })).toHaveProperty("disabled", true);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("asks without the page once its chip is removed", async () => {
    serveStart();
    const box = renderBox();
    fireEvent.click(screen.getByRole("button", { name: "Ask without the page Request routing" }));
    expect(screen.queryByText("This page goes with your question")).toBeNull();
    expect(box.hasAttribute("aria-describedby")).toBe(false);
    expect(box.maxLength).toBe(CHAT_QUESTION_MAX_CHARS);
    fireEvent.change(box, { target: { value: "What does Widgets do?" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(router.push).toHaveBeenCalledOnce());
    expect(takeQuestion(SESSION_IDS.started)).toBe("What does Widgets do?");
  });

  it("asks with Enter only: Shift+Enter and an IME's Enter add a line", () => {
    serveStart();
    const box = renderBox();
    fireEvent.change(box, { target: { value: "One line" } });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(box, { key: "Enter", isComposing: true });
    // Safari ends the composition before the Enter that confirms a candidate: its keyCode is 229.
    fireEvent.keyDown(box, { key: "Enter", keyCode: 229 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("is a form named for the repository", () => {
    renderBox();
    expect(screen.getByRole("form", { name: "Ask about acme/widgets" })).toBeDefined();
  });

  it("keeps the focus in the box, open, when the page's chip is removed", () => {
    const box = renderBox();
    const remove = screen.getByRole("button", { name: "Ask without the page Request routing" });
    remove.focus();
    fireEvent.click(remove);
    expect(screen.queryByRole("button", { name: /Ask without the page/ })).toBeNull();
    expect(document.activeElement).toBe(box);
    expect(box.closest("form")?.getAttribute("data-open")).toBe("true");
  });

  it("says why a chat could not start, keeps the question, and can ask again", async () => {
    fetchMock.mockResolvedValue(
      Response.json({ error: "no_wiki", message: "No wiki yet." }, { status: 409 }),
    );
    const box = renderBox();
    fireEvent.change(box, { target: { value: "What does Widgets do?" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(
      "This repository has no wiki yet. Chat opens once its first wiki is published.",
    );
    expect(box.getAttribute("aria-describedby")).toContain(alert.id);
    expect(box.value).toBe("What does Widgets do?");
    expect(screen.getByRole("button", { name: "Ask" })).toHaveProperty("disabled", false);
    expect(router.push).not.toHaveBeenCalled();
    expect(takeQuestion(SESSION_IDS.started)).toBeNull();
  });

  it("is one line on a phone until it holds the focus or a question", () => {
    const box = renderBox();
    const form = box.closest("form");
    const group = box.closest("[data-slot=input-group]");
    expect(form?.getAttribute("data-open")).toBe("false");
    expect(group?.className).toContain("max-md:has-[>[data-align=block-end]]:flex-row");
    expect(box.rows).toBe(1);
    // Ask is an icon there, named for a screen reader.
    expect(screen.getByText("Ask").className).toContain("max-md:sr-only");

    fireEvent.focus(box);
    expect(form?.getAttribute("data-open")).toBe("true");
    expect(group?.className).not.toContain("flex-row");
    expect(box.rows).toBe(2);
    fireEvent.blur(box);
    expect(form?.getAttribute("data-open")).toBe("false");
    fireEvent.change(box, { target: { value: "Kept open by its question" } });
    expect(form?.getAttribute("data-open")).toBe("true");
  });
});

describe("AskBox, for a member whose Workspace lacks the repository", () => {
  // api-service's add answer: GitHub's own spelling of the name, and no Generation started.
  const ADDED = repoAdded.parse({
    repoId: REPO_ID,
    githubId: "3001",
    fullName: "Acme/Widgets",
    visibility: "public",
    defaultBranch: "main",
    sizeKb: 500,
    cloneUrl: "https://github.com/Acme/Widgets.git",
    generation: null,
  });

  function renderAdding() {
    render(
      <AskBox fullName="acme/widgets" page={ROUTING} asker={{ kind: "adding", orgId: ORG_ID }} />,
    );
    return screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Your question" });
  }

  it("says that asking adds the repository", () => {
    const box = renderAdding();
    const hint = screen.getByText("Asking adds acme/widgets to your Workspace");
    expect(hint.id).not.toBe("");
    expect(box.getAttribute("aria-describedby")?.split(" ")).toContain(hint.id);
  });

  it("adds it without a Generation, starts a chat on it, keeps the question and opens it", async () => {
    fetchMock.mockImplementation(
      services({
        "POST /api/orgs/org_a/repos": () => Response.json(ADDED, { status: 201 }),
        [`POST ${SESSIONS}`]: () =>
          Response.json(summary({ sessionId: SESSION_IDS.started, title: null }), { status: 201 }),
      }),
    );
    const box = renderAdding();
    fireEvent.change(box, { target: { value: "Where are routes matched?" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    await waitFor(() =>
      expect(router.push).toHaveBeenCalledExactlyOnceWith(
        `/repos/Acme/Widgets/chat/${SESSION_IDS.started}`,
      ),
    );
    const [, addInit] = fetchMock.mock.calls[0] ?? [];
    expect(jsonBody(addInit)).toEqual({ ref: "acme/widgets", generate: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(takeQuestion(SESSION_IDS.started)).toBe(
      'About the page "Request routing": Where are routes matched?',
    );
  });

  it("says a chat's refusal after the add in the chat's words, the question kept", async () => {
    fetchMock.mockImplementation(
      services({
        "POST /api/orgs/org_a/repos": () => Response.json(ADDED, { status: 201 }),
        [`POST ${SESSIONS}`]: () =>
          Response.json({ error: "no_wiki", message: "No wiki yet." }, { status: 409 }),
      }),
    );
    const box = renderAdding();
    fireEvent.change(box, { target: { value: "Where are routes matched?" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This repository has no wiki yet. Chat opens once its first wiki is published.",
    );
    expect(box.value).toBe("Where are routes matched?");
    expect(screen.getByRole("button", { name: "Ask" })).toHaveProperty("disabled", false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(router.push).not.toHaveBeenCalled();
    expect(takeQuestion(SESSION_IDS.started)).toBeNull();
  });

  it("says the add's refusal in api-service's words, the question kept", async () => {
    fetchMock.mockImplementation(
      services({
        "POST /api/orgs/org_a/repos": () =>
          Response.json(
            {
              error: "no_public_wiki",
              message: "Clavis serves no public wiki of this repository now.",
            },
            { status: 409 },
          ),
      }),
    );
    const box = renderAdding();
    fireEvent.change(box, { target: { value: "Where are routes matched?" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Clavis serves no public wiki of this repository now.",
    );
    expect(box.value).toBe("Where are routes matched?");
    expect(screen.getByRole("button", { name: "Ask" })).toHaveProperty("disabled", false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(router.push).not.toHaveBeenCalled();
  });
});

describe("AskBox, for a visitor", () => {
  /** The sign-in page, told to come back to the public page the box is on. */
  const SIGN_IN = "/sign-in?next=%2Fwiki%2Facme%2Fwidgets%2Frequest-routing";
  const KEY = "clavis:kept-question:acme/widgets";
  const ABOUT_ROUTING = 'About the page "Request routing": ';
  const MEMBER: Asker = { kind: "member", orgId: ORG_ID, repoId: REPO_ID };
  const ADDING: Asker = { kind: "adding", orgId: ORG_ID };
  const VISITOR: Asker = { kind: "visitor" };

  function renderAs(asker: Asker) {
    const { unmount } = render(<AskBox fullName="acme/widgets" page={ROUTING} asker={asker} />);
    const box = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Your question" });
    return { box, unmount };
  }

  /** Lets the timers set as the box mounted run. */
  async function aTickLater() {
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
  }

  it("keeps the question in the tab and goes to sign in, back to this page", () => {
    const { box } = renderAs(VISITOR);
    const signIn = screen.getByRole("button", { name: "Sign in to ask" });
    // Nothing to send yet, but signing in is always on.
    expect(signIn).toHaveProperty("disabled", false);
    expect(signIn.getAttribute("data-variant")).toBe("secondary");
    // The icon a phone shows alone signs in; it is not the send arrow.
    expect(signIn.querySelector("svg")?.getAttribute("class")).toContain("lucide-log-in");
    expect(screen.queryByRole("button", { name: "Ask" })).toBeNull();
    expect(screen.queryByText(/Asking adds/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Ask without the page Request routing" }));
    fireEvent.change(box, { target: { value: "  Where are routes matched?  " } });
    fireEvent.click(signIn);
    expect(router.push).toHaveBeenCalledExactlyOnceWith(SIGN_IN);
    expect(takeKeptQuestion("acme/widgets")).toEqual({
      question: "Where are routes matched?",
      withPage: false,
      page: "Request routing",
    });
    // Nothing goes to a service, and nothing of the question into the address.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("goes to sign in with Enter too, the question kept", () => {
    const { box } = renderAs(VISITOR);
    fireEvent.change(box, { target: { value: "Where are routes matched?" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(router.push).toHaveBeenCalledExactlyOnceWith(SIGN_IN);
    expect(takeKeptQuestion("acme/widgets")).toEqual({
      question: "Where are routes matched?",
      withPage: true,
      page: "Request routing",
    });
  });

  it("goes to sign in from an empty box with the button, keeping nothing", () => {
    const { box } = renderAs(VISITOR);
    fireEvent.change(box, { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in to ask" }));
    expect(router.push).toHaveBeenCalledExactlyOnceWith(SIGN_IN);
    expect(sessionStorage.length).toBe(0);
  });

  it("does nothing for an Enter in an empty box, not even a new line", () => {
    const { box } = renderAs(VISITOR);
    expect(fireEvent.keyDown(box, { key: "Enter" })).toBe(false);
    fireEvent.change(box, { target: { value: "   " } });
    expect(fireEvent.keyDown(box, { key: "Enter" })).toBe(false);
    expect(router.push).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(0);
  });

  it.each([
    ["a member's", MEMBER],
    ["an adding member's", ADDING],
    ["a visitor's", VISITOR],
  ])(
    "fills %s box with the question kept for the repository a tick after it mounts, once, sending nothing",
    async (_, asker) => {
      keepQuestionForSignIn("ACME/widgets", {
        question: "Where are routes matched?",
        withPage: false,
        page: "Request routing",
      });
      const first = renderAs(asker);
      expect(first.box.value).toBe("");
      await waitFor(() => expect(first.box.value).toBe("Where are routes matched?"));
      // The chip as it was kept: removed. The box holds the focus, open.
      expect(screen.queryByText("This page goes with your question")).toBeNull();
      expect(document.activeElement).toBe(first.box);
      expect(first.box.closest("form")?.getAttribute("data-open")).toBe("true");
      expect(fetchMock).not.toHaveBeenCalled();
      expect(router.push).not.toHaveBeenCalled();
      first.unmount();

      // The question was taken: the next box holds nothing.
      const second = renderAs(asker);
      await aTickLater();
      expect(second.box.value).toBe("");
      expect(screen.getByText("This page goes with your question")).toBeDefined();
    },
  );

  it("brings the page's chip back only on the page the question was asked from", async () => {
    // Long enough to fill the box without the chip: it is kept whole.
    const question = "w".repeat(CHAT_QUESTION_MAX_CHARS);
    keepQuestionForSignIn("acme/widgets", { question, withPage: true, page: "Overview" });
    const { box } = renderAs(VISITOR);
    await waitFor(() => expect(box.value).toBe(question));
    expect(screen.queryByText("This page goes with your question")).toBeNull();
    expect(box.maxLength).toBe(CHAT_QUESTION_MAX_CHARS);
  });

  it("cuts a kept question to the room the box has with the page's chip", async () => {
    const question = "w".repeat(CHAT_QUESTION_MAX_CHARS);
    keepQuestionForSignIn("acme/widgets", { question, withPage: true, page: "Request routing" });
    const { box } = renderAs(VISITOR);
    const room = CHAT_QUESTION_MAX_CHARS - ABOUT_ROUTING.length;
    await waitFor(() => expect(box.value).toBe(question.slice(0, room)));
    expect(screen.getByText("This page goes with your question")).toBeDefined();
    expect(box.maxLength).toBe(room);
  });

  it("is taken once under React's double mount, and the box holds it", async () => {
    const reads = vi.spyOn(Storage.prototype, "getItem");
    onTestFinished(() => reads.mockRestore());
    keepQuestionForSignIn("acme/widgets", {
      question: "Where are routes matched?",
      withPage: true,
      page: "Request routing",
    });
    render(
      <StrictMode>
        <AskBox fullName="acme/widgets" page={ROUTING} asker={VISITOR} />
      </StrictMode>,
    );
    const box = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Your question" });
    await waitFor(() => expect(box.value).toBe("Where are routes matched?"));
    await aTickLater();
    expect(box.value).toBe("Where are routes matched?");
    expect(screen.getByText("This page goes with your question")).toBeDefined();
    expect(reads.mock.calls.filter(([key]) => key === KEY)).toHaveLength(1);
    expect(sessionStorage.length).toBe(0);
  });
});
