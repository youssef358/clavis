import { serve } from "@hono/node-server";
import { loadEnv } from "../load-env.js";

loadEnv();

// Dynamic imports: loadEnv() must run before any module reads process.env
// at import time.
const { parseApiConfig } = await import("../config.js");
const { createDb } = await import("../db/client.js");
const { createAuth } = await import("../auth/auth.js");
const { getGithubAccessToken } = await import("../auth/github-token.js");
const { createGithubClient } = await import("../github/app.js");
const { Client, Connection } = await import("@temporalio/client");
const { createGenerationStarter, createGenerationStopper } = await import("../temporal/client.js");
const { createOpenRouterModelFactory } = await import("../llm/models.js");
const { redactForLog } = await import("../llm/redact.js");
const { createApp } = await import("./app.js");

const config = parseApiConfig(process.env);
const { db, close: closeDb } = createDb(config.databaseUrl);
const auth = createAuth({ db, auth: config.auth });
// Lazy: nothing connects until the first Generation starts, so the API boots
// and serves everything else while Temporal is down. A start that cannot reach
// Temporal fails after the starter's deadline and the route says so.
const connection = Connection.lazy({ address: config.temporalAddress });
const temporal = new Client({ connection });
const app = createApp({
  auth,
  db,
  github: {
    client: createGithubClient(config.githubApp),
    slug: config.githubInstall.slug,
    maxRepoSizeKb: config.guardrails.maxRepoSizeKb,
    platformInstallationId: config.githubPlatformInstallationId,
    // The login App's credentials refresh the user's token, never the GitHub
    // App's: the two are distinct credential sets.
    userToken: (userId, options) =>
      getGithubAccessToken({ db, oauthApp: config.auth.github }, userId, options),
  },
  generation: createGenerationStarter(temporal),
  generationStopper: createGenerationStopper(temporal),
  publicOrigin: config.publicOrigin,
  // Organizations' LLM Configurations are always OpenRouter (the Bedrock
  // factory is the worker's and the chat service's, for Clavis's key only).
  llm: { masterKey: config.masterKey, modelFactory: createOpenRouterModelFactory() },
});

const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  // Browsers use the public origin (the web-app, which rewrites /api/* here).
  console.log(
    `api-service listening on http://localhost:${info.port}; ` +
      `browsers reach it through ${config.publicOrigin}`,
  );
});

// SIGINT and SIGTERM (docker stop) stop the listener and let the requests in
// flight finish, then close the Temporal connection and the pool, so the
// process ends on its own with exit code 0. A second signal does not wait.
let stopping = false;
const stop = (signal: NodeJS.Signals) => {
  if (stopping) {
    console.log(`api: ${signal} received again, exiting now`);
    process.exit(1);
  }
  stopping = true;
  console.log(`api: ${signal} received, stopping`);
  server.close(() => {
    Promise.all([connection.close(), closeDb()]).then(
      () => console.log("api: stopped"),
      (error: unknown) =>
        console.error("api: could not close its connections", redactForLog(error)),
    );
  });
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
