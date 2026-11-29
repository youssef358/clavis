import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { API_ORIGIN, API_PORT, CHAT_ORIGIN, CHAT_PORT } from "./ports";
import { startStubApi } from "./stub-api";
import { startStubChat } from "./stub-chat";

const BUILD_HINT =
  "Build first: API_INTERNAL_URL=http://127.0.0.1:3901 CHAT_INTERNAL_URL=http://127.0.0.1:3902 " +
  "pnpm --filter @clavis/web-app build";

/** next.config.ts's chat rewrite: a repository's chat routes go to the chat service. */
const CHAT_REWRITE = "/api/orgs/:orgId/repos/:repoId/chat/:path*";

/** The last build's rewrites must reach the stubs: Next fixed them at `next build`. */
function checkBuild(): void {
  const manifest = fileURLToPath(new URL("../../.next/routes-manifest.json", import.meta.url));
  if (!existsSync(manifest)) throw new Error(`No build to test. ${BUILD_HINT}`);
  const { rewrites } = JSON.parse(readFileSync(manifest, "utf8")) as {
    rewrites?: { afterFiles?: { source: string; destination: string }[] };
  };
  const afterFiles = rewrites?.afterFiles ?? [];
  const apiAt = afterFiles.findIndex((rule) => rule.source === "/api/:path*");
  const api = afterFiles[apiAt];
  if (api?.destination !== `${API_ORIGIN}/api/:path*`) {
    throw new Error(`The build sends /api/* to ${api?.destination ?? "nowhere"}. ${BUILD_HINT}`);
  }
  const chatAt = afterFiles.findIndex((rule) => rule.source === CHAT_REWRITE);
  const chat = afterFiles[chatAt];
  if (chat?.destination !== `${CHAT_ORIGIN}${CHAT_REWRITE}`) {
    throw new Error(
      `The build sends the chat routes to ${chat?.destination ?? "nowhere"}. ${BUILD_HINT}`,
    );
  }
  // The first rule that matches wins, and /api/:path* matches the chat routes too.
  if (chatAt > apiAt) {
    throw new Error("The build sends the chat routes to api-service: its /api/* rule is first.");
  }
}

/** Starts both stubs for the whole run; Playwright stops them after the last test. */
export default async function globalSetup(): Promise<() => Promise<void>> {
  checkBuild();
  const api = await startStubApi(API_PORT);
  const chat = await startStubChat(CHAT_PORT).catch(async (error: unknown) => {
    await api.close();
    throw error;
  });
  return async () => {
    await Promise.all([api.close(), chat.close()]);
    const unexpected = [
      ...api.unexpected.map((line) => `api-service: ${line}`),
      ...chat.unexpected.map((line) => `chat service: ${line}`),
    ];
    if (unexpected.length > 0) {
      const asked = "The stub services were asked for routes they do not serve, or failed on them";
      throw new Error(`${asked}:\n${unexpected.join("\n")}`);
    }
  };
}
