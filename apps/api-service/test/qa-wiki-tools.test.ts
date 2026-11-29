import { randomUUID } from "node:crypto";
import type { ToolExecutionOptions, ToolSet } from "ai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client.js";
import {
  WIKI_PAGE_TOOL_MAX_CHARS,
  createWikiReadLedger,
  createWikiTools,
  type WikiReadLedger,
} from "../src/qa/wiki-tools.js";
import { repeatNote } from "../src/tools/repeat-memo.js";
import type { RevisionRef } from "../src/wiki/types.js";
import { resetTestDb, seedOrganizations, setupTestDb } from "./helpers/test-db.js";
import { insertRepo, planned, publishWiki, storedPage } from "./helpers/wiki-fixture.js";

const ORG_A = "org_wiki_tools_a";
/** Another tenant: it reads public wikis, never ORG_A's private one. */
const ORG_B = "org_wiki_tools_b";

/** 11 characters of heading, then the tool's cap: 11 characters over it. */
const LONG_PAGE = `# Storage\n\n${"s".repeat(WIKI_PAGE_TOOL_MAX_CHARS)}`;

let db: Db;
let close: () => Promise<void>;
let publicRevision: RevisionRef;
let privateRevision: RevisionRef;

beforeAll(async () => {
  ({ db, close } = setupTestDb());
  await resetTestDb();
  await seedOrganizations([ORG_A, ORG_B]);

  const publicRepo = await insertRepo(db, {
    fullName: `acme/wiki-tools-${randomUUID().slice(0, 8)}`,
    visibility: "public",
    orgs: [ORG_A, ORG_B],
  });
  publicRevision = {
    revisionId: await publishWiki(db, {
      repoId: publicRepo,
      orgId: null,
      outline: {
        pages: [
          planned("overview", "overview"),
          planned("architecture", "architecture"),
          planned("storage", "topic"),
        ],
      },
      pages: [
        storedPage("overview", 0),
        storedPage("architecture", 1),
        storedPage("storage", 2, LONG_PAGE),
      ],
    }),
    orgId: null,
  };

  const privateRepo = await insertRepo(db, {
    fullName: `acme/wiki-tools-private-${randomUUID().slice(0, 8)}`,
    visibility: "private",
    orgs: [ORG_A, ORG_B],
  });
  privateRevision = {
    revisionId: await publishWiki(db, { repoId: privateRepo, orgId: ORG_A }),
    orgId: ORG_A,
  };
});

afterAll(async () => {
  await close();
});

const callOptions: ToolExecutionOptions<unknown> = {
  toolCallId: "call-1",
  messages: [],
  context: undefined,
};

function toolsFor(
  orgId: string,
  revision: RevisionRef,
  opts: { ledger?: WikiReadLedger; signal?: AbortSignal; db?: Db } = {},
): { tools: ToolSet; ledger: WikiReadLedger } {
  const ledger = opts.ledger ?? createWikiReadLedger();
  return {
    tools: createWikiTools(opts.db ?? db, { orgId, revision, ledger, signal: opts.signal }),
    ledger,
  };
}

/** The test database, except that its first transaction fails, as a dropped connection does. */
function dbFailingOnce(): Db {
  let failures = 1;
  return new Proxy(db, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (property !== "transaction" || typeof value !== "function") return value;
      return (...args: unknown[]): unknown => {
        if (failures-- > 0) return Promise.reject(new Error("Connection terminated unexpectedly"));
        return Reflect.apply(value, target, args);
      };
    },
  });
}

/** Runs read_wiki_page the way the AI SDK does (execute with call options) and returns its text. */
async function readPage(
  tools: ToolSet,
  slug: string,
  options: ToolExecutionOptions<unknown> = callOptions,
): Promise<string> {
  const execute = tools.read_wiki_page?.execute;
  if (!execute) throw new Error("read_wiki_page is not executable");
  const output: unknown = await execute({ slug }, options);
  if (typeof output !== "string") throw new Error(`read_wiki_page returned ${typeof output}`);
  return output;
}

describe("read_wiki_page", () => {
  it("returns a page's Markdown under its title, and records the read", async () => {
    const { tools, ledger } = toolsFor(ORG_A, publicRevision);

    expect(await readPage(tools, "architecture")).toBe(
      'Wiki page "architecture": Title of architecture\n\n# architecture\n\nBody of architecture.\n',
    );
    expect(ledger.pages()).toEqual([{ slug: "architecture", title: "Title of architecture" }]);
  });

  it("cuts a long page at WIKI_PAGE_TOOL_MAX_CHARS and says so", async () => {
    const { tools } = toolsFor(ORG_A, publicRevision);

    expect(await readPage(tools, "storage")).toBe(
      `Wiki page "storage": Title of storage\n\n${LONG_PAGE.slice(0, 24_000)}\n\n` +
        "[cut at 24000 characters: 11 more not shown]",
    );
  });

  it("answers a slug this wiki does not have with Error text, and records nothing", async () => {
    const { tools, ledger } = toolsFor(ORG_A, publicRevision);

    const answer = await readPage(tools, "deployment");
    expect(answer).toMatch(/^Error: /);
    expect(answer).toContain('"deployment"');
    expect(ledger.pages()).toEqual([]);
  });

  it("answers a malformed slug with Error text", async () => {
    const { tools, ledger } = toolsFor(ORG_A, publicRevision);

    for (const slug of ["", "../secrets", "Architecture", "a".repeat(61), "architecture.md"]) {
      expect(await readPage(tools, slug), slug).toMatch(/^Error: /);
    }
    expect(ledger.pages()).toEqual([]);
  });

  it("accepts a slug written the way the wiki links it", async () => {
    const { tools } = toolsFor(ORG_A, publicRevision);

    expect(await readPage(tools, " ./architecture ")).toMatch(/^Wiki page "architecture"/);
  });

  it("lists each page it read once, first read first", async () => {
    const { tools, ledger } = toolsFor(ORG_A, publicRevision);

    await readPage(tools, "storage");
    await readPage(tools, "overview");
    await readPage(tools, "deployment");
    // Another spelling of the same page: read again, and listed once.
    expect(await readPage(tools, "./storage")).toMatch(/^Wiki page "storage"/);
    expect(ledger.pages()).toEqual([
      { slug: "storage", title: "Title of storage" },
      { slug: "overview", title: "Title of overview" },
    ]);
  });

  it("answers a repeated call with a note, and records the page once", async () => {
    const records: string[] = [];
    const inner = createWikiReadLedger();
    const ledger: WikiReadLedger = {
      record(page) {
        records.push(page.slug);
        inner.record(page);
      },
      pages: () => inner.pages(),
    };
    const { tools } = toolsFor(ORG_A, publicRevision, { ledger });

    expect(await readPage(tools, "architecture")).toMatch(/^Wiki page "architecture"/);
    expect(await readPage(tools, "architecture")).toBe(repeatNote("read_wiki_page"));
    expect(records).toEqual(["architecture"]);
    expect(ledger.pages()).toEqual([{ slug: "architecture", title: "Title of architecture" }]);
  });

  it("answers a repeated mistake with the note", async () => {
    const { tools } = toolsFor(ORG_A, publicRevision);

    for (const slug of ["Architecture", "deployment"]) {
      expect(await readPage(tools, slug), slug).toMatch(/^Error: /);
      expect(await readPage(tools, slug), slug).toBe(repeatNote("read_wiki_page"));
    }
  });

  it("reads the page again after the database failed", async () => {
    const { tools, ledger } = toolsFor(ORG_A, publicRevision, { db: dbFailingOnce() });

    expect(await readPage(tools, "overview")).toBe("Error: the tool failed unexpectedly");
    expect(ledger.pages()).toEqual([]);
    expect(await readPage(tools, "overview")).toMatch(/^Wiki page "overview"/);
    expect(await readPage(tools, "overview")).toBe(repeatNote("read_wiki_page"));
    expect(ledger.pages()).toEqual([{ slug: "overview", title: "Title of overview" }]);
  });

  it("never takes another tool set's call for a repeat", async () => {
    await readPage(toolsFor(ORG_A, publicRevision).tools, "overview");
    expect(await readPage(toolsFor(ORG_A, publicRevision).tools, "overview")).toMatch(
      /^Wiki page "overview"/,
    );
  });

  it("reads a public wiki in any Organization's context", async () => {
    const { tools } = toolsFor(ORG_B, publicRevision);

    expect(await readPage(tools, "overview")).toMatch(/^Wiki page "overview"/);
  });

  it("cannot read another Organization's private wiki", async () => {
    const own = toolsFor(ORG_A, privateRevision);
    expect(await readPage(own.tools, "overview")).toMatch(/^Wiki page "overview"/);

    const other = toolsFor(ORG_B, privateRevision);
    expect(await readPage(other.tools, "overview")).toMatch(/^Error: /);
    expect(other.ledger.pages()).toEqual([]);
  });

  it("throws when the answer is cancelled instead of answering with text", async () => {
    const stopped = new AbortController();
    stopped.abort();
    const { tools } = toolsFor(ORG_A, publicRevision, { signal: stopped.signal });
    await expect(readPage(tools, "overview")).rejects.toThrow();

    const call = new AbortController();
    call.abort();
    const { tools: open } = toolsFor(ORG_A, publicRevision);
    await expect(
      readPage(open, "overview", { ...callOptions, abortSignal: call.signal }),
    ).rejects.toThrow();
  });
});

describe("createWikiReadLedger", () => {
  it("keeps the first read's place and lists a page once", () => {
    const ledger = createWikiReadLedger();
    ledger.record({ slug: "b", title: "B" });
    ledger.record({ slug: "a", title: "A" });
    ledger.record({ slug: "b", title: "B again" });

    expect(ledger.pages()).toEqual([
      { slug: "b", title: "B" },
      { slug: "a", title: "A" },
    ]);
  });
});
