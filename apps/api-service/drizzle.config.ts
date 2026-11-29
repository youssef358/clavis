import { defineConfig } from "drizzle-kit";

export default defineConfig({
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: {
    // migrations run as the table OWNER (postgres), never as app_user
    url:
      process.env.DATABASE_URL_MIGRATIONS ?? "postgres://postgres:postgres@localhost:5432/clavis",
  },
});
