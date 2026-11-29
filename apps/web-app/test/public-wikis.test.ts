import { describe, expect, it } from "vitest";
import {
  formatStars,
  groupDigits,
  ownerInitials,
  pageCountText,
  publicWikisApiPath,
  publicWikisPath,
  searchQuery,
  wikiCountText,
} from "@/lib/public-wikis";
import { formatUtcDay } from "@/lib/utc-time";
import { addRepositoryPath, suggestedRepository } from "@/lib/workspace";

describe("searchQuery", () => {
  it("reads the first value, trimmed, and nothing as no search", () => {
    expect(searchQuery("  web framework ")).toBe("web framework");
    expect(searchQuery(["flask", "express"])).toBe("flask");
    expect(searchQuery([])).toBe("");
    expect(searchQuery(undefined)).toBe("");
    expect(searchQuery(null)).toBe("");
  });

  it("cuts a search to the 100 characters api-service accepts", () => {
    expect(searchQuery("a".repeat(150))).toBe("a".repeat(100));
  });

  it("drops NUL characters, which api-service refuses", () => {
    expect(searchQuery("fla\u0000sk")).toBe("flask");
    expect(searchQuery("\u0000")).toBe("");
  });
});

describe("the listing's addresses", () => {
  it("keeps the words in ?q=, and none at /wiki", () => {
    expect(publicWikisPath("")).toBe("/wiki");
    expect(publicWikisPath("   ")).toBe("/wiki");
    expect(publicWikisPath(" web framework ")).toBe("/wiki?q=web+framework");
    expect(publicWikisPath("a&b=c#d")).toBe("/wiki?q=a%26b%3Dc%23d");
  });

  it("asks api-service for a search, a cursor and a page size", () => {
    expect(publicWikisApiPath()).toBe("/api/public/wikis");
    expect(publicWikisApiPath({ query: " flask ", cursor: "abc_-", limit: 6 })).toBe(
      "/api/public/wikis?q=flask&cursor=abc_-&limit=6",
    );
    expect(publicWikisApiPath({ query: "", cursor: null })).toBe("/api/public/wikis");
  });
});

describe("a card's words", () => {
  it("rounds stars down, as k and M", () => {
    expect(
      [0, 940, 999, 1_000, 1_750, 9_999, 10_000, 66_400, 999_999, 1_250_000, 34_500_000].map(
        formatStars,
      ),
    ).toEqual(["0", "940", "999", "1k", "1.7k", "9.9k", "10k", "66k", "999k", "1.2M", "34M"]);
  });

  it("groups digits the same everywhere", () => {
    expect([7, 1_700, 1_234_567].map(groupDigits)).toEqual(["7", "1,700", "1,234,567"]);
  });

  it("counts pages and wikis", () => {
    expect([pageCountText(1), pageCountText(14), pageCountText(1_200)]).toEqual([
      "1 page",
      "14 pages",
      "1,200 pages",
    ]);
    expect([wikiCountText(0), wikiCountText(1), wikiCountText(48)]).toEqual([
      "0 wikis",
      "1 wiki",
      "48 wikis",
    ]);
  });

  it("stands two letters of the owner for an avatar", () => {
    expect(ownerInitials("sindresorhus/is")).toBe("SI");
    expect(ownerInitials("x/y")).toBe("X");
  });

  it("writes a publish time as its UTC day", () => {
    expect(formatUtcDay("2026-11-18T23:30:00.000Z")).toBe("18 Nov 2026");
    expect(formatUtcDay("not a date")).toBe("not a date");
  });
});

describe("adding a repository from a public page", () => {
  it("goes home with the repository in ?add=, which home hands to the Workspace", () => {
    expect(addRepositoryPath("fastify")).toBe("/?add=fastify");
    expect(addRepositoryPath(" fastify/fastify ")).toBe("/?add=fastify%2Ffastify");
    expect(addRepositoryPath("  ")).toBe("/");
  });

  it("reads ?add= as the add form takes it: first value, trimmed, 300 characters at most", () => {
    expect(suggestedRepository(" acme/widgets ")).toBe("acme/widgets");
    expect(suggestedRepository(["a/b", "c/d"])).toBe("a/b");
    expect(suggestedRepository(undefined)).toBe("");
    expect(suggestedRepository("r".repeat(400))).toHaveLength(300);
  });
});
