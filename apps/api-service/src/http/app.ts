import {
  LLM_API_KEY_MAX_LENGTH,
  LLM_MODEL_MAX_LENGTH,
  llmConfigInput,
  type LlmConfigView,
  PUBLIC_WIKI_PAGE_MAX,
  PUBLIC_WIKI_QUERY_MAX_LENGTH,
  parseWikiFileName,
  REFRESH_INTERVAL_HOURS_MAX,
  refreshScheduleInput,
  type RepoAdded,
  type WikiFile,
} from "@clavis/shared";
import { Hono, type Context } from "hono";
import { csrf } from "hono/csrf";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import type { Auth } from "../auth/auth.js";
import { GithubSignInExpiredError } from "../auth/github-token.js";
import { canManageOrg, getMemberRole, isMember } from "../auth/membership.js";
import { orgContext, type OrgEnv, type SessionUser } from "../auth/org-context.js";
import type { Db } from "../db/client.js";
import { InvalidCursorError } from "../db/cursor.js";
import { failedQueryReason } from "../db/query-error.js";
import { buildInstallUrl } from "../github/app.js";
import {
  GithubUserTokenRejectedError,
  type GithubClient,
  type GithubRepoMetadata,
} from "../github/client.js";
import { recordInstallation } from "../github/installations.js";
import type { PublicReadAccess } from "../github/public-reads.js";
import { checkLlmConfig } from "../llm/check-config.js";
import type { ModelFactory } from "../llm/models.js";
import { deleteOrgLlmConfig, getOrgLlmConfigSummary, saveOrgLlmConfig } from "../llm/org-config.js";
import { redactForLog } from "../llm/redact.js";
import {
  NOTIFICATION_PAGE_MAX,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from "../notifications/inbox.js";
import { addRepoToWorkspace } from "../repos/add-repo.js";
import { findWorkspaceRepo, isInWorkspace } from "../repos/list.js";
import { getGenerationStatus, listWorkspace } from "../repos/status.js";
import { refreshRepo } from "../repos/refresh.js";
import { setRefreshSchedule } from "../repos/schedule.js";
import type { GenerationStarter, GenerationStopper } from "../temporal/client.js";
import { listPublicWikis } from "../wiki/public-listing.js";
import {
  findPublicRepo,
  loadWikiFile,
  loadWikiPage,
  loadWikiView,
  type ServingTarget,
} from "../wiki/serving.js";
import { getServingRevision } from "../wiki/store.js";
import { accountRoutes } from "./account.js";
import { mountOrganizationRoutes, refuse } from "./organizations.js";

/**
 * The three values the GitHub routes need. They travel as one object so a
 * caller cannot supply the client without the size Guardrail: a limit is
 * configuration, but its check always exists, so a missing limit must be
 * impossible rather than silently infinite.
 */
export interface GithubDeps {
  client: GithubClient;
  /** The App's URL slug, for the installation link. */
  slug: string;
  maxRepoSizeKb: number;
  /**
   * The installation of the GitHub App on Clavis's own GitHub account that reads
   * public GitHub data for every Organization (GITHUB_APP_PLATFORM_INSTALLATION_ID),
   * or null when none is configured (readPublicly).
   */
  platformInstallationId: string | null;
  /**
   * The signed-in user's GitHub OAuth token, refreshed first when it has expired
   * or when `rejected` names it (getGithubAccessToken, with the login App's
   * credentials), or null when the user has none. Throws GithubSignInExpiredError
   * when GitHub will not refresh it.
   */
  userToken: (userId: string, options?: { rejected?: string }) => Promise<string | null>;
}

/** What a member's reads of public GitHub data may use (readPublicly). */
export function publicReadAccess(github: GithubDeps, userId: string): PublicReadAccess {
  return {
    platformInstallationId: github.platformInstallationId,
    userToken: (options) => github.userToken(userId, options),
  };
}

export interface AppDeps {
  auth: Auth | null;
  db: Db | null;
  /** Omitted in tests that exercise routes needing no GitHub access. */
  github?: GithubDeps | null;
  /**
   * Starts Generations. Without it an add still succeeds but starts nothing,
   * and Refresh answers 503. Optional so tests that never generate omit it.
   */
  generation?: GenerationStarter | null;
  /**
   * Stops the Generations of an Organization's repositories before it is deleted. Without it,
   * deleting an Organization with any repository in its Workspace answers 503, and deletes
   * nothing.
   */
  generationStopper?: GenerationStopper | null;
  /** Defaults to the Better Auth session resolver; injectable for tests. */
  getSession?: (headers: Headers) => Promise<SessionUser | null>;
  /**
   * The origin browsers use (ApiConfig.publicOrigin); CSRF compares Origin with
   * it. Default "http://localhost:3000", the web-app's origin in development.
   */
  publicOrigin?: string;
  /**
   * What the LLM Configuration routes need: MASTER_KEY, to seal the keys saved
   * through them, and the factory the validation ping builds its model with.
   * Without it those routes answer 503 llm_config_unavailable.
   */
  llm?: { masterKey: Buffer; modelFactory: ModelFactory } | null;
}

const DEFAULT_PUBLIC_ORIGIN = "http://localhost:3000";

/**
 * One HTTP status and message per AddRepoResult failure reason. `as const`
 * keeps the statuses literal so Hono accepts them as status codes rather than
 * a widened `number`.
 */
const ADD_REPO_FAILURE = {
  invalid_ref: {
    status: 400,
    message: "Not a GitHub repository: use a github.com URL, an SSH remote, or owner/name.",
  },
  not_found: {
    status: 404,
    message:
      "Neither you nor this organization's GitHub App installation can see a repository by " +
      "that name. If it is private, grant the installation access to it on GitHub; " +
      "otherwise check the name.",
  },
  installation_required: {
    status: 409,
    message:
      "This repository is not visible publicly. If it is private, install the GitHub App " +
      "for this organization; otherwise check the name.",
  },
  too_large: {
    status: 413,
    message: "This repository is above the size limit.",
  },
  no_public_wiki: {
    status: 409,
    message:
      "Clavis serves no public wiki of this repository now. Add it from your Workspace to " +
      "generate its wiki.",
  },
} as const;

/** The same, for RefreshRepoResult. */
const REFRESH_FAILURE = {
  not_in_workspace: {
    status: 404,
    message: "This repository is not in this organization's workspace. Add it first.",
  },
  replaced: {
    status: 409,
    message:
      "The repository at this name is no longer the one in your workspace. If it was " +
      "renamed, add it again under its new name.",
  },
  too_large: {
    status: 413,
    message: "This repository is above the size limit.",
  },
} as const;

/**
 * A read needed the user's GitHub sign-in, and GitHub no longer accepts it: it
 * would not renew the token, or it refused the renewed one. The web-app answers
 * this code by signing the user in with GitHub again, back to the same page; the
 * message is shown only when that cannot start.
 */
const GITHUB_REAUTH = {
  error: "github_reauth",
  message: "Your GitHub sign-in has expired. Sign in with GitHub again.",
} as const;

const GENERATION_UNAVAILABLE = {
  error: "generation_unavailable",
  message: "Wiki generation is unavailable right now. Try again in a few minutes.",
} as const;

const LLM_CONFIG_UNAVAILABLE = {
  error: "llm_config_unavailable",
  message: "LLM Configurations cannot be read or changed on this server.",
} as const;

/** Why a change to a refresh schedule was refused, by error code. */
const SCHEDULE_REFUSAL = {
  forbidden_role: {
    error: "forbidden_role",
    message: "Only an admin of this Organization can change a repository's automatic refresh.",
  },
  invalid_refresh_schedule: {
    error: "invalid_refresh_schedule",
    message: `intervalHours is a whole number of hours from 1 to ${REFRESH_INTERVAL_HOURS_MAX}, or null to turn automatic refresh off.`,
  },
  public_repository: {
    error: "public_repository",
    message: "Clavis checks a public repository for new commits itself, every 7 days.",
  },
} as const;

const FORBIDDEN_ROLE = {
  error: "forbidden_role",
  message: "Only an admin of this Organization can change its LLM Configuration.",
} as const;

const INVALID_LLM_CONFIG = {
  error: "invalid_body",
  message:
    "Send a JSON object with exactly two fields: model (an OpenRouter model id, up to " +
    `${LLM_MODEL_MAX_LENGTH} characters) and apiKey (an OpenRouter API key, up to ` +
    `${LLM_API_KEY_MAX_LENGTH} characters).`,
} as const;

/** The wiki routes' 404s, most general first: each route answers the first that applies. */
const WIKI_MISSING = {
  not_in_workspace: REFRESH_FAILURE.not_in_workspace.message,
  no_wiki: "This repository has no published wiki yet.",
  no_page: "This wiki has no page by that name.",
  no_file: "This wiki has no file by that name.",
} as const;

function wikiMissing(reason: keyof typeof WIKI_MISSING) {
  return { error: reason, message: WIKI_MISSING[reason] };
}

/**
 * What a cache may keep of a wiki response. An org wiki is read through a
 * membership, so nothing stores it, its JSON included. A public wiki is
 * anyone's: shared caches may keep it five minutes, but not its 404s, so a
 * wiki published a moment later is not hidden behind one.
 */
const ORG_WIKI_CACHE = { found: "private, no-store", missing: "private, no-store" };
const PUBLIC_WIKI_CACHE = { found: "public, max-age=300", missing: "no-store" };

/** Sets the headers of every response under a wiki route, its 404s included. */
function wikiHeaders(cache: { found: string; missing: string }) {
  return createMiddleware(async (c, next) => {
    await next();
    // The raw files are text a repository's code shaped: no browser may sniff
    // one into HTML. Harmless on the JSON, so every wiki response says it.
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Cache-Control", c.res.ok ? cache.found : cache.missing);
  });
}

/**
 * A parameter of the route's path. Hono sets every parameter the path
 * declares, but cannot type one from a path built at run time (serveWiki's).
 */
function pathParam(c: Context, name: string): string {
  const value = c.req.param(name);
  if (value === undefined) throw new Error(`The route has no :${name} parameter.`);
  return value;
}

/** llms.txt and llms-full.txt are plain text; a page's file is its markdown. */
function wikiFileType(file: WikiFile): string {
  return file.kind === "page" ? "text/markdown; charset=utf-8" : "text/plain; charset=utf-8";
}

/**
 * The inbox's query string: `unread=1` lists unread notifications only,
 * `limit` is 1 to 50, and `before` is the previous page's `nextCursor`. Other
 * parameters are ignored (a cache-buster, say); a bad value is a 400.
 */
const notificationQuery = z.object({
  unread: z.enum(["1", "0"]).optional(),
  limit: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.int().min(1).max(NOTIFICATION_PAGE_MAX))
    .optional(),
  before: z.string().min(1).optional(),
});

/**
 * The public listing's query string: `q` the search, at most 100 characters, with no NUL;
 * `cursor` the previous page's `nextCursor`; `limit` 1 to 30. Other parameters
 * are ignored; a bad value is a 400.
 */
const publicWikiQuery = z.object({
  q: z
    .string()
    .max(PUBLIC_WIKI_QUERY_MAX_LENGTH)
    .refine((q) => !q.includes("\u0000"))
    .optional(),
  cursor: z.string().min(1).optional(),
  limit: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.int().min(1).max(PUBLIC_WIKI_PAGE_MAX))
    .optional(),
});

const INVALID_LISTING_QUERY = {
  error: "invalid_query",
  message: `q must be at most ${PUBLIC_WIKI_QUERY_MAX_LENGTH} characters with no NUL, limit a number from 1 to ${PUBLIC_WIKI_PAGE_MAX}, and cursor the nextCursor of a previous page.`,
} as const;

/**
 * What a cache may keep of the public listing: anyone's, for a minute, so a
 * wiki published or quarantined a moment ago shows soon. Its 400s are sent no-store.
 */
const PUBLIC_LISTING_CACHE = "public, max-age=60";

const INVALID_NOTIFICATION_QUERY = {
  error: "invalid_query",
  message: `unread must be 1 or 0, limit a number from 1 to ${NOTIFICATION_PAGE_MAX}, and before the nextCursor of a previous page.`,
} as const;

/**
 * The add's body: GitHub's answer as `repoAdded` lists it, the entry and its
 * Generation. The description, language and stars are left out: only the
 * public listing reads them, and the web-app parses this body strictly.
 */
function addedBody(
  repoId: string,
  meta: GithubRepoMetadata,
  generation: RepoAdded["generation"],
): RepoAdded {
  return {
    repoId,
    githubId: meta.githubId,
    fullName: meta.fullName,
    visibility: meta.visibility,
    defaultBranch: meta.defaultBranch,
    sizeKb: meta.sizeKb,
    cloneUrl: meta.cloneUrl,
    generation,
  };
}

type GenerationInput = Parameters<GenerationStarter["start"]>[0];
type GenerationStart = Awaited<ReturnType<GenerationStarter["start"]>>;

/**
 * Starts a Generation, or logs why it could not (Temporal unreachable) and
 * returns null. The caller decides what null means: an add has already
 * happened and still answers with its own outcome, while a Refresh has nothing
 * else to report.
 */
async function startGeneration(
  generation: GenerationStarter,
  input: GenerationInput,
): Promise<GenerationStart | null> {
  try {
    return await generation.start(input);
  } catch (error) {
    console.error(`Could not start a generation of ${input.repoId} for ${input.orgId}`, error);
    return null;
  }
}

/** The API's Hono variables: exactly what orgContext attaches (src/auth/org-context.ts). */
export type AppEnv = OrgEnv;

export function createApp(deps: AppDeps) {
  const app = new Hono<AppEnv>();

  // Hono's default handler logs a thrown error whole. A failed query's message
  // and stack quote its parameters, the sealed key of an LLM Configuration
  // being saved among them: of those, only the database's reason is logged,
  // and no response echoes anything.
  app.onError((error, c) => {
    // An HTTPException (the CSRF refusal, for one) carries its own response.
    if ("getResponse" in error) {
      const res = error.getResponse();
      return c.newResponse(res.body, res);
    }
    // Wherever the user's GitHub token is used (an add, a Refresh, an
    // invitation) and was renewed in vain: only a new sign-in helps, so it is
    // said, not logged. Neither error names a token.
    if (
      error instanceof GithubSignInExpiredError ||
      error instanceof GithubUserTokenRejectedError
    ) {
      return c.json(GITHUB_REAUTH, 401);
    }
    const reason = failedQueryReason(error);
    if (reason !== null) {
      console.error(`${c.req.method} ${c.req.path}: a database query failed: ${reason}`);
      return c.json({ error: "internal_error" }, 500);
    }
    console.error(`${c.req.method} ${c.req.path} failed:`, redactForLog(error));
    return c.text("Internal Server Error", 500);
  });

  app.get("/health", (c) => c.json({ status: "ok" }));

  const auth = deps.auth;
  if (auth) {
    app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw));
  }

  const getSession: (headers: Headers) => Promise<SessionUser | null> =
    deps.getSession ??
    (async (headers) => {
      if (!auth) return null;
      return await auth.api.getSession({ headers });
    });

  const generation = deps.generation ?? null;

  // The session cookie is SameSite=Lax: browsers keep it off cross-site POSTs,
  // but not off same-site ones from another origin (another port on localhost,
  // a sibling subdomain), and such a page's form can send a JSON-looking
  // text/plain body (the handlers parse bodies whatever their content-type).
  // So every unsafe request whose content-type a form can produce (or that has
  // none) must come from the public origin: its Origin header, or
  // Sec-Fetch-Site same-origin. Requests arrive through the web-app's rewrite,
  // so the request URL's own origin (hono/csrf's default) is never the
  // browser's. JSON needs no check: a cross-origin JSON request needs a CORS
  // preflight, which nothing grants. Registered before orgContext, so a forged
  // request is refused before any session or membership lookup. /api/auth/* is
  // Better Auth's: it checks origins itself, against trustedOrigins
  // (src/auth/auth.ts).
  app.use("/api/orgs/*", csrf({ origin: deps.publicOrigin ?? DEFAULT_PUBLIC_ORIGIN }));
  // The account's own routes (its Organization, its invitations) write too: the same check.
  app.use("/api/account/*", csrf({ origin: deps.publicOrigin ?? DEFAULT_PUBLIC_ORIGIN }));

  const db = deps.db;
  if (db) {
    // Above orgContext, so its 401 and 403 on a wiki path carry the wiki's
    // headers too: no refusal of a raw file is sniffed or stored. Hono's
    // /wiki/* also matches /wiki itself.
    app.use("/api/orgs/:orgId/repos/:repoId/wiki/*", wikiHeaders(ORG_WIKI_CACHE));
    app.use("/api/orgs/:orgId/*", orgContext({ db, getSession }));

    // The signed-in account, outside any Organization: no orgContext (it may have none yet).
    app.route(
      "/api/account",
      accountRoutes({ db, getSession, stopper: deps.generationStopper ?? null }),
    );

    // The Workspace as the dashboard shows it: what each repository serves and
    // how its Generation is going, for this member.
    app.get("/api/orgs/:orgId/repos", async (c) =>
      c.json({ repos: await listWorkspace(db, c.get("orgId"), c.get("userId")) }),
    );

    // The Workspace entry a page address names (the web-app's /repos/<owner>/<repo> pages), by
    // name. Under /workspace, not /repos, so no name can be read as a repository's id.
    app.get("/api/orgs/:orgId/workspace/:owner/:repo", async (c) => {
      const found = await findWorkspaceRepo(
        db,
        c.get("orgId"),
        pathParam(c, "owner"),
        pathParam(c, "repo"),
      );
      if (!found) {
        const { message } = REFRESH_FAILURE.not_in_workspace;
        return c.json({ error: "not_in_workspace", message }, 404);
      }
      return c.json(found);
    });

    // One repository's Generation status, which the dashboard polls while a
    // run is going. A repository outside the Workspace, a malformed id
    // included, is the same 404 as a Refresh of it.
    app.get("/api/orgs/:orgId/repos/:repoId/generation", async (c) => {
      const target = {
        orgId: c.get("orgId"),
        repoId: c.req.param("repoId"),
        userId: c.get("userId"),
      };
      if (!(await isInWorkspace(db, target.orgId, target.repoId))) {
        const { message } = REFRESH_FAILURE.not_in_workspace;
        return c.json({ error: "not_in_workspace", message }, 404);
      }
      return c.json(await getGenerationStatus(db, target));
    });

    // A private repository's refresh schedule, an admin's to set, change, turn
    // off (null) or resume. A public repository's is Clavis's own.
    app.put("/api/orgs/:orgId/repos/:repoId/refresh-schedule", async (c) => {
      const orgId = c.get("orgId");
      const userId = c.get("userId");
      if (!canManageOrg(await getMemberRole(db, userId, orgId))) {
        return c.json(SCHEDULE_REFUSAL.forbidden_role, 403);
      }
      const input = refreshScheduleInput.safeParse(await c.req.json().catch(() => null));
      if (!input.success) return c.json(SCHEDULE_REFUSAL.invalid_refresh_schedule, 400);

      const result = await setRefreshSchedule(
        db,
        { orgId, repoId: c.req.param("repoId"), userId },
        input.data.intervalHours,
      );
      if (!result.ok) {
        if (result.reason === "public_repository") {
          return c.json(SCHEDULE_REFUSAL.public_repository, 409);
        }
        const { message } = REFRESH_FAILURE.not_in_workspace;
        return c.json({ error: "not_in_workspace", message }, 404);
      }
      return c.json(result.schedule);
    });

    // Wiki reads. getServingRevision alone decides what is served; these
    // handlers only map "nothing" to its 404.

    /** Why a page or file read found nothing: no wiki is served at all, or not that one. */
    const whyMissing = async (target: ServingTarget, reason: "no_page" | "no_file") =>
      (await getServingRevision(db, target)) ? reason : "no_wiki";

    const sendView = async (c: Context, target: ServingTarget) => {
      const view = await loadWikiView(db, target);
      return view ? c.json(view) : c.json(wikiMissing("no_wiki"), 404);
    };

    const sendPage = async (c: Context, target: ServingTarget, slug: string) => {
      const found = await loadWikiPage(db, target, slug);
      if (found) return c.json(found);
      return c.json(wikiMissing(await whyMissing(target, "no_page")), 404);
    };

    // The stored text byte for byte, never rendered here.
    const sendFile = async (c: Context, target: ServingTarget, name: string) => {
      const file = parseWikiFileName(name);
      const text = file ? await loadWikiFile(db, target, file) : null;
      if (file === null || text === null) {
        return c.json(wikiMissing(await whyMissing(target, "no_file")), 404);
      }
      return c.body(text, 200, { "Content-Type": wikiFileType(file) });
    };

    /**
     * A wiki's three routes under `base`: its view, a page and a raw file.
     * `find` names the repository the URL reads, or null for the 404 `missing`.
     */
    const serveWiki = (
      base: string,
      find: (c: Context<AppEnv>) => Promise<ServingTarget | null>,
      missing: "not_in_workspace" | "no_wiki",
    ) => {
      const withTarget =
        (send: (c: Context<AppEnv>, target: ServingTarget) => Promise<Response>) =>
        async (c: Context<AppEnv>) => {
          const target = await find(c);
          return target ? send(c, target) : c.json(wikiMissing(missing), 404);
        };
      app.get(base, withTarget(sendView));
      app.get(
        `${base}/pages/:slug`,
        withTarget((c, target) => sendPage(c, target, pathParam(c, "slug"))),
      );
      app.get(
        `${base}/files/:file`,
        withTarget((c, target) => sendFile(c, target, pathParam(c, "file"))),
      );
    };

    // The org routes answer for a repository in the Workspace only, broken
    // entries included, even a public one whose wiki anyone may read at its
    // public route: the org URL is the Workspace's view of the repository.
    // Their headers come from the middleware registered above orgContext.
    serveWiki(
      "/api/orgs/:orgId/repos/:repoId/wiki",
      async (c) => {
        const target = { orgId: c.get("orgId"), repoId: pathParam(c, "repoId") };
        return (await isInWorkspace(db, target.orgId, target.repoId)) ? target : null;
      },
      "not_in_workspace",
    );

    // Public wikis: no session is read and orgContext never runs (they sit
    // outside /api/orgs/*). The reader is anonymous, so only a public
    // repository's public revision is ever served (getServingRevision with
    // orgId null).
    app.use("/api/public/wiki/*", wikiHeaders(PUBLIC_WIKI_CACHE));
    serveWiki(
      "/api/public/wiki/:owner/:repo",
      async (c) => {
        const repo = await findPublicRepo(db, pathParam(c, "owner"), pathParam(c, "repo"));
        return repo && { orgId: null, repoId: repo.repoId };
      },
      "no_wiki",
    );

    // The public listing: no session is read and orgContext never runs, as for
    // the public wikis. It names no Organization (src/wiki/public-listing.ts).
    app.get("/api/public/wikis", async (c) => {
      const query = publicWikiQuery.safeParse(c.req.query());
      if (!query.success)
        return c.json(INVALID_LISTING_QUERY, 400, { "Cache-Control": "no-store" });
      try {
        const list = await listPublicWikis(db, {
          query: query.data.q,
          cursor: query.data.cursor ?? null,
          limit: query.data.limit,
        });
        return c.json(list, 200, { "Cache-Control": PUBLIC_LISTING_CACHE });
      } catch (error) {
        if (error instanceof InvalidCursorError)
          return c.json(INVALID_LISTING_QUERY, 400, { "Cache-Control": "no-store" });
        throw error;
      }
    });

    // The member's own notifications in this Organization: the dashboard's
    // bell polls the list. Each write is typed JSON by the web-app's client,
    // which the CSRF check above lets through.
    app.get("/api/orgs/:orgId/notifications", async (c) => {
      const query = notificationQuery.safeParse(c.req.query());
      if (!query.success) return c.json(INVALID_NOTIFICATION_QUERY, 400);
      try {
        const list = await listNotifications(
          db,
          { orgId: c.get("orgId"), userId: c.get("userId") },
          {
            unreadOnly: query.data.unread === "1",
            limit: query.data.limit,
            before: query.data.before ?? null,
          },
        );
        return c.json(list);
      } catch (error) {
        if (error instanceof InvalidCursorError) return c.json(INVALID_NOTIFICATION_QUERY, 400);
        throw error;
      }
    });

    app.post("/api/orgs/:orgId/notifications/read-all", async (c) => {
      const updated = await markAllNotificationsRead(db, {
        orgId: c.get("orgId"),
        userId: c.get("userId"),
      });
      return c.json({ updated });
    });

    app.post("/api/orgs/:orgId/notifications/:id/read", async (c) => {
      // Another member's notification, another Organization's, an unknown id
      // and a malformed one all answer the same 404.
      const found = await markNotificationRead(
        db,
        { orgId: c.get("orgId"), userId: c.get("userId") },
        c.req.param("id"),
      );
      if (!found) return c.json({ error: "no_notification" }, 404);
      return c.body(null, 204);
    });

    const github = deps.github ?? null;

    mountOrganizationRoutes(app, {
      db,
      github: github && {
        client: github.client,
        publicReads: (userId) => publicReadAccess(github, userId),
      },
      stopper: deps.generationStopper ?? null,
    });

    if (github) {
      // Installing the GitHub App for the Organization is an admin's.
      app.get("/api/orgs/:orgId/github/install-url", async (c) => {
        if (!canManageOrg(await getMemberRole(db, c.get("userId"), c.get("orgId")))) {
          return refuse(c, "forbidden_role");
        }
        return c.json({ url: buildInstallUrl(github.slug, c.get("orgId")) });
      });

      app.post("/api/orgs/:orgId/repos", async (c) => {
        const body = (await c.req.json().catch(() => null)) as {
          ref?: string;
          generate?: unknown;
        } | null;
        if (!body?.ref) return c.json({ error: "missing ref" }, 400);
        if (body.generate !== undefined && typeof body.generate !== "boolean") {
          return c.json({ error: "invalid_generate", message: "generate is true or false." }, 400);
        }
        // generate: false asks for the repository's served public wiki alone, with no Generation:
        // a member asking about a public wiki their Workspace lacks.
        const generate = body.generate !== false;

        const orgId = c.get("orgId");
        const userId = c.get("userId");
        const result = await addRepoToWorkspace(
          {
            db,
            github: github.client,
            maxRepoSizeKb: github.maxRepoSizeKb,
            publicReads: publicReadAccess(github, userId),
          },
          orgId,
          userId,
          body.ref,
          { servedPublicWikiOnly: !generate },
        );

        if (!result.ok) {
          const failure = ADD_REPO_FAILURE[result.reason];
          return c.json({ error: result.reason, message: failure.message }, failure.status);
        }

        // Every add starts a Generation unless it asked for generate: false, a re-add (200)
        // included. That makes re-adding a cheap way to bring a wiki up to date: a
        // published revision for the current commit is a cache hit, and a
        // request that finds a Generation running is queued for a fresh run
        // once that one ends, not started beside it.
        const started =
          generate && generation
            ? await startGeneration(generation, {
                orgId,
                repoId: result.repoId,
                trigger: "add",
                userId,
              })
            : null;
        return c.json(addedBody(result.repoId, result.repo, started), result.created ? 201 : 200);
      });

      app.post("/api/orgs/:orgId/repos/:repoId/refresh", async (c) => {
        if (!generation) return c.json(GENERATION_UNAVAILABLE, 503);

        const orgId = c.get("orgId");
        const userId = c.get("userId");
        const result = await refreshRepo(
          {
            db,
            github: github.client,
            maxRepoSizeKb: github.maxRepoSizeKb,
            publicReads: publicReadAccess(github, userId),
          },
          orgId,
          c.req.param("repoId"),
        );

        if (!result.ok) {
          const failure = REFRESH_FAILURE[result.reason];
          return c.json({ error: result.reason, message: failure.message }, failure.status);
        }

        const started = await startGeneration(generation, {
          orgId,
          repoId: result.repoId,
          trigger: "refresh",
          userId,
        });
        if (!started) return c.json(GENERATION_UNAVAILABLE, 503);
        // 202: the Generation runs in the background; its outcome arrives as a
        // notification.
        return c.json(started, 202);
      });

      // GitHub controls this URL, so it sits outside /api/orgs/:orgId/* and
      // repeats the session + membership check itself. `state` is attacker-
      // influenceable, so membership is verified against it before any write.
      // Do not "tidy" this route under the org prefix, or GitHub's redirect
      // would 401 before the handler ever sees `state`.
      //
      // A browser lands here, so the outcomes it can act on are redirects to
      // the Workspace page (`/workspace`, or `/` for an update), relative because
      // the browser came through the web-app's origin. Malformed requests keep their JSON errors.
      app.get("/api/github/setup", async (c) => {
        const orgId = c.req.query("state");
        // "Redirect on update": after a change to an installation's
        // repositories GitHub sends the browser here with no `state`, signed
        // in or not. Nothing needs recording (the installation is already
        // linked, and grants are re-read on every use), so no session either.
        if (!orgId && c.req.query("setup_action") === "update") {
          return c.redirect("/?github=updated", 302);
        }

        const session = await getSession(c.req.raw.headers);
        if (!session) return c.json({ error: "unauthenticated" }, 401);

        const installationId = c.req.query("installation_id");
        if (!orgId) return c.json({ error: "missing state" }, 400);
        if (!installationId) return c.json({ error: "missing installation_id" }, 400);
        // GitHub installation ids are positive integers. Anything else would
        // reach GitHub as Number("abc") = NaN, so reject it here.
        if (!/^\d+$/.test(installationId)) {
          return c.json({ error: "invalid installation_id" }, 400);
        }
        if (!(await isMember(db, session.user.id, orgId))) {
          return c.json({ error: "forbidden" }, 403);
        }
        // Only an admin links an installation to the Organization.
        if (!canManageOrg(await getMemberRole(db, session.user.id, orgId))) {
          return refuse(c, "forbidden_role");
        }

        const account = await github.client.getInstallationAccount(installationId);
        if (!account) return c.json({ error: "unknown installation" }, 404);

        const result = await recordInstallation(db, {
          orgId,
          installationId,
          accountLogin: account.login,
        });
        // An installation another Organization owns was not recorded (nothing
        // was written); the Workspace page says so from `github=claimed`.
        const outcome = result.ok ? "installed" : "claimed";
        // The address carries no Organization: the Workspace page reads it from the
        // session and an account belongs to one Organization, so `state` never goes
        // into the Location.
        return c.redirect(`/workspace?github=${outcome}`, 302);
      });
    }

    // The Organization's LLM Configuration: every member reads the provider,
    // model and last update, never the key; admins save or remove it. The role
    // is read through src/auth, the only code that reads Better Auth's tables.
    const llm = deps.llm ?? null;
    if (llm) {
      const readLlmConfig = async (orgId: string, userId: string): Promise<LlmConfigView> => {
        const [summary, role] = await Promise.all([
          getOrgLlmConfigSummary(db, orgId),
          getMemberRole(db, userId, orgId),
        ]);
        // Field by field: nothing but these three ever leaves, whatever the
        // summary grows.
        const config = summary && {
          provider: summary.provider,
          model: summary.model,
          updatedAt: summary.updatedAt.toISOString(),
        };
        return { config, canManage: canManageOrg(role) };
      };
      const mayManage = async (orgId: string, userId: string) =>
        canManageOrg(await getMemberRole(db, userId, orgId));

      app.get("/api/orgs/:orgId/llm-config", async (c) =>
        c.json(await readLlmConfig(c.get("orgId"), c.get("userId"))),
      );

      // A save pings the provider with the key first (checkLlmConfig: four
      // small calls, a few dozen tokens each, on the Organization's own key), so a
      // key or model that cannot generate is refused now, with the provider's
      // reason, instead of failing a Generation later. Nothing is stored
      // unless the ping passes.
      app.put("/api/orgs/:orgId/llm-config", async (c) => {
        const orgId = c.get("orgId");
        const userId = c.get("userId");
        if (!(await mayManage(orgId, userId))) return c.json(FORBIDDEN_ROLE, 403);

        const input = llmConfigInput.safeParse(await c.req.json().catch(() => null));
        if (!input.success) return c.json(INVALID_LLM_CONFIG, 400);

        // The request's signal: a browser that leaves stops the ping.
        const check = await checkLlmConfig(llm.modelFactory, input.data, {
          signal: c.req.raw.signal,
        });
        if (!check.ok) {
          if (check.kind === "unavailable") {
            return c.json({ error: "llm_unreachable", message: check.message }, 503);
          }
          const error = check.kind === "user_fixable" ? check.code : "llm_rejected";
          return c.json({ error, message: check.message }, 422);
        }

        await saveOrgLlmConfig(db, llm.masterKey, { orgId, ...input.data });
        return c.json(await readLlmConfig(orgId, userId));
      });

      // Idempotent: removing a configuration that is not there is a success.
      app.delete("/api/orgs/:orgId/llm-config", async (c) => {
        const orgId = c.get("orgId");
        if (!(await mayManage(orgId, c.get("userId")))) return c.json(FORBIDDEN_ROLE, 403);
        await deleteOrgLlmConfig(db, orgId);
        return c.body(null, 204);
      });
    } else {
      app.on(["GET", "PUT", "DELETE"], "/api/orgs/:orgId/llm-config", (c) =>
        c.json(LLM_CONFIG_UNAVAILABLE, 503),
      );
    }
  }

  return app;
}
