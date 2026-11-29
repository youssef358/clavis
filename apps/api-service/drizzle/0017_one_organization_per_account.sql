DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "member" GROUP BY "user_id" HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'An account belongs to several Organizations. Run the one-off script first (pnpm --filter @clavis/api-service org:keep-one, scripts/keep-one-organization.ts): it keeps the Organization you name for each such account.';
  END IF;
END $$;--> statement-breakpoint
UPDATE "member" SET "role" = CASE
  WHEN EXISTS (
    SELECT 1 FROM unnest(string_to_array("member"."role", ',')) AS "stored"("role")
    WHERE trim("stored"."role") IN ('owner', 'admin')
  ) THEN 'admin'
  ELSE 'member'
END;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "member" GROUP BY "organization_id" HAVING NOT bool_or("role" = 'admin')) THEN
    RAISE EXCEPTION 'An Organization has members but no admin. Make one of its members an owner or admin, then migrate again.';
  END IF;
END $$;--> statement-breakpoint
CREATE TABLE "org_invitations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"github_id" text NOT NULL,
	"github_login" text NOT NULL,
	"role" text NOT NULL,
	"inviter_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "org_invitations_role_ck" CHECK ("org_invitations"."role" IN ('admin', 'member')),
	CONSTRAINT "org_invitations_github_id_ck" CHECK ("org_invitations"."github_id" ~ '^[0-9]+$')
);
--> statement-breakpoint
DROP INDEX "member_userId_idx";--> statement-breakpoint
ALTER TABLE "chat_sessions" ADD COLUMN "shared_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "github_login" text;--> statement-breakpoint
ALTER TABLE "org_invitations" ADD CONSTRAINT "org_invitations_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_invitations" ADD CONSTRAINT "org_invitations_inviter_id_user_id_fk" FOREIGN KEY ("inviter_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "org_invitations_org_github_uq" ON "org_invitations" USING btree ("organization_id","github_id");--> statement-breakpoint
CREATE INDEX "org_invitations_github_idx" ON "org_invitations" USING btree ("github_id");--> statement-breakpoint
CREATE INDEX "chat_sessions_shared_repo_idx" ON "chat_sessions" USING btree ("org_id","repo_id","last_message_at","id") WHERE "chat_sessions"."shared_at" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "member_user_uq" ON "member" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "member" ADD CONSTRAINT "member_role_ck" CHECK ("member"."role" IN ('admin', 'member'));