import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      // tsconfig.json's "@/*" path.
      { find: /^@\//, replacement: here("./") },
      // "server-only" throws on import unless the bundler resolves React's
      // "react-server" condition, which Next does for Server Components and Vitest
      // never does. Tests import server modules (lib/env.ts) directly, so the
      // marker resolves to an empty module here; `next build` still enforces it.
      { find: /^server-only$/, replacement: here("./test/empty-module.ts") },
    ],
  },
  test: {
    environment: "jsdom",
    include: ["test/**/*.test.{ts,tsx}"],
    setupFiles: ["./test/setup.ts"],
  },
});
