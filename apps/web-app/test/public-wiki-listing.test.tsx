import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { use, useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PublicWikiListing } from "@/components/public/public-wiki-listing";
import { SEARCH_DEBOUNCE_MS } from "@/lib/public-wikis";
import { urlOf } from "./helpers/next";

// A search replaces the route through Next's router (router.replace, a spy here); Next then
// renders the page again on the server and hands the listing a new first page, which a test
// does with rerender. "Show more" reads the next page from the browser, through the rewrite (a
// same-origin fetch of /api/public/wikis).
const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
const authClient = vi.hoisted(() => ({ signIn: { social: vi.fn() } }));
vi.mock("@/lib/auth-client", () => ({ authClient }));

const wiki = (fullName: string, publishedAt = "2026-11-16T09:00:00.000Z") => ({
  fullName,
  description: `What ${fullName} is for.`,
  language: "TypeScript",
  stars: 1_700,
  pageCount: 9,
  publishedAt,
});
const FLASK = wiki("pallets/flask");
const EXPRESS = wiki("expressjs/express");
const REQUESTS = wiki("psf/requests");
const ALL = { wikis: [FLASK, EXPRESS], total: 3, nextCursor: "page-2" };
const FLASK_ONLY = { wikis: [FLASK], total: 1, nextCursor: null };
const NONE = { wikis: [], total: 0, nextCursor: null };

const fetchMock = vi.fn<typeof fetch>();

/** The listing api-service would answer for each request, by its path and query string. */
function answers(routes: Record<string, unknown>) {
  fetchMock.mockImplementation((input) => {
    const body = routes[urlOf(input)];
    return Promise.resolve(
      body === undefined
        ? Response.json({ error: "not_found" }, { status: 404 })
        : Response.json(body),
    );
  });
}

/** A request that answers when the test says, with what it says. */
function slowAnswer(): (response: Response) => void {
  let answer: (response: Response) => void = () => undefined;
  fetchMock.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
  return (response) => answer(response);
}

function requested(): string[] {
  return fetchMock.mock.calls.map(([input]) => urlOf(input));
}

type Props = Parameters<typeof PublicWikiListing>[0];

function listing(props: Partial<Props> = {}) {
  return <PublicWikiListing initial={ALL} initialQuery="" signedIn={false} {...props} />;
}

function renderListing(props: Partial<Props> = {}) {
  return render(listing(props));
}

const box = () => screen.getByRole("searchbox", { name: "Search the public wikis" });
/** The wikis listed, by the names their cards link. */
const names = () =>
  screen
    .queryAllByRole("heading", { level: 2 })
    .flatMap((heading) => within(heading).queryAllByRole("link"))
    .map((link) => link.textContent);
const showMore = () => screen.getByRole("button", { name: "Show more" });

/** Clicks "Show more" as a pointer does: the button takes focus, then the click. */
function clickShowMore() {
  const button = showMore();
  button.focus();
  fireEvent.click(button);
}

/** Lets time pass (the debounce), then the promises it started settle and render. */
async function settle(ms = SEARCH_DEBOUNCE_MS) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** router.replace's arguments for a search whose address is `path`. */
const searchedFor = (path: string) => [path, { scroll: false }];

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  fetchMock.mockReset();
  router.replace.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("PublicWikiListing", () => {
  it("shows the first page it is given, with the count and Show more", () => {
    renderListing();
    expect(names()).toEqual(["pallets/flask", "expressjs/express"]);
    expect(screen.getByRole("status").textContent).toBe("3 wikis");
    expect(showMore()).toBeDefined();
    expect(screen.getByRole("search").getAttribute("action")).toBe("/wiki");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("searches once, a quarter of a second after the last key, by replacing the route", async () => {
    renderListing();

    fireEvent.change(box(), { target: { value: "fl" } });
    await settle(SEARCH_DEBOUNCE_MS - 50);
    fireEvent.change(box(), { target: { value: "flask " } });
    await settle(SEARCH_DEBOUNCE_MS - 1);
    expect(router.replace).not.toHaveBeenCalled();
    await settle(1);

    expect(router.replace.mock.calls).toEqual([searchedFor("/wiki?q=flask")]);
    // The server render lists what was found; the browser reads nothing for a search.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(box()).toHaveProperty("value", "flask ");
    await settle(SEARCH_DEBOUNCE_MS * 4);
    expect(router.replace).toHaveBeenCalledOnce();
  });

  it("searches at once on Enter, and only once", async () => {
    renderListing();

    fireEvent.change(box(), { target: { value: "express" } });
    fireEvent.submit(screen.getByRole("search"));
    expect(router.replace.mock.calls).toEqual([searchedFor("/wiki?q=express")]);

    // Neither the debounce nor a second Enter asks again for the same words.
    await settle(SEARCH_DEBOUNCE_MS * 2);
    fireEvent.submit(screen.getByRole("search"));
    await settle(SEARCH_DEBOUNCE_MS * 2);
    expect(router.replace).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("asks for every wiki again when the box is cleared after a search", async () => {
    renderListing();

    fireEvent.change(box(), { target: { value: "one" } });
    await settle();
    fireEvent.change(box(), { target: { value: "" } });
    await settle();

    expect(router.replace.mock.calls).toEqual([searchedFor("/wiki?q=one"), searchedFor("/wiki")]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("goes to /wiki when the box of a search is emptied", async () => {
    renderListing({ initial: FLASK_ONLY, initialQuery: "flask" });
    expect(box()).toHaveProperty("value", "flask");

    fireEvent.change(box(), { target: { value: "  " } });
    await settle();

    expect(router.replace.mock.calls).toEqual([searchedFor("/wiki")]);
  });

  it("says it is searching, outside the busy results, until the new render arrives", async () => {
    let arrive: () => void = () => undefined;
    const arrival = new Promise<void>((resolve) => (arrive = resolve));
    // Next's part: router.replace renders the page again in the transition the listing starts,
    // and holds that render until the server answers.
    function Page() {
      const [navigation, setNavigation] = useState<Promise<void> | null>(null);
      useEffect(() => {
        router.replace.mockImplementation(() => setNavigation(arrival));
      }, []);
      if (navigation) use(navigation);
      return listing();
    }
    render(<Page />);
    const results = () => screen.getByRole("list").closest("[aria-busy]");
    expect(results()?.getAttribute("aria-busy")).toBe("false");

    fireEvent.change(box(), { target: { value: "flask" } });
    await settle();

    expect(router.replace).toHaveBeenCalledOnce();
    expect(screen.getByRole("status").textContent).toBe("Searching…");
    expect(results()?.getAttribute("aria-busy")).toBe("true");
    // A screen reader that honours aria-busy holds back what is inside: the status is not.
    expect(screen.getByRole("status").closest("[aria-busy]")).toBeNull();

    await act(async () => {
      arrive();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByRole("status").textContent).toBe("3 wikis");
    expect(results()?.getAttribute("aria-busy")).toBe("false");
  });

  it("keeps what was typed meanwhile when the render for its own search arrives", async () => {
    const { rerender } = renderListing();
    fireEvent.change(box(), { target: { value: "flask" } });
    await settle();
    expect(router.replace.mock.calls).toEqual([searchedFor("/wiki?q=flask")]);

    // The reader types on before the server answers "flask".
    fireEvent.change(box(), { target: { value: "flask p" } });
    rerender(listing({ initial: FLASK_ONLY, initialQuery: "flask" }));

    expect(box()).toHaveProperty("value", "flask p");
    expect(names()).toEqual(["pallets/flask"]);
    expect(screen.getByRole("status").textContent).toBe("1 wiki");
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();

    // The debounce then asks for what the box says.
    await settle();
    expect(router.replace.mock.calls).toEqual([
      searchedFor("/wiki?q=flask"),
      searchedFor("/wiki?q=flask+p"),
    ]);
  });

  it("takes the box and the list from a render it did not ask for (Back, the header's link)", async () => {
    const { rerender } = renderListing();
    fireEvent.change(box(), { target: { value: "flask" } });
    await settle();
    rerender(listing({ initial: FLASK_ONLY, initialQuery: "flask" }));
    expect(names()).toEqual(["pallets/flask"]);

    // The header's "Public wikis": Next renders /wiki again and hands the listing its first page.
    rerender(listing({ initial: { ...ALL }, initialQuery: "" }));

    expect(box()).toHaveProperty("value", "");
    expect(names()).toEqual(["pallets/flask", "expressjs/express"]);
    expect(screen.getByRole("status").textContent).toBe("3 wikis");
    await settle(SEARCH_DEBOUNCE_MS * 2);
    expect(router.replace).toHaveBeenCalledOnce();
  });

  it("knows a render for older words it asked for as its own", async () => {
    const { rerender } = renderListing();
    fireEvent.change(box(), { target: { value: "fla" } });
    await settle();
    fireEvent.change(box(), { target: { value: "flask" } });
    await settle();
    expect(router.replace.mock.calls).toEqual([
      searchedFor("/wiki?q=fla"),
      searchedFor("/wiki?q=flask"),
    ]);

    // The render for "fla" arrives after "flask" was asked for: the box keeps what was typed,
    // and nothing is asked again.
    rerender(listing({ initial: { ...FLASK_ONLY }, initialQuery: "fla" }));
    expect(box()).toHaveProperty("value", "flask");
    expect(names()).toEqual(["pallets/flask"]);
    await settle(SEARCH_DEBOUNCE_MS * 2);
    expect(router.replace).toHaveBeenCalledTimes(2);

    rerender(listing({ initial: { ...FLASK_ONLY }, initialQuery: "flask" }));
    expect(box()).toHaveProperty("value", "flask");
  });

  it("takes the words of a render it did not ask for while a search is on its way", async () => {
    const { rerender } = renderListing();
    fireEvent.change(box(), { target: { value: "flask" } });
    await settle();

    // The header's "Public wikis" before "flask" was answered: /wiki is not a search the listing
    // asked for, although it is what the listing showed before.
    rerender(listing({ initial: { ...ALL }, initialQuery: "" }));

    expect(box()).toHaveProperty("value", "");
    await settle(SEARCH_DEBOUNCE_MS * 2);
    expect(router.replace).toHaveBeenCalledOnce();
  });

  it("appends the next page on Show more and moves focus to its first wiki", async () => {
    answers({
      "/api/public/wikis?cursor=page-2": { wikis: [REQUESTS], total: 3, nextCursor: null },
    });
    renderListing();

    clickShowMore();
    await settle(0);

    expect(requested()).toEqual(["/api/public/wikis?cursor=page-2"]);
    expect(names()).toEqual(["pallets/flask", "expressjs/express", "psf/requests"]);
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "psf/requests" }));
    expect(screen.queryByRole("button", { name: /^Show/ })).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("3 wikis");
  });

  it("shows more of the search it was rendered for", async () => {
    answers({
      "/api/public/wikis?q=web&cursor=web-2": {
        wikis: [REQUESTS],
        total: 3,
        nextCursor: "web-3",
      },
      "/api/public/wikis?q=web&cursor=web-3": { wikis: [FLASK], total: 3, nextCursor: null },
    });
    renderListing({
      initial: { wikis: [EXPRESS], total: 3, nextCursor: "web-2" },
      initialQuery: "web",
    });
    // Words typed but not yet searched do not change what Show more reads.
    fireEvent.change(box(), { target: { value: "web frame" } });

    clickShowMore();
    await settle(0);
    expect(names()).toEqual(["expressjs/express", "psf/requests"]);
    clickShowMore();
    await settle(0);

    expect(requested()).toEqual([
      "/api/public/wikis?q=web&cursor=web-2",
      "/api/public/wikis?q=web&cursor=web-3",
    ]);
    expect(names()).toEqual(["expressjs/express", "psf/requests", "pallets/flask"]);
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "pallets/flask" }));
    expect(screen.queryByRole("button", { name: /^Show/ })).toBeNull();
  });

  it("asks once while Show more loads, and keeps the button in reach, saying so", async () => {
    const answer = slowAnswer();
    renderListing();
    const button = showMore();
    button.focus();

    fireEvent.click(button);
    await settle(0);

    expect(button.textContent).toBe("Showing more…");
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.hasAttribute("disabled")).toBe(false);
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    await settle(0);
    expect(fetchMock).toHaveBeenCalledOnce();

    await act(async () => {
      answer(Response.json({ wikis: [REQUESTS], total: 3, nextCursor: null }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(names()).toEqual(["pallets/flask", "expressjs/express", "psf/requests"]);
    // The button held focus until it went, with no page after this one.
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "psf/requests" }));
  });

  it("leaves focus where the reader took it while Show more loaded", async () => {
    const answer = slowAnswer();
    renderListing();
    clickShowMore();
    await settle(0);

    // The reader goes back to the box and types before the page arrives.
    box().focus();
    fireEvent.change(box(), { target: { value: "fl" } });
    await act(async () => {
      answer(Response.json({ wikis: [REQUESTS], total: 3, nextCursor: null }));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(names()).toEqual(["pallets/flask", "expressjs/express", "psf/requests"]);
    expect(document.activeElement).toBe(box());
  });

  it("says so when Show more fails, keeps the list, and says it again on a second failure", async () => {
    fetchMock.mockResolvedValueOnce(new Response("upstream", { status: 500 }));
    const fail = slowAnswer();
    renderListing();

    clickShowMore();
    await settle(0);
    expect(screen.getByRole("alert").textContent).toBe(
      "Could not show more wikis. Try again in a moment.",
    );
    expect(names()).toEqual(["pallets/flask", "expressjs/express"]);

    // Trying again takes the alert away, so a second failure is announced again.
    clickShowMore();
    await settle(0);
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => {
      fail(new Response("upstream", { status: 503 }));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.getByRole("alert").textContent).toBe(
      "Could not show more wikis. Try again in a moment.",
    );
    expect(names()).toEqual(["pallets/flask", "expressjs/express"]);
    expect(showMore().getAttribute("aria-disabled")).toBeNull();
  });

  it("drops what Show more read once the server renders the page again", async () => {
    const answer = slowAnswer();
    const { rerender } = renderListing();
    clickShowMore();
    await settle(0);

    rerender(
      listing({
        initial: { wikis: [EXPRESS], total: 2, nextCursor: "web-2" },
        initialQuery: "web",
      }),
    );
    await act(async () => {
      answer(Response.json({ wikis: [REQUESTS], total: 3, nextCursor: null }));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(names()).toEqual(["expressjs/express"]);
    expect(showMore().getAttribute("aria-disabled")).toBeNull();
  });

  it("drops the pages Show more added when the server renders the page again", async () => {
    answers({
      "/api/public/wikis?cursor=page-2": { wikis: [REQUESTS], total: 3, nextCursor: null },
    });
    const { rerender } = renderListing();
    clickShowMore();
    await settle(0);
    expect(names()).toEqual(["pallets/flask", "expressjs/express", "psf/requests"]);

    rerender(listing({ initial: { ...ALL } }));

    expect(names()).toEqual(["pallets/flask", "expressjs/express"]);
    expect(showMore()).toBeDefined();
  });

  it("offers a visitor to sign in to add a repository no wiki matches, and to come back to it", () => {
    authClient.signIn.social.mockResolvedValue({ error: null });
    renderListing({ initial: NONE, initialQuery: "fastify" });

    const prompt = screen.getByRole("heading", { level: 2 }).parentElement!;
    expect(within(prompt).getByRole("heading").textContent).toBe(
      "No public wiki matches “fastify”",
    );
    expect(within(prompt).getByText(/By signing in you agree to/).textContent).toBe(
      "By signing in you agree to the Terms and the Privacy policy.",
    );
    fireEvent.click(within(prompt).getByRole("button", { name: "Sign in to add it" }));

    expect(authClient.signIn.social).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "github", callbackURL: "/?add=fastify" }),
    );
  });

  it("offers a member to add it to their Workspace", () => {
    renderListing({ initial: NONE, initialQuery: "fastify", signedIn: true });
    expect(
      screen.getByRole("link", { name: "Add it to your Workspace" }).getAttribute("href"),
    ).toBe("/?add=fastify");
  });

  it("offers a member to add one to their Workspace when there is no public wiki at all", () => {
    renderListing({ initial: NONE, signedIn: true });
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("No public wiki yet");
    expect(
      screen.getByText("Add a repository and Clavis writes its wiki, once, for everyone to read."),
    ).toBeDefined();
    expect(
      screen.getByRole("link", { name: "Add one to your Workspace" }).getAttribute("href"),
    ).toBe("/");
  });
});
