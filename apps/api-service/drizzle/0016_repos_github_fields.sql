ALTER TABLE "repos" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "repos" ADD COLUMN "language" text;--> statement-breakpoint
ALTER TABLE "repos" ADD COLUMN "stars" integer;--> statement-breakpoint
ALTER TABLE "repos" ADD CONSTRAINT "repos_stars_ck" CHECK ("repos"."stars" >= 0);