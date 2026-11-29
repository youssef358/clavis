import { serve } from "@hono/node-server";
import { loadEnv } from "../load-env.js";

loadEnv();

// Dynamic imports: loadEnv() must run before any module reads process.env at
// import time, as in src/http/server.ts and src/temporal/main.ts.
const { parseChatConfig, platformKeyLine } = await import("../config.js");
const { createDb } = await import("../db/client.js");
const { createSessionReader } = await import("../auth/session-reader.js");
const { createGithubClient } = await import("../github/app.js");
const { createRepoCache } = await import("../clone/repo-cache.js");
const { createOpenRouterModelFactory } = await import("../llm/models.js");
const { createBedrockModelFactory } = await import("../llm/bedrock.js");
const { githubGitUrl } = await import("../source/resolve.js");
const { startChatSession } = await import("../qa/start.js");
const { createAnswerer } = await import("../qa/answer.js");
const { createChatApp } = await import("./app.js");

const config = parseChatConfig(process.env);
const { db, close: closeDb } = createDb(config.databaseUrl);
const github = createGithubClient(config.githubApp);
// The worker's cache root, so the two share checkouts; idle expiry runs in
// every process that holds checkouts.
const repoCache = createRepoCache(config.repoCache);
const stopSweeper = repoCache.startIdleSweeper();

const platform = config.llm.platform;
console.log(`chat: ${platformKeyLine(platform)}`);

const answer = createAnswerer({
  db,
  masterKey: config.llm.masterKey,
  platform,
  // Organizations' LLM Configurations are always OpenRouter; the Bedrock
  // factory exists only for Clavis's key on Bedrock.
  openRouterModelFactory: createOpenRouterModelFactory(),
  bedrockModelFactory:
    platform.provider === "bedrock" ? createBedrockModelFactory({ region: platform.region }) : null,
  repoCache,
  github,
  gitUrlFor: githubGitUrl,
  limits: config.chat,
  questionLimit: config.guardrails.maxChatQuestionsPerOrgPerDay,
  platformSpend: config.llm.platformSpend,
});

const startDeps = { db, github, gitUrlFor: githubGitUrl, repoCache };
const app = createChatApp({
  db,
  // Sessions the API's sign-in created, read without the login App's secret.
  getSession: createSessionReader({ db, ...config.session }),
  publicOrigin: config.publicOrigin,
  start: (target) => startChatSession(startDeps, target),
  answer,
});

const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  // Browsers use the public origin (the web-app, which rewrites the chat routes here).
  console.log(
    `chat service listening on http://localhost:${info.port}; ` +
      `browsers reach it through ${config.publicOrigin}`,
  );
});

// SIGINT and SIGTERM stop the sweeper and the listener; the pool closes once
// the answers still streaming have finished, since each stores its answer as it
// ends. A second signal does not wait.
let stopping = false;
const stop = (signal: NodeJS.Signals) => {
  if (stopping) {
    console.log(`chat: ${signal} received again, exiting now`);
    process.exit(1);
  }
  stopping = true;
  console.log(`chat: ${signal} received, stopping`);
  stopSweeper();
  server.close(() => {
    closeDb().then(
      () => console.log("chat: stopped"),
      (error: unknown) => console.error("chat: could not close the database pool", error),
    );
  });
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
