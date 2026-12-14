CREATE TABLE "platform_refresh_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repo_id" uuid NOT NULL,
	"revision_id" uuid,
	"commit_sha" text NOT NULL,
	"workflow_id" text NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"failure" jsonb,
	CONSTRAINT "platform_refresh_runs_status_ck" CHECK ("platform_refresh_runs"."status" IN ('running', 'succeeded', 'failed', 'cache_hit'))
);
--> statement-breakpoint
ALTER TABLE "generation_runs" DROP CONSTRAINT "generation_runs_trigger_ck";--> statement-breakpoint
ALTER TABLE "generation_runs" ALTER COLUMN "triggered_by" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "repos" ADD COLUMN "refresh_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "repos" ADD COLUMN "last_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "repos" ADD COLUMN "last_checked_head" text;--> statement-breakpoint
ALTER TABLE "repos" ADD COLUMN "last_failed_head" text;--> statement-breakpoint
ALTER TABLE "repos" ADD COLUMN "visibility_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "wiki_revisions" ADD COLUMN "schedule_budget" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_repos" ADD COLUMN "refresh_interval_hours" integer;--> statement-breakpoint
ALTER TABLE "workspace_repos" ADD COLUMN "refresh_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspace_repos" ADD COLUMN "last_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspace_repos" ADD COLUMN "last_checked_head" text;--> statement-breakpoint
ALTER TABLE "workspace_repos" ADD COLUMN "last_failed_head" text;--> statement-breakpoint
ALTER TABLE "workspace_repos" ADD COLUMN "refresh_paused_reason" text;--> statement-breakpoint
ALTER TABLE "workspace_repos" ADD COLUMN "refresh_set_by" text;--> statement-breakpoint
ALTER TABLE "workspace_repos" ADD COLUMN "refresh_set_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "platform_refresh_runs" ADD CONSTRAINT "platform_refresh_runs_repo_id_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."repos"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_refresh_runs" ADD CONSTRAINT "platform_refresh_runs_revision_id_wiki_revisions_id_fk" FOREIGN KEY ("revision_id") REFERENCES "public"."wiki_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "platform_refresh_runs_running_uq" ON "platform_refresh_runs" USING btree ("workflow_id") WHERE "platform_refresh_runs"."status" = 'running';--> statement-breakpoint
CREATE INDEX "platform_refresh_runs_repo_created_idx" ON "platform_refresh_runs" USING btree ("repo_id","created_at");--> statement-breakpoint
CREATE INDEX "repos_refresh_due_idx" ON "repos" USING btree ("refresh_due_at") WHERE "repos"."refresh_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "repos_visibility_checked_idx" ON "repos" USING btree ("visibility_checked_at") WHERE "repos"."visibility" = 'public' AND "repos"."published_revision_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "workspace_repos_refresh_due_idx" ON "workspace_repos" USING btree ("refresh_due_at") WHERE "workspace_repos"."refresh_interval_hours" IS NOT NULL AND "workspace_repos"."refresh_paused_reason" IS NULL AND "workspace_repos"."status" = 'active';--> statement-breakpoint
ALTER TABLE "generation_runs" ADD CONSTRAINT "generation_runs_triggered_by_ck" CHECK (("generation_runs"."triggered_by" IS NULL) = ("generation_runs"."trigger" = 'scheduled'));--> statement-breakpoint
ALTER TABLE "generation_runs" ADD CONSTRAINT "generation_runs_trigger_ck" CHECK ("generation_runs"."trigger" IN ('add', 'refresh', 'scheduled'));--> statement-breakpoint
ALTER TABLE "wiki_revisions" ADD CONSTRAINT "wiki_revisions_schedule_budget_ck" CHECK (NOT "wiki_revisions"."schedule_budget" OR "wiki_revisions"."org_id" IS NULL);--> statement-breakpoint
ALTER TABLE "workspace_repos" ADD CONSTRAINT "workspace_repos_refresh_interval_ck" CHECK ("workspace_repos"."refresh_interval_hours" BETWEEN 1 AND 2160);--> statement-breakpoint
ALTER TABLE "workspace_repos" ADD CONSTRAINT "workspace_repos_refresh_due_ck" CHECK (("workspace_repos"."refresh_interval_hours" IS NULL) = ("workspace_repos"."refresh_due_at" IS NULL));--> statement-breakpoint
-- The private schedules that are due, across every Organization: only their ids and times, for
-- the scheduled refresh to read in the platform context, where RLS hides every workspace entry.
-- Everything else about a private repository is read in its own Organization's context. Owned by
-- the migrations' role; row_security off makes a non-bypassing owner fail loudly, not return none.
-- Most overdue relative to its interval first, so a short schedule is not starved by long ones.
-- Only while the repository is private: once it is public, Clavis refreshes its wiki itself.
CREATE FUNCTION "due_private_refreshes"("p_now" timestamp with time zone, "p_limit" integer)
RETURNS TABLE ("org_id" text, "repo_id" uuid, "refresh_due_at" timestamp with time zone, "refresh_interval_hours" integer)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
SET row_security = off
AS $$
  SELECT "w"."org_id", "w"."repo_id", "w"."refresh_due_at", "w"."refresh_interval_hours"
  FROM "workspace_repos" "w"
  JOIN "repos" "r" ON "r"."id" = "w"."repo_id"
  WHERE "r"."visibility" = 'private'
    AND "w"."refresh_interval_hours" IS NOT NULL
    AND "w"."refresh_paused_reason" IS NULL
    AND "w"."status" = 'active'
    AND "w"."refresh_due_at" <= "p_now"
  ORDER BY extract(epoch FROM "p_now" - "w"."refresh_due_at") / ("w"."refresh_interval_hours" * 3600.0) DESC,
    "w"."refresh_due_at", "w"."id"
  LIMIT "p_limit"
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "due_private_refreshes"(timestamp with time zone, integer) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "due_private_refreshes"(timestamp with time zone, integer) TO app_user;--> statement-breakpoint
-- Every public wiki already published is due at once: the first pass after this migration checks
-- them all for new commits, and its caps decide how many regenerate. A quarantined one is due too,
-- so it is checked again from the day a member's Refresh restores it.
UPDATE "repos" SET "refresh_due_at" = now() WHERE "published_revision_id" IS NOT NULL;
