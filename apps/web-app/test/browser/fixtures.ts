import {
  INVITATION_DAYS,
  ORGANIZATION_NAME_MAX_LENGTH,
  accountView,
  chatAnswerMetadata,
  chatSessionDetail,
  chatSessionList,
  chatSessionSummary,
  chatStatusData,
  invitationForYou,
  invitationInput,
  invitationReview,
  llmConfigView,
  memberList,
  notificationList,
  orgInventory,
  organizationName,
  pendingInvitation,
  publicWikiEntry,
  publicWikiList,
  repoAdded,
  wikiPageResponse,
  wikiView,
  workspaceRepo,
  workspaceRepoList,
  type AccountView,
  type ChatSessionDetail,
  type InvitationForYou,
  type InvitationReview,
  type MemberList,
  type PendingInvitation,
  type PublicWikiList,
  type WikiPageResponse,
  type WikiView,
} from "@clavis/shared";
import { installUrl } from "../../lib/workspace";

// What the stub api-service and the stub chat service answer (test/browser/stub-api.ts,
// stub-chat.ts), each body parsed with the schema the web-app parses it with, so a fixture the
// services could never send fails at import instead of passing a browser test.
// test/browser-stub.test.ts imports them under Vitest too.
// sessionOf is Better Auth's shape, read by the app's server-only schema (lib/session.ts), not
// @clavis/shared's.

/**
 * The cookie a signed-in browser carries: Better Auth's name. Its value names who is signed in,
 * as `<persona>.signature` (helpers.ts signIn); any other value is Ada.
 */
export const SESSION_COOKIE = "better-auth.session_token";

/**
 * Ada's Organization, with repositories. Its name is long enough to wrap over several lines in
 * the header on a phone's menu, so the browser tests see the header at its most crowded.
 */
export const ORG = {
  id: "org_acme",
  name: "Acme Widgets Research Laboratory of Applied Fastener Metallurgy and Sprocket Engineering",
} as const;

/** Nora's Organization, just created: its Workspace is empty, so its page shows the first-run panel. */
export const EMPTY_ORG = { id: "org_northwind", name: "Northwind" } as const;

/** Grace's own Organization, empty, while an invitation to Acme waits for her answer. */
export const OWN_ORG = { id: "org_ghopper", name: "ghopper" } as const;

/**
 * Dana's Organization: she is its only member and it holds content, so accepting her invitation
 * to Acme deletes it. Its name is the longest an Organization takes, with no place to break it.
 */
export const DELETED_ORG = {
  id: "org_longhouse",
  name: organizationName.parse("Longhouse".repeat(12).slice(0, ORGANIZATION_NAME_MAX_LENGTH)),
} as const;

/** Lars's Organization: he is its only admin and it has other members, so he cannot leave it. */
export const LAST_ADMIN_ORG = { id: "org_larder", name: "Larder" } as const;

/** Lee's Organization: a member among others, who leaves it by accepting. */
export const LEFT_ORG = { id: "org_leeward", name: "Leeward" } as const;

/**
 * Barbara's Organization, just created and empty. The one browser case that signs in as her asks
 * from acme/widgets' public wiki, which adds the repository to it: no other case reads it, so
 * that add changes nothing another case sees.
 */
export const ASKING_ORG = { id: "org_liskov", name: "Liskov Lab" } as const;

/**
 * Who the browser tests sign in as: Ada, an admin of Acme; Nora, the admin of Northwind;
 * Charles, a member of Acme; Grace, the admin of her own empty Organization, invited to Acme;
 * Alan, signing in for the first time with an invitation to Acme waiting, so no Organization is
 * made for him yet; Dana, Lars and Lee, invited to Acme from Organizations of their own that
 * accepting would delete, refuse to leave, or leave; and Barbara, the admin of an empty
 * Organization of her own, who adds acme/widgets to it by asking from its public wiki.
 */
export const PERSONAS = [
  "ada",
  "nora",
  "charles",
  "grace",
  "alan",
  "dana",
  "lars",
  "lee",
  "barbara",
] as const;
export type Persona = (typeof PERSONAS)[number];

const USERS: Record<Persona, { id: string; name: string; email: string }> = {
  ada: { id: "user_ada", name: "Ada Lovelace", email: "ada@example.com" },
  nora: { id: "user_nora", name: "Nora Northwind", email: "nora@example.com" },
  charles: { id: "user_charles", name: "Charles Babbage", email: "charles@example.com" },
  grace: { id: "user_grace", name: "Grace Hopper", email: "grace@example.com" },
  alan: { id: "user_alan", name: "Alan Turing", email: "alan@example.com" },
  dana: { id: "user_dana", name: "Dana Scully", email: "dana@example.com" },
  lars: { id: "user_lars", name: "Lars Ulrich", email: "lars@example.com" },
  lee: { id: "user_lee", name: "Lee Smolin", email: "lee@example.com" },
  barbara: { id: "user_barbara", name: "Barbara Liskov", email: "barbara@example.com" },
};

/** Better Auth's get-session body for a persona (lib/session.ts reads it). */
export function sessionOf(persona: Persona) {
  const user = USERS[persona];
  return {
    session: {
      id: `session_${persona}`,
      token: "browser-test",
      userId: user.id,
      expiresAt: "2026-12-31T00:00:00.000Z",
    },
    user: { ...user, image: null },
  };
}

/** The personas with an invitation to Acme, each from Ada and for their own GitHub account. */
export const INVITED = ["grace", "alan", "dana", "lars", "lee"] as const;
export type Invited = (typeof INVITED)[number];

const INVITED_LOGINS: Record<Invited, string> = {
  grace: "ghopper",
  alan: "aturing",
  dana: "dscully",
  lars: "lulrich",
  lee: "lsmolin",
};

const INVITATION_IDS: Record<Invited, string> = {
  grace: "5f0c2a8e-7d1b-4c3a-9e8f-1a2b3c4d5e6f",
  alan: "5f0c2a8e-7d1b-4c3a-9e8f-1a2b3c4d5e70",
  dana: "5f0c2a8e-7d1b-4c3a-9e8f-1a2b3c4d5e71",
  lars: "5f0c2a8e-7d1b-4c3a-9e8f-1a2b3c4d5e72",
  lee: "5f0c2a8e-7d1b-4c3a-9e8f-1a2b3c4d5e73",
};

const INVITED_AT = "2026-11-21T10:00:00.000Z";
const INVITATION_EXPIRES_AT = "2026-11-28T10:00:00.000Z";

/** The invitations to Acme, one per invited account, as each of them reads it. */
export const INVITATIONS = Object.fromEntries(
  INVITED.map((persona) => [
    persona,
    invitationForYou.parse({
      id: INVITATION_IDS[persona],
      organizationName: ORG.name,
      role: "member",
      inviterName: "Ada Lovelace",
      expiresAt: INVITATION_EXPIRES_AT,
    }),
  ]),
) as Record<Invited, InvitationForYou>;

/** Grace's invitation, the one most cases follow. */
export const INVITATION = INVITATIONS.grace;

/** api-service's `GET /api/account` for each persona. */
export const ACCOUNTS: Record<Persona, AccountView> = {
  ada: accountView.parse({ organization: { ...ORG, role: "admin" }, invitations: [] }),
  nora: accountView.parse({ organization: { ...EMPTY_ORG, role: "admin" }, invitations: [] }),
  charles: accountView.parse({ organization: { ...ORG, role: "member" }, invitations: [] }),
  grace: accountView.parse({
    organization: { ...OWN_ORG, role: "admin" },
    invitations: [INVITATIONS.grace],
  }),
  alan: accountView.parse({ organization: null, invitations: [INVITATIONS.alan] }),
  dana: accountView.parse({
    organization: { ...DELETED_ORG, role: "admin" },
    invitations: [INVITATIONS.dana],
  }),
  lars: accountView.parse({
    organization: { ...LAST_ADMIN_ORG, role: "admin" },
    invitations: [INVITATIONS.lars],
  }),
  lee: accountView.parse({
    organization: { ...LEFT_ORG, role: "member" },
    invitations: [INVITATIONS.lee],
  }),
  barbara: accountView.parse({ organization: { ...ASKING_ORG, role: "admin" }, invitations: [] }),
};

/** What deleting Dana's Organization would delete: her Workspace's three repositories among it. */
export const DELETED_ORG_INVENTORY = orgInventory.parse({
  members: 1,
  repositories: 3,
  privateWikis: 1,
  chats: 5,
  llmConfiguration: true,
  githubAccounts: ["dscully"],
  generationRuns: 4,
  notifications: 0,
  pendingInvitations: 0,
});

/** What accepting the invitation does, for each persona it is open to. */
export const REVIEWS: Partial<Record<Persona, InvitationReview>> = {
  grace: invitationReview.parse({
    invitation: INVITATIONS.grace,
    outcome: { kind: "discard", organization: OWN_ORG },
  }),
  alan: invitationReview.parse({ invitation: INVITATIONS.alan, outcome: { kind: "join" } }),
  dana: invitationReview.parse({
    invitation: INVITATIONS.dana,
    outcome: { kind: "delete", organization: DELETED_ORG, inventory: DELETED_ORG_INVENTORY },
  }),
  lars: invitationReview.parse({
    invitation: INVITATIONS.lars,
    outcome: { kind: "last_admin", organization: LAST_ADMIN_ORG },
  }),
  lee: invitationReview.parse({
    invitation: INVITATIONS.lee,
    outcome: { kind: "leave", organization: LEFT_ORG },
  }),
};

/**
 * A member's display name with no place to break it: the longest a page must hold without
 * scrolling sideways.
 */
export const LONG_MEMBER_NAME =
  "Wolfeschlegelsteinhausenbergerdorffwelchevoralternwarengewissenhaftschaferswessenschafewaren";

const ACME_MEMBERS = [
  {
    userId: "user_ada",
    name: "Ada Lovelace",
    githubLogin: "ada",
    role: "admin",
    joinedAt: "2026-11-01T10:00:00.000Z",
  },
  {
    userId: "user_charles",
    name: "Charles Babbage",
    githubLogin: "cbabbage",
    role: "member",
    joinedAt: "2026-11-02T10:00:00.000Z",
  },
  {
    userId: "user_long",
    name: LONG_MEMBER_NAME,
    githubLogin: "wolfeschlegelsteinhausenberger",
    role: "member",
    joinedAt: "2026-11-03T10:00:00.000Z",
  },
] as const;

/** Acme's pending invitations: one per invited account. */
const ACME_PENDING = INVITED.map((persona) =>
  pendingInvitation.parse({
    id: INVITATIONS[persona].id,
    githubLogin: INVITED_LOGINS[persona],
    role: "member",
    inviterName: "Ada Lovelace",
    createdAt: INVITED_AT,
    expiresAt: INVITATION_EXPIRES_AT,
  }),
);

/** Settings › Members of Acme as `persona` reads it: an admin's view has the invitations. */
export function membersOf(persona: "ada" | "charles"): MemberList {
  const you = USERS[persona].id;
  return memberList.parse({
    members: ACME_MEMBERS.map((member) => ({ ...member, you: member.userId === you })),
    invitations: persona === "ada" ? ACME_PENDING : null,
    canManage: persona === "ada",
  });
}

/**
 * What POST /api/orgs/:orgId/invitations answers for an invitation made `at` (an ISO time): the
 * pending invitation, open for INVITATION_DAYS from then.
 */
export function createdInvitation(
  input: ReturnType<typeof invitationInput.parse>,
  at: string,
): PendingInvitation {
  const expires = new Date(at);
  expires.setUTCDate(expires.getUTCDate() + INVITATION_DAYS);
  // A login already pending keeps its invitation (api-service's upsert): only its dates move.
  const pending = ACME_PENDING.find((invitation) => invitation.githubLogin === input.githubLogin);
  return pendingInvitation.parse({
    id: pending?.id ?? "5f0c2a8e-7d1b-4c3a-9e8f-1a2b3c4d5e80",
    githubLogin: input.githubLogin,
    role: input.role,
    inviterName: "Ada Lovelace",
    createdAt: at,
    expiresAt: expires.toISOString(),
  });
}

/** What deleting Acme would delete. */
export const INVENTORY = orgInventory.parse({
  members: ACME_MEMBERS.length,
  repositories: 3,
  privateWikis: 1,
  chats: 3,
  llmConfiguration: false,
  githubAccounts: ["acme"],
  generationRuns: 9,
  notifications: 2,
  pendingInvitations: ACME_PENDING.length,
});

/** What deleting an Organization that has only its admin, and no content, would delete. */
export const EMPTY_INVENTORY = orgInventory.parse({
  members: 1,
  repositories: 0,
  privateWikis: 0,
  chats: 0,
  llmConfiguration: false,
  githubAccounts: [],
  generationRuns: 0,
  notifications: 0,
  pendingInvitations: 0,
});

export const REPO_IDS = {
  widgets: "8a1f0c52-5d0e-4a8e-9a4c-2f1f8f7f6b11",
  engine: "8a1f0c52-5d0e-4a8e-9a4c-2f1f8f7f6b12",
  ledger: "8a1f0c52-5d0e-4a8e-9a4c-2f1f8f7f6b13",
} as const;

const SHA = "3f786850e387550fdab836ed7e6dc881de23001b";
const PUBLISHED_AT = "2026-11-08T10:15:00.000Z";

const TOC = [
  { slug: "overview", title: "Overview", summary: "What it is.", kind: "overview", position: 0 },
  {
    slug: "architecture",
    title: "Architecture",
    summary: "How the parts fit.",
    kind: "architecture",
    position: 1,
  },
  {
    slug: "request-routing",
    title: "Request routing",
    summary: "How a request finds its handler.",
    kind: "topic",
    position: 2,
  },
  {
    slug: "storage",
    title: "Storage",
    summary: "Where widgets are kept.",
    kind: "topic",
    position: 3,
  },
] as const;

/** acme/widgets' wiki: public, so its Organization is served the public revision too. */
export const WIKI: WikiView = wikiView.parse({
  repo: { repoId: REPO_IDS.widgets, fullName: "acme/widgets" },
  revision: {
    revisionId: "9b2f6a1e-3c4d-4e5f-8a9b-0c1d2e3f4a5b",
    commitSha: SHA,
    publishedAt: PUBLISHED_AT,
    scope: "public",
  },
  pages: TOC,
});

const MARKDOWN: Record<string, string> = {
  overview: `# Overview

Widgets is a small HTTP service that stores widgets and serves them by id. It is written in
TypeScript and runs on Node.

- [Architecture](./architecture) shows how its parts fit.
- [Request routing](./request-routing) follows a request to its handler.
`,
  architecture: `# Architecture

A request enters through the router, which picks a handler; handlers read and write the
store. See [Request routing](./request-routing) and [Storage](./storage).

\`\`\`mermaid
flowchart LR
  Client --> Router
  Router --> Handlers
  Handlers --> Store[(Store)]
\`\`\`

## Components

| Component | File | Role |
| --- | --- | --- |
| Router | \`src/router.ts\` | Matches a path to a handler |
| Store | \`src/store.ts\` | Keeps widgets in memory |

## Start-up

\`\`\`ts
export function start(port: number): Server {
  return createServer(route).listen(port);
}
\`\`\`

> The store is in memory: a restart empties it.

The service follows [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110) for its status codes.
`,
  "request-routing": `# Request routing

Each request is matched against the route table before any handler runs.
`,
  storage: `# Storage

Widgets live in a \`Map\` keyed by id.
`,
};

/** One page of the wiki, as both page routes answer it; null for a slug it does not have. */
export function wikiPage(slug: string): WikiPageResponse | null {
  const entry = TOC.find((page) => page.slug === slug);
  const markdown = MARKDOWN[slug];
  if (!entry || markdown === undefined) return null;
  return wikiPageResponse.parse({
    wiki: WIKI,
    page: {
      slug,
      title: entry.title,
      markdown,
      citations: [
        { path: "src/router.ts", startLine: 12, endLine: 40 },
        { path: "src/store.ts", startLine: 1, endLine: 28 },
        { path: "src/handlers/widgets/create-widget-handler.ts", startLine: 5, endLine: 30 },
        {
          path: "src/handlers/widgets/inventory/reservations/expire-stale-reservations-after-timeout.ts",
          startLine: 3,
          endLine: 41,
        },
      ],
      position: entry.position,
    },
  });
}

/** The time `days` days before acme/widgets' wiki was published. */
function daysBefore(days: number): string {
  return new Date(Date.parse(PUBLISHED_AT) - days * 86_400_000).toISOString();
}

/**
 * What the public listing tells of each wiki: its name, GitHub's description, language and stars,
 * then its page count. The publish day comes from its position, a day before the one above it.
 */
const DESCRIBED = [
  [
    "acme/gadgets",
    "Gadget catalogue: import, search and export, with a command-line tool.",
    "Go",
    940,
    12,
  ],
  ["northwind/orders", "Order intake and fulfilment for the Northwind shop.", "C#", 12_400, 18],
  ["contoso/billing", "Invoices, payment runs and the ledger behind them.", "Python", 3_250, 15],
  [
    "fabrikam/render",
    "A tile renderer for maps, in the browser and on the server.",
    "Rust",
    66_000,
    22,
  ],
  ["tailspin/booking", "Seat booking with holds, waitlists and refunds.", "Kotlin", 210, 9],
  ["adventure-works/catalog", null, null, null, 6],
  ["litware/lexer", "Tokenizes source text for the Litware compilers.", "C", 5_310, 7],
  [
    "proseware/notes",
    "A markdown notebook that syncs through plain files.",
    "TypeScript",
    27_000,
    11,
  ],
  ["wingtip/sockets", "WebSocket server and client with back-pressure.", "JavaScript", 106_000, 16],
  ["woodgrove/auth", "Session and token handling for the Woodgrove services.", "Go", 8_800, 13],
  ["relecloud/queue", "A durable job queue on Postgres.", "Ruby", 2_400, 10],
  // One word too long for a phone's column: a card must wrap it instead of widening the page.
  [
    "contoso/an_exceptionally_long_repository_name_without_spaces_at_all",
    "A repository whose name is a single long word.",
    "Java",
    35,
    4,
  ],
] as const;

/**
 * The public listing, newest published first: acme/widgets, whose public wiki the stub serves,
 * then 31 more whose pages it does not. 32 in all, so the listing has a second page.
 */
export const PUBLIC_WIKIS = publicWikiEntry.array().parse([
  {
    fullName: WIKI.repo.fullName,
    description: "A small HTTP service that stores widgets and serves them by id.",
    language: "TypeScript",
    stars: 1_700,
    pageCount: TOC.length,
    publishedAt: PUBLISHED_AT,
  },
  ...DESCRIBED.map(([fullName, description, language, stars, pageCount], index) => ({
    fullName,
    description,
    language,
    stars,
    pageCount,
    publishedAt: daysBefore(index + 1),
  })),
  ...Array.from({ length: 19 }, (_, index) => ({
    fullName: `acme/tool-${index + 13}`,
    description: `Tool ${index + 13} of the Acme tool chain.`,
    language: "Shell",
    stars: 10 * (index + 13),
    pageCount: 3,
    publishedAt: daysBefore(index + 13),
  })),
]);

/**
 * A page of the public listing, as api-service answers `GET /api/public/wikis`: every word of
 * `q` in the name or the description, ignoring case; `limit` at a time (30 at most); the cursor
 * is the stub's own (where the next page starts), as opaque to the web-app as api-service's.
 * `null` for a query api-service refuses with a 400: `q` over 100 characters or with a NUL,
 * a `limit` that is not digits from 1 to 30, a `cursor` that is not a position in the matched
 * list (api-service refuses one it did not issue; the stub can only tell one outside the list).
 */
export function publicWikis(params: URLSearchParams): PublicWikiList | null {
  const query = params.get("q") ?? "";
  if (query.length > 100 || query.includes("\u0000")) return null;
  const limitText = params.get("limit");
  const limit = limitText === null ? 30 : /^\d+$/.test(limitText) ? Number(limitText) : 0;
  if (limit < 1 || limit > 30) return null;

  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const found = PUBLIC_WIKIS.filter((wiki) =>
    words.every(
      (word) =>
        wiki.fullName.toLowerCase().includes(word) ||
        (wiki.description ?? "").toLowerCase().includes(word),
    ),
  );
  const cursor = params.get("cursor");
  if (cursor !== null && !(/^\d+$/.test(cursor) && Number(cursor) < found.length)) return null;
  const from = Number(cursor ?? 0);
  return publicWikiList.parse({
    wikis: found.slice(from, from + limit),
    total: found.length,
    nextCursor: from + limit < found.length ? String(from + limit) : null,
  });
}

/** The Workspace: one wiki served, one Generation writing pages, one failed private add. */
export const WORKSPACE = workspaceRepoList.parse({
  repos: [
    {
      repoId: REPO_IDS.widgets,
      fullName: "acme/widgets",
      visibility: "public",
      defaultBranch: "main",
      status: "active",
      wiki: {
        revisionId: WIKI.revision.revisionId,
        commitSha: SHA,
        publishedAt: PUBLISHED_AT,
        scope: "public",
      },
      generation: {
        running: null,
        lastFinished: {
          runId: "run_widgets",
          trigger: "add",
          status: "succeeded",
          finishedAt: PUBLISHED_AT,
          failure: null,
        },
        lastNotice: null,
      },
      refreshSchedule: {
        kind: "public",
        nextDueAt: "2026-11-20T09:00:00.000Z",
        lastCheckedAt: "2026-11-13T09:00:00.000Z",
      },
    },
    {
      repoId: REPO_IDS.engine,
      fullName: "acme/engine",
      visibility: "public",
      defaultBranch: "main",
      status: "active",
      wiki: null,
      generation: {
        running: {
          runId: "run_engine",
          trigger: "add",
          startedAt: "2026-11-13T09:00:00.000Z",
          phase: "pages",
          pagesDone: 3,
          pagesTotal: 8,
        },
        lastFinished: null,
        lastNotice: null,
      },
      refreshSchedule: { kind: "public", nextDueAt: null, lastCheckedAt: null },
    },
    {
      repoId: REPO_IDS.ledger,
      fullName: "acme/ledger",
      visibility: "private",
      defaultBranch: "main",
      status: "active",
      wiki: null,
      generation: {
        running: null,
        lastFinished: {
          runId: "run_ledger",
          trigger: "add",
          status: "failed",
          finishedAt: "2026-11-12T16:40:00.000Z",
          failure: {
            kind: "user_fixable",
            reason: "private_wikis_budget_spent",
            message:
              "This organization has used today's budget for generating private wikis on Clavis's key. Try again tomorrow, or save your own OpenRouter key in Settings to generate on it.",
            step: "preflight",
          },
        },
        lastNotice: null,
      },
      refreshSchedule: {
        kind: "private",
        intervalHours: 24,
        nextDueAt: "2026-11-14T09:00:00.000Z",
        lastCheckedAt: "2026-11-13T09:00:00.000Z",
        pausedReason: null,
      },
    },
  ],
});

/**
 * acme/widgets as another Organization's Workspace holds it once added from its public wiki (an
 * add with `generate: false`): the public wiki it serves, and no Generation of its own, ever.
 */
export const ADDED_WIDGETS = workspaceRepo.parse({
  repoId: REPO_IDS.widgets,
  fullName: WIKI.repo.fullName,
  visibility: "public",
  defaultBranch: "main",
  status: "active",
  wiki: {
    revisionId: WIKI.revision.revisionId,
    commitSha: SHA,
    publishedAt: PUBLISHED_AT,
    scope: "public",
  },
  generation: { running: null, lastFinished: null, lastNotice: null },
  refreshSchedule: {
    kind: "public",
    nextDueAt: "2026-11-20T09:00:00.000Z",
    lastCheckedAt: "2026-11-13T09:00:00.000Z",
  },
});

/** What the add answers for acme/widgets: GitHub's metadata, its id, and no Generation started. */
export const WIDGETS_ADDED = repoAdded.parse({
  repoId: REPO_IDS.widgets,
  githubId: "730214551",
  fullName: WIKI.repo.fullName,
  visibility: "public",
  defaultBranch: "main",
  sizeKb: 1_240,
  cloneUrl: "https://github.com/acme/widgets.git",
  generation: null,
});

export const NOTIFICATIONS = notificationList.parse({
  notifications: [
    {
      id: "notification_1",
      type: "generation.succeeded",
      payload: {
        repoId: REPO_IDS.widgets,
        repoFullName: "acme/widgets",
        revisionId: WIKI.revision.revisionId,
        outcome: "published",
        failure: null,
      },
      readAt: null,
      createdAt: PUBLISHED_AT,
    },
  ],
  unreadCount: 1,
  nextCursor: null,
});

/** The new Organization's Workspace and inbox: nothing yet. */
export const EMPTY_WORKSPACE = workspaceRepoList.parse({ repos: [] });
export const NO_NOTIFICATIONS = notificationList.parse({
  notifications: [],
  unreadCount: 0,
  nextCursor: null,
});

export const LLM_CONFIG = llmConfigView.parse({ config: null, canManage: true });

/** What a member of the Organization reads: the same, which they may not change. */
export const LLM_CONFIG_MEMBER = llmConfigView.parse({ ...LLM_CONFIG, canManage: false });

export const INSTALL_URL = installUrl.parse({
  url: "https://github.com/apps/clavis-local/installations/new?state=browser-test",
});

/** The member's Chat Sessions on acme/widgets, all pinned to the wiki it serves now. */
export const CHAT_SESSION_IDS = {
  routing: "c4a1e2f3-6b7d-4e8f-9a0b-1c2d3e4f5a61",
  started: "c4a1e2f3-6b7d-4e8f-9a0b-1c2d3e4f5a62",
  long: "c4a1e2f3-6b7d-4e8f-9a0b-1c2d3e4f5a63",
  /** Charles's chat on acme/widgets, which he shared with the Organization. */
  shared: "c4a1e2f3-6b7d-4e8f-9a0b-1c2d3e4f5a64",
  /** A chat a former member shared, which stays readable. */
  former: "c4a1e2f3-6b7d-4e8f-9a0b-1c2d3e4f5a65",
  /** The chat Ask starts on the public wiki, once it added acme/widgets to another Workspace. */
  asked: "c4a1e2f3-6b7d-4e8f-9a0b-1c2d3e4f5a66",
} as const;

const PINNED = { revisionId: WIKI.revision.revisionId, commitSha: WIKI.revision.commitSha };

/** The first question of the session the member already has, and so its title. */
export const CHAT_QUESTION = "How does a request find its handler?";

/** The member's own chats: she is their author, and none is shared until she shares it. */
const ADA_AUTHOR = { name: "Ada Lovelace", you: true, former: false };

const ROUTING = chatSessionSummary.parse({
  sessionId: CHAT_SESSION_IDS.routing,
  ...PINNED,
  title: CHAT_QUESTION,
  createdAt: "2026-11-13T09:30:00.000Z",
  lastMessageAt: "2026-11-13T09:30:20.000Z",
  stale: false,
  closed: false,
  sharedAt: null,
  author: ADA_AUTHOR,
});

/**
 * The session a new chat starts (from the chat address, "New chat" or a wiki page's question
 * box): nothing asked yet.
 */
export const CHAT_STARTED = chatSessionSummary.parse({
  sessionId: CHAT_SESSION_IDS.started,
  ...PINNED,
  title: null,
  createdAt: "2026-11-14T08:00:00.000Z",
  lastMessageAt: "2026-11-14T08:00:00.000Z",
  stale: false,
  closed: false,
  sharedAt: null,
  author: ADA_AUTHOR,
});

/**
 * A longer conversation, more than a window holds, so its messages scroll inside the pane: each
 * question with its answer.
 */
export const LONG_EXCHANGES = [
  [
    "What does Widgets do?",
    "Widgets is a small HTTP service that stores widgets and serves them by id.\n\n" +
      "It runs on Node and keeps everything in memory.",
  ],
  [
    "How is the server started?",
    "`start(port)` creates an HTTP server around the router and listens on that port.\n\n" +
      "Nothing else runs before the first request.",
  ],
  ["Which port does it listen on?", "The one passed to `start`: no environment variable sets it."],
  [
    "How are routes declared?",
    "Each route is a pattern and a handler in one table, read top to bottom.\n\n" +
      "The first pattern that matches the path wins.",
  ],
  [
    "What happens when no route matches?",
    "`route` returns `null`, and the server answers 404 with an empty body.",
  ],
  [
    "How is a widget created?",
    "A POST to `/widgets` stores it under a new id and answers 201 with it.\n\n" +
      "The id is a counter that starts at one.",
  ],
  [
    "Can two widgets share an id?",
    "No. The counter only grows, so no two widgets get the same id.",
  ],
  [
    "What is lost on a restart?",
    "Everything: the store is a `Map` in memory, and the counter starts again at one.",
  ],
] as const;

const LONG = chatSessionSummary.parse({
  sessionId: CHAT_SESSION_IDS.long,
  ...PINNED,
  title: LONG_EXCHANGES[0][0],
  createdAt: "2026-11-12T14:00:00.000Z",
  lastMessageAt: "2026-11-12T14:14:20.000Z",
  stale: false,
  closed: false,
  sharedAt: "2026-11-12T15:00:00.000Z",
  author: ADA_AUTHOR,
});

/** acme/widgets' chats, newest activity first, and what a new one pins. */
export const CHAT_LIST = chatSessionList.parse({
  sessions: [ROUTING, LONG],
  current: PINNED,
  nextCursor: null,
});

/** The first question of the chat Charles shared, and so its title. */
export const SHARED_QUESTION = "Why is the store a Map?";

/** Charles's chat, shared with the Organization, as Ada reads it: his, not hers. */
const SHARED = chatSessionSummary.parse({
  sessionId: CHAT_SESSION_IDS.shared,
  ...PINNED,
  title: SHARED_QUESTION,
  createdAt: "2026-11-15T10:00:00.000Z",
  lastMessageAt: "2026-11-15T10:00:20.000Z",
  stale: false,
  closed: false,
  sharedAt: "2026-11-15T10:05:00.000Z",
  author: { name: "Charles Babbage", you: false, former: false },
});

/** The first question of the chat a former member shared, and so its title. */
export const FORMER_QUESTION = "What does the counter start at?";

/** A chat Grace Hopper shared before she left the Organization. */
const FORMER = chatSessionSummary.parse({
  sessionId: CHAT_SESSION_IDS.former,
  ...PINNED,
  title: FORMER_QUESTION,
  createdAt: "2026-11-10T10:00:00.000Z",
  lastMessageAt: "2026-11-10T10:00:20.000Z",
  stale: false,
  closed: false,
  sharedAt: "2026-11-10T10:05:00.000Z",
  author: { name: "Grace Hopper", you: false, former: true },
});

/** The chats others shared on acme/widgets, as Ada reads them. */
export const SHARED_LIST = chatSessionList.parse({
  sessions: [SHARED, FORMER],
  current: PINNED,
  nextCursor: null,
});

/**
 * The chats others shared on acme/widgets, as Charles reads them: Ada's long chat and the
 * former member's, newest activity first. His own chat is left out of his list.
 */
export const SHARED_LIST_CHARLES = chatSessionList.parse({
  sessions: [{ ...LONG, author: { ...ADA_AUTHOR, you: false } }, FORMER],
  current: PINNED,
  nextCursor: null,
});

/** Ada's routing chat after she shared it, as the chat service answers the share. */
export const ROUTING_SHARED = chatSessionSummary.parse({
  ...ROUTING,
  sharedAt: "2026-11-22T10:00:00.000Z",
});

/** A repository of the Workspace that serves no wiki: no chat, and none can start. */
export const NO_CHATS = chatSessionList.parse({ sessions: [], current: null, nextCursor: null });

/** The pinned revision's pages, which an answer's wiki links resolve against. */
const CHAT_PAGES = WIKI.pages.map(({ slug, title }) => ({ slug, title }));

const STORED_ANSWER = `A request is matched against the route table in order, and the first
route whose pattern matches wins ([Request routing](./request-routing)):

\`\`\`ts
export function route(path: string): Match | null {
  return table.find((entry) => entry.pattern.test(path)) ?? null;
}
\`\`\`
`;

const DETAILS = new Map<string, ChatSessionDetail>([
  [
    CHAT_SESSION_IDS.routing,
    chatSessionDetail.parse({
      repo: WIKI.repo,
      session: ROUTING,
      pages: CHAT_PAGES,
      messages: [
        {
          id: "d5b2f3a4-7c8e-4f90-8b1c-2d3e4f5a6b71",
          role: "user",
          text: CHAT_QUESTION,
          metadata: null,
          createdAt: "2026-11-13T09:30:05.000Z",
        },
        {
          id: "d5b2f3a4-7c8e-4f90-8b1c-2d3e4f5a6b72",
          role: "assistant",
          text: STORED_ANSWER,
          metadata: {
            outcome: "answered",
            mode: "source",
            citations: [{ path: "src/router.ts", startLine: 12, endLine: 40 }],
            wikiPages: [{ slug: "request-routing", title: "Request routing" }],
            notice: null,
            wikiOnly: null,
            reliedOn: {
              citations: [{ path: "src/router.ts", startLine: 20, endLine: 31 }],
              wikiPages: [{ slug: "request-routing", title: "Request routing" }],
            },
          },
          createdAt: "2026-11-13T09:30:20.000Z",
        },
      ],
    }),
  ],
  [
    CHAT_SESSION_IDS.shared,
    chatSessionDetail.parse({
      repo: WIKI.repo,
      session: SHARED,
      pages: CHAT_PAGES,
      messages: [
        {
          id: "d5b2f3a4-7c8e-4f90-8b1c-2d3e4f5a6b81",
          role: "user",
          text: SHARED_QUESTION,
          metadata: null,
          createdAt: "2026-11-15T10:00:05.000Z",
        },
        {
          id: "d5b2f3a4-7c8e-4f90-8b1c-2d3e4f5a6b82",
          role: "assistant",
          text: "Because widget ids are numbers, and a `Map` keeps them as numbers, in insertion order.",
          metadata: {
            outcome: "answered",
            mode: "source",
            citations: [{ path: "src/store.ts", startLine: 1, endLine: 28 }],
            wikiPages: [],
            notice: null,
            wikiOnly: null,
          },
          createdAt: "2026-11-15T10:00:20.000Z",
        },
      ],
    }),
  ],
  [
    CHAT_SESSION_IDS.former,
    chatSessionDetail.parse({
      repo: WIKI.repo,
      session: FORMER,
      pages: CHAT_PAGES,
      messages: [
        {
          id: "d5b2f3a4-7c8e-4f90-8b1c-2d3e4f5a6b91",
          role: "user",
          text: FORMER_QUESTION,
          metadata: null,
          createdAt: "2026-11-10T10:00:05.000Z",
        },
        {
          id: "d5b2f3a4-7c8e-4f90-8b1c-2d3e4f5a6b92",
          role: "assistant",
          text: "At one: the counter starts again at one on every restart.",
          metadata: {
            outcome: "answered",
            mode: "source",
            citations: [{ path: "src/store.ts", startLine: 1, endLine: 28 }],
            wikiPages: [],
            notice: null,
            wikiOnly: null,
          },
          createdAt: "2026-11-10T10:00:20.000Z",
        },
      ],
    }),
  ],
  [
    CHAT_SESSION_IDS.started,
    chatSessionDetail.parse({
      repo: WIKI.repo,
      session: CHAT_STARTED,
      pages: CHAT_PAGES,
      messages: [],
    }),
  ],
  [
    CHAT_SESSION_IDS.long,
    chatSessionDetail.parse({
      repo: WIKI.repo,
      session: LONG,
      pages: CHAT_PAGES,
      messages: LONG_EXCHANGES.flatMap(([question, answer], index) => {
        // Two minutes per question, each answer twenty seconds after it.
        const at = (seconds: number) =>
          new Date(Date.parse(LONG.createdAt) + index * 120_000 + seconds * 1_000).toISOString();
        const id = (n: number) => `d5b2f3a4-7c8e-4f90-8b1c-2d3e4f5a6c${String(n).padStart(2, "0")}`;
        return [
          { id: id(index * 2), role: "user", text: question, metadata: null, createdAt: at(0) },
          {
            id: id(index * 2 + 1),
            role: "assistant",
            text: answer,
            metadata: {
              outcome: "answered",
              mode: "source",
              citations: [{ path: "src/server.ts", startLine: 1, endLine: 24 }],
              wikiPages: [],
              notice: null,
              wikiOnly: null,
            },
            createdAt: at(20),
          },
        ];
      }),
    }),
  ],
]);

/** One of the member's sessions on acme/widgets, as its page reads it; null for another id. */
export function chatDetail(sessionId: string): ChatSessionDetail | null {
  return DETAILS.get(sessionId) ?? null;
}

/**
 * The chats on acme/widgets of an Organization that added it from its public wiki: none yet, and
 * what a new one pins, the public wiki served now.
 */
export const ASKED_LIST = chatSessionList.parse({
  sessions: [],
  current: PINNED,
  nextCursor: null,
});

/**
 * The chat Ask starts on acme/widgets' public wiki once it added the repository to the asker's
 * Workspace: `persona`'s own, pinned to the wiki served now, nothing asked yet.
 */
export function askedChat(persona: Persona): ChatSessionDetail {
  const session = chatSessionSummary.parse({
    ...CHAT_STARTED,
    sessionId: CHAT_SESSION_IDS.asked,
    author: { name: USERS[persona].name, you: true, former: false },
  });
  return chatSessionDetail.parse({ repo: WIKI.repo, session, pages: CHAT_PAGES, messages: [] });
}

/** The question the chat case asks, and the answer the stub streams for it, piece by piece. */
export const NEW_QUESTION = "Where are the widgets kept?";
export const ANSWER_DELTAS = [
  "Widgets keeps its widgets ",
  "in a `Map` keyed by id, ",
  "in memory: a restart empties it. ",
  "See [Storage](./storage).",
] as const;

/** That answer's metadata: what the agent read, and that it finished from the source. */
export const ANSWER_METADATA = chatAnswerMetadata.parse({
  outcome: "answered",
  mode: "source",
  citations: [{ path: "src/store.ts", startLine: 1, endLine: 28 }],
  wikiPages: [{ slug: "storage", title: "Storage" }],
  notice: null,
  wikiOnly: null,
});

/** A question the stub answers slowly, one sentence at a time, so it can be stopped. */
export const SLOW_QUESTION = "Take your time: how is a widget stored?";
export const SLOW_DELTA = "The store keeps every widget in memory. ";

/** The transient status parts an answer opens with: preparing the code, then answering. */
export const STATUS_PREPARING = chatStatusData.parse({ phase: "preparing_source", mode: null });
export const STATUS_ANSWERING = chatStatusData.parse({ phase: "answering", mode: "source" });

/** The steps of an answer that reads: a wiki page, a file, a search, then another file. */
export const READ_STEPS = [
  { phase: "reading", read: { kind: "wiki", slug: "request-routing", title: "Request routing" } },
  { phase: "reading", read: { kind: "file", path: "src/router.ts", startLine: 1, endLine: 80 } },
  { phase: "searching" },
  { phase: "reading", read: { kind: "file", path: "src/table.ts", startLine: 1, endLine: 40 } },
].map((step) => chatStatusData.parse(step));

/** A question the stub answers with its steps slow enough to watch, then a short answer. */
export const STEPS_QUESTION = "What does a request go through?";
