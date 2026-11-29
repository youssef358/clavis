ALTER TABLE "chat_messages" DROP CONSTRAINT "chat_messages_session_id_chat_sessions_id_fk";
--> statement-breakpoint
ALTER TABLE "chat_messages" ADD COLUMN "metadata" jsonb;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD COLUMN "token_usage" jsonb;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD COLUMN "model_used" text;--> statement-breakpoint
ALTER TABLE "chat_sessions" ADD COLUMN "title" text;--> statement-breakpoint
ALTER TABLE "chat_sessions" ADD COLUMN "last_message_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
-- The UNIQUE constraint on (id, org_id) must exist before the foreign key below can
-- reference it; drizzle-kit writes added unique constraints after added foreign keys.
ALTER TABLE "chat_sessions" ADD CONSTRAINT "chat_sessions_id_org_uq" UNIQUE("id","org_id");--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_session_org_fk" FOREIGN KEY ("session_id","org_id") REFERENCES "public"."chat_sessions"("id","org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chat_messages_org_questions_idx" ON "chat_messages" USING btree ("org_id","created_at") WHERE "chat_messages"."role" = 'user';--> statement-breakpoint
CREATE INDEX "chat_sessions_member_repo_idx" ON "chat_sessions" USING btree ("org_id","user_id","repo_id","last_message_at");
