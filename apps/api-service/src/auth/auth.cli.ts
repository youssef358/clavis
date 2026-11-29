// CLI-only module: `better-auth generate` evaluates it and needs a concrete
// instance to derive the schema from. It lives in its own file so that
// importing auth.js (as the server does) never builds this throwaway instance
// — doing so logged a false "BETTER_AUTH_SECRET appears low-entropy" warning
// on every production boot. Keep this file: regenerating the schema needs it.
//
//   pnpm exec better-auth generate --config src/auth/auth.cli.ts \
//     --output src/db/auth-schema.ts -y
import { drizzle } from "drizzle-orm/postgres-js";
import { createAuth } from "./auth.js";
import * as schema from "../db/schema.js";

// drizzle.mock() rather than a real client: the Drizzle adapter reads db._
// eagerly, but no connection is ever opened.
export const auth = createAuth({
  db: drizzle.mock({ schema }),
  auth: {
    secret: "x".repeat(32),
    baseUrl: "http://localhost:3000",
    github: { clientId: "cli", clientSecret: "cli" },
  },
});
