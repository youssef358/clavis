ALTER TABLE "revision_artifacts" DROP CONSTRAINT "revision_artifacts_revision_id_wiki_revisions_id_fk";
--> statement-breakpoint
ALTER TABLE "wiki_pages" DROP CONSTRAINT "wiki_pages_revision_id_wiki_revisions_id_fk";
--> statement-breakpoint
ALTER TABLE "revision_artifacts" ADD COLUMN "org_key" text GENERATED ALWAYS AS (COALESCE(org_id, '~public')) STORED NOT NULL;--> statement-breakpoint
ALTER TABLE "wiki_pages" ADD COLUMN "org_key" text GENERATED ALWAYS AS (COALESCE(org_id, '~public')) STORED NOT NULL;--> statement-breakpoint
ALTER TABLE "wiki_revisions" ADD COLUMN "org_key" text GENERATED ALWAYS AS (COALESCE(org_id, '~public')) STORED NOT NULL;--> statement-breakpoint
CREATE INDEX "chat_messages_session_created_idx" ON "chat_messages" USING btree ("session_id","created_at");--> statement-breakpoint
CREATE INDEX "wiki_revisions_repo_created_idx" ON "wiki_revisions" USING btree ("repo_id","created_at");--> statement-breakpoint
-- Reordered by hand: the UNIQUE constraint on (id, org_key) must exist before any FK
-- can reference it. drizzle-kit generated the two composite FKs (below) ahead of this
-- constraint; Postgres requires the referenced unique constraint to exist first, so
-- this statement was moved up from its originally generated position.
ALTER TABLE "wiki_revisions" ADD CONSTRAINT "wiki_revisions_id_org_key_uq" UNIQUE("id","org_key");--> statement-breakpoint
ALTER TABLE "revision_artifacts" ADD CONSTRAINT "revision_artifacts_revision_org_fk" FOREIGN KEY ("revision_id","org_key") REFERENCES "public"."wiki_revisions"("id","org_key") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wiki_pages" ADD CONSTRAINT "wiki_pages_revision_org_fk" FOREIGN KEY ("revision_id","org_key") REFERENCES "public"."wiki_revisions"("id","org_key") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_role_ck" CHECK ("chat_messages"."role" IN ('user', 'assistant'));--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_org_id_ck" CHECK ("chat_messages"."org_id" <> '');--> statement-breakpoint
ALTER TABLE "chat_sessions" ADD CONSTRAINT "chat_sessions_org_id_ck" CHECK ("chat_sessions"."org_id" <> '');--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_org_id_ck" CHECK ("notifications"."org_id" <> '');--> statement-breakpoint
ALTER TABLE "org_llm_configs" ADD CONSTRAINT "org_llm_configs_org_id_ck" CHECK ("org_llm_configs"."org_id" <> '');--> statement-breakpoint
ALTER TABLE "repos" ADD CONSTRAINT "repos_visibility_ck" CHECK ("repos"."visibility" IN ('public', 'private'));--> statement-breakpoint
ALTER TABLE "revision_artifacts" ADD CONSTRAINT "revision_artifacts_kind_ck" CHECK ("revision_artifacts"."kind" IN ('llms_txt', 'llms_full_txt'));--> statement-breakpoint
ALTER TABLE "revision_artifacts" ADD CONSTRAINT "revision_artifacts_org_id_ck" CHECK ("revision_artifacts"."org_id" <> '');--> statement-breakpoint
ALTER TABLE "wiki_pages" ADD CONSTRAINT "wiki_pages_org_id_ck" CHECK ("wiki_pages"."org_id" <> '');--> statement-breakpoint
ALTER TABLE "wiki_revisions" ADD CONSTRAINT "wiki_revisions_status_ck" CHECK ("wiki_revisions"."status" IN ('generating', 'published', 'failed'));--> statement-breakpoint
ALTER TABLE "wiki_revisions" ADD CONSTRAINT "wiki_revisions_org_id_ck" CHECK ("wiki_revisions"."org_id" <> '');--> statement-breakpoint
ALTER TABLE "workspace_repos" ADD CONSTRAINT "workspace_repos_status_ck" CHECK ("workspace_repos"."status" IN ('active', 'broken'));--> statement-breakpoint
ALTER TABLE "workspace_repos" ADD CONSTRAINT "workspace_repos_org_id_ck" CHECK ("workspace_repos"."org_id" <> '');