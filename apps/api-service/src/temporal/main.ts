import { loadEnv } from "../load-env.js";

loadEnv();

// Dynamic imports: loadEnv() must run before any module reads process.env
// at import time — the same shape as src/http/server.ts.
const { parseWorkerConfig, platformKeyLine } = await import("../config.js");
const { createDb } = await import("../db/client.js");
const { createGithubClient } = await import("../github/app.js");
const { createRepoCache } = await import("../clone/repo-cache.js");
const { githubGitUrl } = await import("../source/resolve.js");
const { createMermaidValidator } = await import("../generation/mermaid/validator.js");
const { createOpenRouterModelFactory } = await import("../llm/models.js");
const { createBedrockModelFactory } = await import("../llm/bedrock.js");
const { createActivities } = await import("./activities.js");
const { createDispatchActivities } = await import("./dispatch-activities.js");
const { ensureRefreshSchedule } = await import("./schedule.js");
const { TASK_QUEUE } = await import("./ids.js");
const { createRedactingLogger } = await import("./logger.js");
const { drainOnSignals, runWorker } = await import("./worker.js");
const { Runtime } = await import("@temporalio/worker");
const { Client, Connection } = await import("@temporalio/client");

const config = parseWorkerConfig(process.env);

// Temporal logs every failed activity with its error, and its default logger prints
// an AI SDK error with the provider's response body and headers, the prompt hidden
// only by inspect's depth; the redacting logger keeps all of that out of the logs.
// install() throws once anything has created the Runtime (a connection or a Worker
// does), so it comes before both.
Runtime.install({ logger: createRedactingLogger() });

const { db, close: closeDb } = createDb(config.databaseUrl);
const repoCache = createRepoCache(config.repoCache);
// Idle expiry runs in every process that holds checkouts, so each keeps the disk it
// writes to in check.
const stopSweeper = repoCache.startIdleSweeper();
// Started once and shared by every page: a validator costs ~2 s to boot.
const mermaid = await createMermaidValidator();

const platform = config.llm.platform;
console.log(`worker: ${platformKeyLine(platform)}`);

const github = createGithubClient(config.githubApp);
const activities = createActivities({
  db,
  config,
  github,
  repoCache,
  modelFactory: createOpenRouterModelFactory(),
  ...(platform.provider === "bedrock"
    ? { bedrockModelFactory: createBedrockModelFactory({ region: platform.region }) }
    : {}),
  mermaid,
  gitUrlFor: githubGitUrl,
});

const dispatchActivities = createDispatchActivities({
  db,
  config,
  github,
  repoCache,
  gitUrlFor: githubGitUrl,
});

// The hourly Schedule of the scheduled refresh, brought to this build's definition. A worker
// that cannot reach it still generates; the next start-up tries again.
try {
  const connection = await Connection.connect({ address: config.temporalAddress });
  try {
    const outcome = await ensureRefreshSchedule(new Client({ connection }).schedule);
    console.log(`worker: scheduled refresh ${outcome}, one tick started`);
  } finally {
    await connection.close();
  }
} catch (error) {
  console.error("worker: could not set up the scheduled refresh's Schedule", error);
}

// SIGINT and SIGTERM drain the worker; a repeated signal does not cut the
// drain short (drainOnSignals says why).
const shutdown = new AbortController();
drainOnSignals(shutdown, {
  onSignal: (signal) => console.log(`worker: ${signal} received, draining`),
});

console.log(`worker: starting on task queue "${TASK_QUEUE}" at ${config.temporalAddress}`);
try {
  await runWorker(config, { ...activities, ...dispatchActivities }, { signal: shutdown.signal });
} finally {
  stopSweeper();
  // Settled together, so a validator that fails to close neither leaves the
  // pool open nor replaces runWorker's own error, which is the one to report.
  const released = await Promise.allSettled([mermaid.close(), closeDb()]);
  for (const outcome of released) {
    if (outcome.status === "rejected") {
      console.error("worker: could not release a resource on shutdown", outcome.reason);
    }
  }
}
console.log("worker: stopped");
