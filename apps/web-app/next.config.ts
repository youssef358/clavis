import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";
import { parseApiInternalUrl, parseChatInternalUrl } from "./lib/api-url";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** The repository root: the standalone server's file tracing starts here (a pnpm monorepo). */
export const REPO_ROOT = resolve(here("../.."));

/** The files nodenext-specifiers-loader.cjs rewrites (either path separator). */
export const SHARED_SOURCE = /packages[\\/]shared[\\/]src[\\/]/;

/**
 * How long Next's rewrite proxy lets the upstream socket stay silent. Next hands it to its
 * http-proxy (httpxy) as `proxyTimeout`, which sets it as the proxied request's socket timeout:
 * an idle timeout, restarted by every byte, never a cap on the whole response. An upstream that
 * sends nothing for this long is cut: before its response starts, Next answers 500; after, the
 * response ends early. Next's default, 30 s, is shorter than api-service's slowest request:
 * saving an LLM Configuration pings the provider twice, up to 20 s each. A chat answer streams
 * for longer than this but keeps sending, so it is not cut (scripts/stream-proxy-check.mjs
 * proves it on a real `next start`).
 */
export const API_PROXY_TIMEOUT_MS = 60_000;

/**
 * The last segment of a wiki's raw files: llms.txt, llms-full.txt and <slug>.md. A page URL
 * never matches, because a slug holds no dot.
 */
export const WIKI_FILE = ":file(llms\\.txt|llms-full\\.txt|[^/]+\\.md)";

const nextConfig: NextConfig = {
  // @clavis/shared ships TypeScript source (its package.json points at src/index.ts).
  // Turbopack compiles it without this entry today, because pnpm links it to
  // packages/shared, outside node_modules; the entry keeps that from being luck.
  transpilePackages: ["@clavis/shared"],
  turbopack: {
    // Turbopack does not map NodeNext's "./wiki.js" to wiki.ts: see the loader.
    rules: {
      "*.ts": {
        condition: { path: SHARED_SOURCE },
        loaders: [here("./nodenext-specifiers-loader.cjs")],
      },
    },
  },
  experimental: { proxyTimeout: API_PROXY_TIMEOUT_MS },
  // The container runs `next build`'s standalone server (apps/web-app/Dockerfile):
  // server.js plus only the node_modules files it traced, not the whole install.
  // Tracing starts at the repository root, because @clavis/shared and pnpm's
  // hoisted store live above apps/web-app.
  output: "standalone",
  outputFileTracingRoot: REPO_ROOT,
  // `next dev` would otherwise write (and keep re-adding) a managed AGENTS.md in
  // apps/web-app: generated text that every worktree would show as a change.
  agentRules: false,
  // One origin: the browser sees only the web-app. A repository's chat routes go to the chat
  // service and every other /api/* request to api-service, unchanged, so Better Auth's
  // host-only cookie, its OAuth callback and the GitHub App's Setup URL keep working on :3000,
  // and both services read the same cookie. Next resolves rewrites at `next build`
  // (routes-manifest.json), so API_INTERNAL_URL and CHAT_INTERNAL_URL must be set when
  // building: setting them only for `next start` changes nothing.
  rewrites: () => {
    const api = parseApiInternalUrl(process.env.API_INTERNAL_URL);
    const chat = parseChatInternalUrl(process.env.CHAT_INTERNAL_URL);
    return Promise.resolve({
      // A wiki's raw files, which api-service serves: text, its Content-Type, nosniff and
      // Cache-Control pass through unchanged. A public wiki's sit beside its pages, checked
      // before the app's routes, so the [[...slug]] pages never see them. A member's sit at the
      // ids' address, "/orgs/<orgId>/repos/<repoId>/wiki/<file>", while their pages are named by
      // the repository's name: a rewrite is fixed at build time and cannot look a name up. It
      // forwards the reader's cookie like any request.
      beforeFiles: [
        {
          source: `/wiki/:owner/:repo/${WIKI_FILE}`,
          destination: `${api}/api/public/wiki/:owner/:repo/files/:file`,
        },
        {
          source: `/orgs/:orgId/repos/:repoId/wiki/${WIKI_FILE}`,
          destination: `${api}/api/orgs/:orgId/repos/:repoId/wiki/files/:file`,
        },
      ],
      afterFiles: [
        // First, because the first rule that matches wins and /api/:path* matches these too.
        // Answers stream through this proxy, which must not buffer them.
        {
          source: "/api/orgs/:orgId/repos/:repoId/chat/:path*",
          destination: `${chat}/api/orgs/:orgId/repos/:repoId/chat/:path*`,
        },
        { source: "/api/:path*", destination: `${api}/api/:path*` },
      ],
    });
  },
};

export default nextConfig;
