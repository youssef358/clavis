CREATE TABLE "generation_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" text NOT NULL,
	"repo_id" uuid NOT NULL,
	"revision_id" uuid,
	"trigger" text NOT NULL,
	"triggered_by" text NOT NULL,
	"workflow_id" text NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "generation_runs_trigger_ck" CHECK ("generation_runs"."trigger" IN ('add', 'refresh')),
	CONSTRAINT "generation_runs_status_ck" CHECK ("generation_runs"."status" IN ('running', 'succeeded', 'failed', 'cache_hit')),
	CONSTRAINT "generation_runs_org_id_ck" CHECK ("generation_runs"."org_id" <> '')
);
--> statement-breakpoint
ALTER TABLE "wiki_revisions" DROP CONSTRAINT "wiki_revisions_status_ck";--> statement-breakpoint
ALTER TABLE "wiki_pages" ADD COLUMN "position" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "wiki_revisions" ADD COLUMN "failed_step" text;--> statement-breakpoint
ALTER TABLE "wiki_revisions" ADD COLUMN "claimed_by" text;--> statement-breakpoint
ALTER TABLE "wiki_revisions" ADD COLUMN "claim_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "wiki_revisions" ADD COLUMN "outline" jsonb;--> statement-breakpoint
ALTER TABLE "wiki_revisions" ADD COLUMN "finished_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "generation_runs" ADD CONSTRAINT "generation_runs_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "generation_runs" ADD CONSTRAINT "generation_runs_repo_id_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."repos"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "generation_runs" ADD CONSTRAINT "generation_runs_revision_id_wiki_revisions_id_fk" FOREIGN KEY ("revision_id") REFERENCES "public"."wiki_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "generation_runs_org_created_idx" ON "generation_runs" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "generation_runs_running_uq" ON "generation_runs" USING btree ("org_id","workflow_id") WHERE "generation_runs"."status" = 'running';--> statement-breakpoint
ALTER TABLE "wiki_revisions" ADD CONSTRAINT "wiki_revisions_status_ck" CHECK ("wiki_revisions"."status" IN ('generating', 'published', 'failed', 'quarantined'));