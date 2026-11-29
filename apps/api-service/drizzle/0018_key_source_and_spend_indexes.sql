ALTER TABLE "chat_messages" ADD COLUMN "key_source" text;--> statement-breakpoint
ALTER TABLE "wiki_revisions" ADD COLUMN "key_source" text;--> statement-breakpoint
CREATE INDEX "chat_messages_org_platform_answers_idx" ON "chat_messages" USING btree ("org_id","created_at") WHERE "chat_messages"."role" = 'assistant' AND "chat_messages"."key_source" = 'platform';--> statement-breakpoint
CREATE INDEX "wiki_revisions_public_created_idx" ON "wiki_revisions" USING btree ("created_at") WHERE "wiki_revisions"."org_id" IS NULL;--> statement-breakpoint
CREATE INDEX "wiki_revisions_org_platform_created_idx" ON "wiki_revisions" USING btree ("org_id","created_at") WHERE "wiki_revisions"."key_source" = 'platform' AND "wiki_revisions"."org_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_key_source_ck" CHECK ("chat_messages"."key_source" IN ('platform', 'org'));--> statement-breakpoint
ALTER TABLE "wiki_revisions" ADD CONSTRAINT "wiki_revisions_key_source_ck" CHECK ("wiki_revisions"."key_source" IN ('platform', 'org'));--> statement-breakpoint
-- Every row written before key_source existed was paid for as follows: a public revision by
-- Clavis's key and a private one by its Organization's own key, and an answer by whoever paid
-- for the revision its session is pinned to. Questions call no model and keep NULL.
UPDATE "wiki_revisions" SET "key_source" = CASE WHEN "org_id" IS NULL THEN 'platform' ELSE 'org' END WHERE "key_source" IS NULL;--> statement-breakpoint
UPDATE "chat_messages" "m" SET "key_source" = CASE WHEN "r"."org_id" IS NULL THEN 'platform' ELSE 'org' END FROM "chat_sessions" "s" JOIN "wiki_revisions" "r" ON "r"."id" = "s"."revision_id" WHERE "m"."session_id" = "s"."id" AND "m"."role" = 'assistant' AND "m"."key_source" IS NULL;
