// Proves, on a real `next start` of the last build, that Next's rewrite proxy streams the chat
// service's answers:
//
//   control      a stream WITHOUT no-transform comes back gzipped: Next's compression is on, and
//                gzip would hold small chunks back. Without this, the next check could not fail.
//   progressive  a stream with what the chat service sends (text/event-stream,
//                `Cache-Control: no-cache, no-transform`), asked for with a browser's
//                Accept-Encoding, is not encoded, and each event reaches the client before the
//                stub sends the next one.
//   long         a 75-second stream with an event every 5 seconds arrives whole: Next's
//                proxyTimeout (60 s, next.config.ts) is an idle timeout on the proxied socket,
//                not a cap on the response.
//
// Next fixes rewrites at `next build`, so the build's chat rewrite must already point at the
// stub chat service this script starts. CI builds with CHAT_INTERNAL_URL=http://127.0.0.1:3902;
// by hand, from the repository root:
//
//   CHAT_INTERNAL_URL=http://127.0.0.1:3902 pnpm --filter @clavis/web-app build
//   pnpm --filter @clavis/web-app run check:stream-proxy
//
// The stub listens where that build's rewrite points (read from .next/routes-manifest.json), and
// `next start` on a free port of 127.0.0.1. Both are stopped however the check ends. Exit code 0
// when every check passed, 1 otherwise.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { createServer as createHttpServer, get as httpGet } from "node:http";
import { createRequire } from "node:module";
import { createServer as createTcpServer } from "node:net";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, URL, URLSearchParams } from "node:url";

const WEB_APP = fileURLToPath(new URL("..", import.meta.url));
const NEXT_BIN = createRequire(import.meta.url).resolve("next/dist/bin/next");
const BUILD_HINT =
  "Build first with CHAT_INTERNAL_URL=http://127.0.0.1:3902 pnpm --filter @clavis/web-app build.";

/** next.config.ts's chat rule, which must come first among the afterFiles rewrites. */
const CHAT_REWRITE_SOURCE = "/api/orgs/:orgId/repos/:repoId/chat/:path*";
/** A path that rule sends to the chat service: the stub serves it. */
const STREAM_PATH = "/api/orgs/o/repos/r/chat/stream";

/** The headers the chat service answers a question with (the AI SDK's, plus no-transform). */
const STREAM_HEADERS = {
  "content-type": "text/event-stream",
  "cache-control": "no-cache, no-transform",
  "x-accel-buffering": "no",
  "x-vercel-ai-ui-message-stream": "v1",
};

/** What a browser sends: Next's compression gzips any response it may transform. */
const BROWSER_HEADERS = {
  accept: "text/event-stream",
  "accept-encoding": "gzip, deflate, br, zstd",
};

const CONTROL = { name: "control", count: 3, everyMs: 200, transform: true };
const PROGRESSIVE = { name: "progressive", count: 5, everyMs: 1_000, transform: false };
/** 16 events 5 s apart: 75 s from the first to the last. */
const LONG = { name: "long", count: 16, everyMs: 5_000, transform: false };

/** A failed check: its message says what went wrong, with no stack trace. */
class CheckFailed extends Error {}

function assert(condition, message) {
  if (!condition) throw new CheckFailed(message);
}

function say(line) {
  process.stdout.write(`${line}\n`);
}

const seconds = (ms) => `${(ms / 1_000).toFixed(1)} s`;

function readBuildFile(name) {
  const path = fileURLToPath(new URL(`../.next/${name}`, import.meta.url));
  assert(existsSync(path), `no build: ${path} does not exist. ${BUILD_HINT}`);
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Where the build's chat rewrite points, and the proxy timeout `next start` applies. */
function readBuild() {
  const afterFiles = readBuildFile("routes-manifest.json").rewrites?.afterFiles ?? [];
  const chat = afterFiles.find((rule) => rule.source === CHAT_REWRITE_SOURCE);
  assert(chat !== undefined, `the build has no ${CHAT_REWRITE_SOURCE} rewrite. ${BUILD_HINT}`);
  assert(
    afterFiles[0] === chat,
    `the chat rewrite is not the first afterFiles rewrite: ${afterFiles[0]?.source} would ` +
      "take the chat routes",
  );
  const target = new URL(chat.destination);
  assert(
    target.protocol === "http:" && target.hostname === "127.0.0.1" && target.port !== "",
    `the build's chat rewrite goes to ${target.origin}, where this script cannot listen. ` +
      BUILD_HINT,
  );
  const { config } = readBuildFile("required-server-files.json");
  // Next's own default when next.config.ts sets none.
  const proxyTimeoutMs = config?.experimental?.proxyTimeout ?? 30_000;
  assert(
    (LONG.count - 1) * LONG.everyMs > proxyTimeoutMs && LONG.everyMs < proxyTimeoutMs,
    `the long stream must outlast the build's proxyTimeout (${seconds(proxyTimeoutMs)}) ` +
      "with events closer together than it",
  );
  return { stubPort: Number(target.port), proxyTimeoutMs };
}

/**
 * The chat service as Next's proxy sees it. GET STREAM_PATH?name&count&everyMs[&transform]
 * answers `count` events `everyMs` apart, then `[DONE]`, and records when it sent each one;
 * `transform` leaves no-transform out of Cache-Control.
 */
async function startStub(port) {
  const sentAt = new Map();
  const server = createHttpServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://stub");
    if (request.method !== "GET" || url.pathname !== STREAM_PATH) {
      response.writeHead(404, { "content-type": "text/plain" }).end("not found");
      return;
    }
    const count = Number(url.searchParams.get("count"));
    const everyMs = Number(url.searchParams.get("everyMs"));
    const times = [];
    sentAt.set(url.searchParams.get("name"), times);
    response.writeHead(
      200,
      url.searchParams.has("transform")
        ? { ...STREAM_HEADERS, "cache-control": "no-cache" }
        : STREAM_HEADERS,
    );
    response.flushHeaders();
    let timer;
    const send = () => {
      times.push(performance.now());
      response.write(`data: {"seq":${times.length - 1}}\n\n`);
      if (times.length === count) response.end("data: [DONE]\n\n");
      else timer = setTimeout(send, everyMs);
    };
    response.on("close", () => clearTimeout(timer));
    send();
  });
  server.listen(port, "127.0.0.1");
  try {
    await once(server, "listening");
  } catch (error) {
    throw new CheckFailed(
      `the stub chat service cannot listen on 127.0.0.1:${port} ` +
        `(${error.code ?? error.message}): stop what holds that port, or build with another ` +
        "CHAT_INTERNAL_URL port",
      { cause: error },
    );
  }
  return {
    sentAt: (name) => sentAt.get(name) ?? [],
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/** A port nothing listens on now, for `next start`. */
async function freePort() {
  const probe = createTcpServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(() => resolve()));
  return port;
}

/**
 * `next start` on the last build, its output passed through. It warns that standalone output
 * should run server.js, and serves anyway: server.js starts the same router and proxy.
 */
function startNext(port) {
  const child = spawn(
    process.execPath,
    [NEXT_BIN, "start", "--hostname", "127.0.0.1", "--port", String(port)],
    {
      cwd: WEB_APP,
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
      stdio: ["ignore", "inherit", "inherit"],
    },
  );
  const state = { child, error: null };
  child.on("error", (error) => {
    state.error = error;
  });
  // Ctrl+C or a cancelled CI job: stop Next too, which would otherwise outlive this script.
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      child.kill("SIGKILL");
      process.exit(signal === "SIGINT" ? 130 : 143);
    });
  }
  return state;
}

const hasExited = (child) => child.exitCode !== null || child.signalCode !== null;

function statusOf(url) {
  return new Promise((resolve) => {
    const request = httpGet(url, { agent: false }, (response) => {
      response.resume();
      resolve(response.statusCode ?? null);
    });
    request.on("error", () => resolve(null));
  });
}

async function waitUntilReady(origin, next) {
  const deadline = performance.now() + 60_000;
  while (performance.now() < deadline) {
    if (next.error) throw new CheckFailed(`next start did not start: ${next.error.message}`);
    const { exitCode, signalCode } = next.child;
    assert(
      !hasExited(next.child),
      `next start exited (${exitCode ?? signalCode}) before it served /healthz`,
    );
    if ((await statusOf(`${origin}/healthz`)) === 200) return;
    await sleep(250);
  }
  throw new CheckFailed("next start did not answer /healthz within 60 s");
}

async function stopNext({ child }) {
  if (child.pid === undefined || hasExited(child)) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const force = setTimeout(() => child.kill("SIGKILL"), 10_000);
  await exited;
  clearTimeout(force);
}

/**
 * GETs one stub stream through Next with a browser's headers, and timestamps each event when its
 * last byte arrives. Rejects when the response is cut, or outlasts its schedule by 30 s.
 */
function readStream(origin, stream) {
  const query = new URLSearchParams({
    name: stream.name,
    count: String(stream.count),
    everyMs: String(stream.everyMs),
  });
  if (stream.transform) query.set("transform", "1");
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const request = httpGet(
      `${origin}${STREAM_PATH}?${query}`,
      { headers: BROWSER_HEADERS, agent: false },
      (response) => {
        const events = [];
        let pending = "";
        const cut = () =>
          new CheckFailed(
            `${stream.name}: the stream was cut after ${events.length} of ${stream.count + 1} ` +
              `events, ${seconds(performance.now() - started)} in`,
          );
        response.setEncoding("utf8");
        response.on("data", (text) => {
          pending += text;
          for (let end = pending.indexOf("\n\n"); end !== -1; end = pending.indexOf("\n\n")) {
            events.push({ data: pending.slice(0, end), at: performance.now() });
            pending = pending.slice(end + 2);
          }
        });
        response.on("end", () =>
          resolve({
            status: response.statusCode,
            headers: response.headers,
            events,
            rest: pending,
            elapsedMs: performance.now() - started,
          }),
        );
        response.on("error", () => reject(cut()));
        response.on("close", () => {
          if (!response.complete) reject(cut());
        });
      },
    );
    const limitMs = (stream.count - 1) * stream.everyMs + 30_000;
    const deadline = setTimeout(() => {
      request.destroy(new CheckFailed(`${stream.name}: no end within ${seconds(limitMs)}`));
    }, limitMs);
    request.on("error", reject);
    request.on("close", () => clearTimeout(deadline));
  });
}

/** What the stub sent arrived, unencoded and in order, with the chat service's headers. */
function expectWhole(result, stream) {
  const { name } = stream;
  assert(result.status === 200, `${name}: Next answered ${result.status}, not 200`);
  assert(
    String(result.headers["content-type"]).startsWith("text/event-stream"),
    `${name}: the content type arrived as ${result.headers["content-type"]}`,
  );
  assert(
    result.headers["cache-control"] === STREAM_HEADERS["cache-control"],
    `${name}: Cache-Control arrived as ${result.headers["cache-control"]}`,
  );
  assert(
    result.headers["content-encoding"] === undefined,
    `${name}: Next encoded the stream (${result.headers["content-encoding"]}) despite no-transform`,
  );
  const expected = Array.from({ length: stream.count }, (_, seq) => `data: {"seq":${seq}}`);
  expected.push("data: [DONE]");
  const received = result.events.map((event) => event.data);
  assert(
    JSON.stringify(received) === JSON.stringify(expected) && result.rest === "",
    `${name}: the events differ from what the stub sent: ${JSON.stringify(received).slice(0, 300)}`,
  );
}

/** Each event reached the client before the stub sent the next one: nothing held it back. */
function expectEachBeforeNext(result, sent, name) {
  for (let seq = 0; seq + 1 < sent.length; seq += 1) {
    const lateMs = result.events[seq].at - sent[seq + 1];
    assert(
      lateMs < 0,
      `${name}: event ${seq} arrived ${Math.round(lateMs)} ms after the stub sent event ` +
        `${seq + 1}: the proxy holds chunks back`,
    );
  }
}

async function checkControl(origin) {
  const result = await readStream(origin, CONTROL);
  assert(result.status === 200, `control: Next answered ${result.status}, not 200`);
  assert(
    result.headers["content-encoding"] === "gzip",
    `control: a stream without no-transform came back with content-encoding ` +
      `${result.headers["content-encoding"] ?? "none"}, so the progressive check proves nothing`,
  );
  say("ok   control: without no-transform, Next gzips the stream");
}

async function checkProgressive(origin, stub) {
  const result = await readStream(origin, PROGRESSIVE);
  expectWhole(result, PROGRESSIVE);
  const sent = stub.sentAt(PROGRESSIVE.name);
  expectEachBeforeNext(result, sent, PROGRESSIVE.name);
  const firstMs = Math.round(result.events[0].at - sent[0]);
  say(
    `ok   progressive: ${PROGRESSIVE.count} events ${PROGRESSIVE.everyMs} ms apart, not encoded, ` +
      `each through before the next was sent (the first after ${firstMs} ms)`,
  );
}

async function checkLong(origin, stub, proxyTimeoutMs) {
  say(`...  long: ${LONG.count} events ${seconds(LONG.everyMs)} apart, past the proxy timeout`);
  const result = await readStream(origin, LONG);
  expectWhole(result, LONG);
  expectEachBeforeNext(result, stub.sentAt(LONG.name), LONG.name);
  say(
    `ok   long: all ${LONG.count} events and [DONE] over ${seconds(result.elapsedMs)}, ` +
      `past the ${seconds(proxyTimeoutMs)} proxy timeout`,
  );
}

async function main() {
  const { stubPort, proxyTimeoutMs } = readBuild();
  const stub = await startStub(stubPort);
  let next = null;
  try {
    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    next = startNext(port);
    await waitUntilReady(origin, next);
    say(
      `stream-proxy-check: next start on ${origin}, the stub chat service on 127.0.0.1:${stubPort}`,
    );
    await checkControl(origin);
    await checkProgressive(origin, stub);
    await checkLong(origin, stub, proxyTimeoutMs);
  } finally {
    if (next) await stopNext(next);
    await stub.close();
  }
}

try {
  await main();
  say("stream-proxy-check: all checks passed");
} catch (error) {
  const reason = error instanceof CheckFailed ? error.message : (error?.stack ?? String(error));
  process.stderr.write(`FAIL ${reason}\nstream-proxy-check: failed\n`);
  process.exitCode = 1;
}
