import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { organization, user } from "./auth-schema.js";

// Sentinel used by RLS policies for the "no org" / platform context. An empty-string
// org_id would otherwise satisfy `current_setting('app.current_org_id', true) = org_id` when
// the platform context sets that GUC to ''. CHECK (org_id <> '') below closes that gap.

export const repos = pgTable(
  "repos",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    githubId: text("github_id").notNull().unique(),
    fullName: text("full_name").notNull(),
    visibility: text("visibility", { enum: ["public", "private"] }).notNull(),
    defaultBranch: text("default_branch").notNull(),
    // nullable, no FK: circular with wiki_revisions; enforced in app code
    publishedRevisionId: uuid("published_revision_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // What GitHub says of the repository as of the last add or Refresh (metadataColumns in
    // src/repos/add-repo.ts), for the public listing: null where GitHub gives no value, where
    // GitHub said the repository is not public, or where no add or Refresh has written them yet.
    description: text("description"),
    language: text("language"),
    stars: integer("stars"),
    // The public wiki's scheduled refresh, which the Platform runs (src/refresh): when the
    // repository is next checked for new commits (null until it first has a published public
    // wiki; kept through a quarantine, and only read while the repository is public),
    // when it was last checked and the head seen then, and the head whose scheduled Generation
    // failed, which is not tried again until the head moves or a member refreshes.
    refreshDueAt: timestamp("refresh_due_at", { withTimezone: true }),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    lastCheckedHead: text("last_checked_head"),
    lastFailedHead: text("last_failed_head"),
    // When the repository was last read anonymously to confirm its public wiki may be served.
    visibilityCheckedAt: timestamp("visibility_checked_at", { withTimezone: true }),
  },
  (t) => [
    check("repos_visibility_ck", sql`${t.visibility} IN ('public', 'private')`),
    check("repos_stars_ck", sql`${t.stars} >= 0`),
    // The public repositories due for a scheduled check, most overdue first.
    index("repos_refresh_due_idx")
      .on(t.refreshDueAt)
      .where(sql`${t.refreshDueAt} IS NOT NULL`),
    // The public wikis whose visibility is due to be checked, never-checked ones first.
    index("repos_visibility_checked_idx")
      .on(t.visibilityCheckedAt)
      .where(sql`${t.visibility} = 'public' AND ${t.publishedRevisionId} IS NOT NULL`),
    // A public wiki is looked up by name, case-insensitively as GitHub matches
    // names (src/wiki/serving.ts). full_name is not unique: a renamed
    // repository keeps its old name until a Refresh records the new one.
    index("repos_full_name_lower_idx").on(sql`lower(${t.fullName})`),
  ],
);

export const workspaceRepos = pgTable(
  "workspace_repos",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "restrict", onUpdate: "restrict" }),
    repoId: uuid("repo_id")
      .notNull()
      .references(() => repos.id),
    addedBy: text("added_by").notNull(),
    status: text("status", { enum: ["active", "broken"] })
      .notNull()
      .default("active"),
    // org-scoped published pointer for private repos; no FK (circular)
    publishedRevisionId: uuid("published_revision_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // A private repository's scheduled refresh, which only an admin sets: every this many hours
    // (null: off), when it is next due (null exactly when off), its last check and the head seen
    // then, the head whose scheduled Generation failed, and why the schedule stopped by itself
    // (null while it runs). src/refresh owns these columns.
    refreshIntervalHours: integer("refresh_interval_hours"),
    refreshDueAt: timestamp("refresh_due_at", { withTimezone: true }),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    lastCheckedHead: text("last_checked_head"),
    lastFailedHead: text("last_failed_head"),
    refreshPausedReason: text("refresh_paused_reason"),
    refreshSetBy: text("refresh_set_by"),
    refreshSetAt: timestamp("refresh_set_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("workspace_repos_org_repo_uq").on(t.orgId, t.repoId),
    check("workspace_repos_status_ck", sql`${t.status} IN ('active', 'broken')`),
    check("workspace_repos_org_id_ck", sql`${t.orgId} <> ''`),
    check("workspace_repos_refresh_interval_ck", sql`${t.refreshIntervalHours} BETWEEN 1 AND 2160`),
    check(
      "workspace_repos_refresh_due_ck",
      sql`(${t.refreshIntervalHours} IS NULL) = (${t.refreshDueAt} IS NULL)`,
    ),
    // The private schedules due to run, read across Organizations by due_private_refreshes.
    index("workspace_repos_refresh_due_idx")
      .on(t.refreshDueAt)
      .where(
        sql`${t.refreshIntervalHours} IS NOT NULL AND ${t.refreshPausedReason} IS NULL AND ${t.status} = 'active'`,
      ),
  ],
);

export const wikiRevisions = pgTable(
  "wiki_revisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    repoId: uuid("repo_id")
      .notNull()
      .references(() => repos.id),
    // NULL = public/shared revision; NULL rows are exempt from FK checking
    orgId: text("org_id").references(() => organization.id, {
      onDelete: "restrict",
      onUpdate: "restrict",
    }),
    // Non-null mirror of org_id, collapsing NULL to a sentinel so it can participate
    // in a composite FK/unique pair with child tables. Composite FKs use MATCH SIMPLE
    // by default, which skips validation entirely when a referencing column is NULL -
    // org_key exists so that "column is NULL" is never true and the FK always validates.
    orgKey: text("org_key")
      .notNull()
      .generatedAlwaysAs(sql`COALESCE(org_id, '~public')`),
    commitSha: text("commit_sha").notNull(),
    generatorVersion: text("generator_version").notNull(),
    // quarantined: a public revision hidden because its repository turned private
    // (the status changes; org_id never does).
    status: text("status", { enum: ["generating", "published", "failed", "quarantined"] })
      .notNull()
      .default("generating"),
    modelUsed: text("model_used"),
    tokenUsage: jsonb("token_usage"),
    // Whose key pays for the revision's model calls: Clavis's ("platform") or its Organization's
    // own ("org"), written each time it is claimed. What Clavis's key spent on wikis is summed
    // from the token_usage of the rows that say "platform", and of every public row.
    keySource: text("key_source", { enum: ["platform", "org"] }),
    // Whether the scheduled refresh's own daily cap pays for this public revision rather than the
    // cap that members' adds and Refreshes share. Set when the revision is first claimed; always
    // false for a private revision, which its Organization's budget pays for.
    scheduleBudget: boolean("schedule_budget").notNull().default(false),
    failureReason: text("failure_reason"),
    /** The pipeline step that failed; failure_reason holds what went wrong. */
    failedStep: text("failed_step"),
    // The claim lease: only the Temporal execution named in claimed_by ("<workflowId>/<runId>")
    // may write this revision's pages and publish it. A failed revision, or one whose lease
    // expired, is taken over by the next run instead of colliding with the identity's
    // unique index.
    claimedBy: text("claimed_by"),
    claimExpiresAt: timestamp("claim_expires_at", { withTimezone: true }),
    // The outline planned for this revision, stored here so every page activity reads it
    // from the database rather than through Temporal history. Untyped jsonb, like
    // token_usage: src/wiki/store.ts owns its shape.
    outline: jsonb("outline"),
    // The outline step's raw replies, one string per attempt, kept for diagnosis
    // (why an outline planned what it did); never served. src/wiki/store.ts
    // writes it under the claim.
    outlineReplies: jsonb("outline_replies"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("wiki_revisions_public_uq")
      .on(t.repoId, t.commitSha, t.generatorVersion)
      .where(sql`${t.orgId} IS NULL`),
    uniqueIndex("wiki_revisions_private_uq")
      .on(t.orgId, t.repoId, t.commitSha, t.generatorVersion)
      .where(sql`${t.orgId} IS NOT NULL`),
    // Real UNIQUE CONSTRAINT (not just an index): FKs can only reference a
    // unique constraint or primary key, never a plain unique index.
    unique("wiki_revisions_id_org_key_uq").on(t.id, t.orgKey),
    index("wiki_revisions_repo_created_idx").on(t.repoId, t.createdAt),
    // What the public wikis of the last 24 hours spent, for the whole Platform.
    index("wiki_revisions_public_created_idx")
      .on(t.createdAt)
      .where(sql`${t.orgId} IS NULL`),
    // What one Organization's private wikis of the last 24 hours spent on Clavis's key.
    index("wiki_revisions_org_platform_created_idx")
      .on(t.orgId, t.createdAt)
      .where(sql`${t.keySource} = 'platform' AND ${t.orgId} IS NOT NULL`),
    check(
      "wiki_revisions_status_ck",
      sql`${t.status} IN ('generating', 'published', 'failed', 'quarantined')`,
    ),
    check("wiki_revisions_org_id_ck", sql`${t.orgId} <> ''`),
    check("wiki_revisions_key_source_ck", sql`${t.keySource} IN ('platform', 'org')`),
    check("wiki_revisions_schedule_budget_ck", sql`NOT ${t.scheduleBudget} OR ${t.orgId} IS NULL`),
  ],
);

export const wikiPages = pgTable(
  "wiki_pages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // No plain FK here: the composite (revision_id, org_key) FK below is strictly
    // stronger (revision_id is unique on wiki_revisions.id, so it also pins revision
    // existence) and additionally enforces that org_id mirrors the parent revision.
    revisionId: uuid("revision_id").notNull(),
    // mirrors the revision's org_id so RLS needs no join
    orgId: text("org_id").references(() => organization.id, {
      onDelete: "restrict",
      onUpdate: "restrict",
    }),
    orgKey: text("org_key")
      .notNull()
      .generatedAlwaysAs(sql`COALESCE(org_id, '~public')`),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    markdown: text("markdown").notNull(),
    citations: jsonb("citations").notNull().default([]),
    /** The page's place in the outline: overview 0, architecture 1, then the topics. */
    position: integer("position").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("wiki_pages_revision_slug_uq").on(t.revisionId, t.slug),
    foreignKey({
      columns: [t.revisionId, t.orgKey],
      foreignColumns: [wikiRevisions.id, wikiRevisions.orgKey],
      name: "wiki_pages_revision_org_fk",
    }),
    check("wiki_pages_org_id_ck", sql`${t.orgId} <> ''`),
  ],
);

export const revisionArtifacts = pgTable(
  "revision_artifacts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // See wiki_pages.revisionId: the composite (revision_id, org_key) FK below
    // subsumes a plain FK on revision_id, so no separate simple FK is declared.
    revisionId: uuid("revision_id").notNull(),
    // mirrors the revision's org_id
    orgId: text("org_id").references(() => organization.id, {
      onDelete: "restrict",
      onUpdate: "restrict",
    }),
    orgKey: text("org_key")
      .notNull()
      .generatedAlwaysAs(sql`COALESCE(org_id, '~public')`),
    kind: text("kind", { enum: ["llms_txt", "llms_full_txt"] }).notNull(),
    content: text("content").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("revision_artifacts_revision_kind_uq").on(t.revisionId, t.kind),
    foreignKey({
      columns: [t.revisionId, t.orgKey],
      foreignColumns: [wikiRevisions.id, wikiRevisions.orgKey],
      name: "revision_artifacts_revision_org_fk",
    }),
    check("revision_artifacts_kind_ck", sql`${t.kind} IN ('llms_txt', 'llms_full_txt')`),
    check("revision_artifacts_org_id_ck", sql`${t.orgId} <> ''`),
  ],
);

export const chatSessions = pgTable(
  "chat_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "restrict", onUpdate: "restrict" }),
    repoId: uuid("repo_id")
      .notNull()
      .references(() => repos.id),
    // The Wiki Revision the session is pinned to when it starts: every answer reads this
    // revision's pages and the code at its commit, whatever the repository serves later.
    revisionId: uuid("revision_id")
      .notNull()
      .references(() => wikiRevisions.id),
    // The member who started the session; it is theirs alone until shared_at is set. RLS scopes
    // the row to the Organization; reads filter "user_id is the caller's or shared_at is set",
    // and asking and sharing filter user_id.
    userId: text("user_id").notNull(),
    // The session's first question, cut to 120 characters, as the sessions list names it.
    // Null until the first question is stored.
    title: text("title"),
    // When the session's newest question or answer was stored, so the list can show the most
    // recently active sessions first. A new session starts at its creation time.
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // When its author shared it with the Organization, whose members may then read it (never
    // ask in it); null while it is private to its author, as every chat starts.
    sharedAt: timestamp("shared_at", { withTimezone: true }),
  },
  (t) => [
    // Real UNIQUE CONSTRAINT (not just an index): the target of chat_messages' composite FK,
    // since FKs can only reference a unique constraint or primary key. id is unique on its
    // own; the pair exists so a message's org_id can be checked against its session's.
    unique("chat_sessions_id_org_uq").on(t.id, t.orgId),
    // A member's sessions on one repository, newest activity first.
    index("chat_sessions_member_repo_idx").on(t.orgId, t.userId, t.repoId, t.lastMessageAt),
    // The chats shared on one repository, newest activity first.
    index("chat_sessions_shared_repo_idx")
      .on(t.orgId, t.repoId, t.lastMessageAt, t.id)
      .where(sql`${t.sharedAt} IS NOT NULL`),
    check("chat_sessions_org_id_ck", sql`${t.orgId} <> ''`),
  ],
);

export const chatMessages = pgTable(
  "chat_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // No plain FK here: the composite (session_id, org_id) FK below is strictly stronger
    // (chat_sessions.id is a primary key, so it also pins the session's existence) and
    // additionally enforces that org_id mirrors the session's.
    sessionId: uuid("session_id").notNull(),
    // mirrors the session's org_id so RLS needs no join; chat_messages_session_org_fk enforces it
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "restrict", onUpdate: "restrict" }),
    role: text("role", { enum: ["user", "assistant"] }).notNull(),
    parts: jsonb("parts").notNull(),
    // An answer's ChatAnswerMetadata (@clavis/shared): how it ended, whether it could read the
    // code, the Citations and wiki pages it read, and what the member is told. Null on a
    // question. Untyped jsonb: src/qa/sessions.ts owns its shape and reads it back through
    // chatAnswerMetadata.
    metadata: jsonb("metadata"),
    // An answer's TokenUsage (src/llm/usage.ts), recorded so the cost of chat can be measured.
    // Never sent to the browser. Null on a question.
    tokenUsage: jsonb("token_usage"),
    /** The model that wrote an answer, "<provider>:<modelId>"; null on a question. */
    modelUsed: text("model_used"),
    // Whose key paid for an answer: Clavis's ("platform") or its Organization's own ("org"),
    // decided for each answer. Null on a question, which calls no model.
    keySource: text("key_source", { enum: ["platform", "org"] }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("chat_messages_session_created_idx").on(t.sessionId, t.createdAt),
    // The chat Guardrail counts an Organization's questions of the last 24 hours; answers
    // never count, so only questions are indexed.
    index("chat_messages_org_questions_idx")
      .on(t.orgId, t.createdAt)
      .where(sql`${t.role} = 'user'`),
    // What one Organization's answers of the last 24 hours spent on Clavis's key.
    index("chat_messages_org_platform_answers_idx")
      .on(t.orgId, t.createdAt)
      .where(sql`${t.role} = 'assistant' AND ${t.keySource} = 'platform'`),
    // Both columns are NOT NULL, so MATCH SIMPLE always checks this FK and no org_key mirror
    // is needed (unlike wiki_pages). A foreign key check reads chat_sessions past RLS, so a
    // message carrying one Organization's org_id can never join another's session.
    foreignKey({
      columns: [t.sessionId, t.orgId],
      foreignColumns: [chatSessions.id, chatSessions.orgId],
      name: "chat_messages_session_org_fk",
    }),
    check("chat_messages_role_ck", sql`${t.role} IN ('user', 'assistant')`),
    check("chat_messages_org_id_ck", sql`${t.orgId} <> ''`),
    check("chat_messages_key_source_ck", sql`${t.keySource} IN ('platform', 'org')`),
  ],
);

export const orgLlmConfigs = pgTable(
  "org_llm_configs",
  {
    orgId: text("org_id")
      .primaryKey()
      .references(() => organization.id, { onDelete: "restrict", onUpdate: "restrict" }),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    encryptedApiKey: text("encrypted_api_key").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("org_llm_configs_org_id_ck", sql`${t.orgId} <> ''`)],
);

export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "restrict", onUpdate: "restrict" }),
    userId: text("user_id").notNull(),
    type: text("type").notNull(),
    payload: jsonb("payload").notNull(),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // A member's inbox, newest first by (created_at, id), and their newest notice about each
    // repository (src/notifications/inbox.ts). RLS supplies org_id, the queries user_id.
    index("notifications_member_created_idx").on(t.orgId, t.userId, t.createdAt, t.id),
    // The member's unread notifications: the bell's count, the unread page and mark-all-read.
    index("notifications_member_unread_idx")
      .on(t.orgId, t.userId, t.createdAt, t.id)
      .where(sql`${t.readAt} IS NULL`),
    check("notifications_org_id_ck", sql`${t.orgId} <> ''`),
  ],
);

/**
 * Maps an Organization to a GitHub App installation. Org-scoped and strictly
 * isolated: an installation id is enough to mint a token for every repository
 * the App can see, so it must never leak across tenants.
 */
export const githubInstallations = pgTable(
  "github_installations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "restrict", onUpdate: "restrict" }),
    // GitHub installation ids exceed 2^31; keep them as text rather than integer.
    installationId: text("installation_id").notNull(),
    /** The GitHub account (org or user) the App is installed on. */
    accountLogin: text("account_login").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Unique on installation_id alone, not (org_id, installation_id): one GitHub
    // installation belongs to exactly one Organization, so a second org claiming
    // it must fail loudly rather than silently share repository access.
    uniqueIndex("github_installations_installation_uq").on(t.installationId),
    index("github_installations_org_idx").on(t.orgId),
    check("github_installations_org_id_ck", sql`${t.orgId} <> ''`),
  ],
);

/**
 * One row per Generation an Organization starts: what the per-Organization quota
 * Guardrail (GUARDRAIL_MAX_GENERATIONS_PER_ORG_PER_DAY) counts. Revisions cannot be
 * counted instead: a public revision has no org_id, and a retried Generation reuses
 * its revision row. Strictly org-scoped, even when the revision it produced is public.
 */
export const generationRuns = pgTable(
  "generation_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "restrict", onUpdate: "restrict" }),
    repoId: uuid("repo_id")
      .notNull()
      .references(() => repos.id),
    // A plain FK with no org_key mirror: a run belongs to its Organization even when
    // the revision it produced, or found already published, is a public one.
    revisionId: uuid("revision_id").references(() => wikiRevisions.id),
    trigger: text("trigger", { enum: ["add", "refresh", "scheduled"] }).notNull(),
    /** The user whose add or Refresh started the run; null for a scheduled run, which has none. */
    triggeredBy: text("triggered_by"),
    /** The Temporal execution, "<workflowId>/<runId>": the same string as the claimant. */
    workflowId: text("workflow_id").notNull(),
    status: text("status", { enum: ["running", "succeeded", "failed", "cache_hit"] }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    // Why a failed run failed, as every member reads it in the Generation status:
    // @clavis/shared's RunFailure (kind, reason, message, step), never the diagnostics,
    // which stay on the revision row. Null on every other run, and on runs that failed
    // before this column existed. Untyped jsonb: src/generation/runs.ts owns its shape.
    failure: jsonb("failure"),
  },
  (t) => [
    // The quota counts an Organization's runs of the last 24 hours.
    index("generation_runs_org_created_idx").on(t.orgId, t.createdAt),
    // At most one running row per execution, so a preflight that Temporal retries
    // after its insert committed finds that row (ON CONFLICT DO NOTHING against this
    // index) instead of counting the run twice.
    uniqueIndex("generation_runs_running_uq")
      .on(t.orgId, t.workflowId)
      .where(sql`${t.status} = 'running'`),
    // Each repository's last finished run for the Generation status (src/repos/status.ts), in
    // that read's own order: newest finish first, then id. Its running run is read through
    // generation_runs_running_uq, which holds only running runs.
    index("generation_runs_repo_finished_idx")
      .on(t.orgId, t.repoId, sql`coalesce(${t.finishedAt}, ${t.createdAt})`, t.id)
      .where(sql`${t.status} <> 'running'`),
    check("generation_runs_trigger_ck", sql`${t.trigger} IN ('add', 'refresh', 'scheduled')`),
    check(
      "generation_runs_triggered_by_ck",
      sql`(${t.triggeredBy} IS NULL) = (${t.trigger} = 'scheduled')`,
    ),
    check(
      "generation_runs_status_ck",
      sql`${t.status} IN ('running', 'succeeded', 'failed', 'cache_hit')`,
    ),
    check("generation_runs_org_id_ck", sql`${t.orgId} <> ''`),
  ],
);

/**
 * One attempt by the Platform to refresh a public wiki on its schedule: the run of a Generation
 * that belongs to no Organization, so no Organization's quota counts it, and its cost is held to
 * the scheduled refresh's own daily cap (wiki_revisions.schedule_budget). Not under RLS: it holds
 * no Organization's data, as `repos` does not.
 */
export const platformRefreshRuns = pgTable(
  "platform_refresh_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    repoId: uuid("repo_id")
      .notNull()
      .references(() => repos.id),
    revisionId: uuid("revision_id").references(() => wikiRevisions.id),
    commitSha: text("commit_sha").notNull(),
    /** The Temporal execution, "<workflowId>/<runId>": the same string as the claimant. */
    workflowId: text("workflow_id").notNull(),
    status: text("status", { enum: ["running", "succeeded", "failed", "cache_hit"] }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    // Why a failed run failed: @clavis/shared's RunFailure, as on generation_runs.
    failure: jsonb("failure"),
  },
  (t) => [
    // At most one running row per execution, as generation_runs_running_uq.
    uniqueIndex("platform_refresh_runs_running_uq")
      .on(t.workflowId)
      .where(sql`${t.status} = 'running'`),
    index("platform_refresh_runs_repo_created_idx").on(t.repoId, t.createdAt),
    check(
      "platform_refresh_runs_status_ck",
      sql`${t.status} IN ('running', 'succeeded', 'failed', 'cache_hit')`,
    ),
  ],
);

/**
 * An invitation to join an Organization, by GitHub account: matched to GitHub's
 * numeric id, so a renamed account still finds it. Not under RLS, like the auth tables it sits
 * with: the invited person reads it before belonging to the Organization, so only
 * src/auth reaches it (the lint's AUTH_TABLES). Hence `organization_id`, the auth tables' name
 * for the column, and the tenancy suite's list of the tables without RLS.
 */
export const orgInvitations = pgTable(
  "org_invitations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Deleting the Organization deletes its invitations, as Better Auth's member and invitation
    // rows go with it.
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** GitHub's numeric id of the invited account, as Better Auth's account.account_id holds it. */
    githubId: text("github_id").notNull(),
    /** The username the admin typed, as GitHub spelled it then: what the invitation shows. */
    githubLogin: text("github_login").notNull(),
    role: text("role", { enum: ["admin", "member"] }).notNull(),
    inviterId: text("inviter_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    // One pending invitation per GitHub account and Organization: inviting again replaces it.
    uniqueIndex("org_invitations_org_github_uq").on(t.organizationId, t.githubId),
    // The invitations open to one GitHub account, read at each of its sign-ins.
    index("org_invitations_github_idx").on(t.githubId),
    check("org_invitations_role_ck", sql`${t.role} IN ('admin', 'member')`),
    check("org_invitations_github_id_ck", sql`${t.githubId} ~ '^[0-9]+$'`),
  ],
);

// Better Auth's tables live in a generated file but are re-exported here so
// drizzle.config.ts (schema: ./src/db/schema.ts) picks them up and Drizzle owns
// every migration. This is exactly why tablesFilter is NOT needed.
export * from "./auth-schema.js";
