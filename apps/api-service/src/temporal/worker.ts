import { fileURLToPath } from "node:url";
import { NativeConnection, Worker } from "@temporalio/worker";
import type { WorkerConfig } from "../config.js";
import type { Activities } from "./activities.js";
import type { DispatchActivities } from "./dispatch-activities.js";
import { TASK_QUEUE } from "./ids.js";

/**
 * The workflows DIRECTORY, not `./workflows/index.js`. Under tsx nothing is
 * built, so that .js file does not exist, and Temporal's bundler stat()s
 * workflowsPath before it resolves anything. Handed a directory, the bundler
 * finds the index itself (extensions .ts and .js, with .js aliased to .ts), so
 * one path works from source and from compiled output alike.
 */
const WORKFLOWS_PATH = fileURLToPath(new URL("./workflows", import.meta.url));

/**
 * After a shutdown request, running Activities get this long to finish before
 * they are cancelled. The short ones (preflight, publish, finalize) usually
 * finish; a page agent sees its abortSignal fire, its attempt fails, and
 * Temporal retries it on whichever worker polls next.
 */
const SHUTDOWN_GRACE_TIME = "30 seconds";

/**
 * Shutdown otherwise waits for every running Activity to return, so one that
 * ignores cancellation would block a restart or a deploy indefinitely. Past
 * this (counted from the shutdown request), Temporal logs
 * GracefulShutdownPeriodExpiredError, run() rejects and the entrypoint exits
 * non-zero; the abandoned attempt is retried once its heartbeat or
 * start-to-close timeout lapses.
 */
const SHUTDOWN_FORCE_TIME = "60 seconds";

/** The signals that ask the worker process to drain. */
export type ShutdownSignal = "SIGINT" | "SIGTERM";

const SHUTDOWN_SIGNALS: readonly ShutdownSignal[] = ["SIGINT", "SIGTERM"];

export interface RunWorkerOptions {
  /** Aborting it stops polling and drains the worker; runWorker then resolves. */
  signal?: AbortSignal;
  /**
   * An existing connection to use instead of dialling config.temporalAddress.
   * Tests pass the time-skipping server's. A borrowed connection is left open:
   * whoever opened it closes it.
   */
  connection?: NativeConnection;
}

/**
 * Polls the generation task queue with the generateWiki workflow and the given
 * Activities until `signal` aborts, then drains and resolves. Rejects if the
 * worker fails, or if draining outlives SHUTDOWN_FORCE_TIME. Temporal's own
 * SIGINT/SIGTERM handler may stop the worker too; either way this resolves.
 */
export async function runWorker(
  config: WorkerConfig,
  activities: Activities & Partial<DispatchActivities>,
  opts: RunWorkerOptions = {},
): Promise<void> {
  const connection =
    opts.connection ?? (await NativeConnection.connect({ address: config.temporalAddress }));
  try {
    const worker = await Worker.create({
      connection,
      taskQueue: TASK_QUEUE,
      workflowsPath: WORKFLOWS_PATH,
      activities,
      shutdownGraceTime: SHUTDOWN_GRACE_TIME,
      shutdownForceTime: SHUTDOWN_FORCE_TIME,
    });
    // shutdown() throws unless the worker is RUNNING, and Temporal's own
    // SIGINT/SIGTERM handler may already have stopped it.
    const stop = () => {
      if (worker.getState() === "RUNNING") worker.shutdown();
    };
    // run() marks the worker RUNNING before it first awaits, so a signal that
    // aborted while the workflow bundle was being built still stops it here.
    const running = worker.run();
    if (opts.signal?.aborted) stop();
    else opts.signal?.addEventListener("abort", stop, { once: true });
    try {
      await running;
    } finally {
      opts.signal?.removeEventListener("abort", stop);
    }
  } finally {
    // Only a connection dialled here is closed here. A worker never closes a
    // connection it was handed, and by now this one has let go of it
    // (NativeConnection.close() throws while a worker still holds it).
    if (!opts.connection) await connection.close();
  }
}

/**
 * Turns SIGINT and SIGTERM into one request to drain: the first aborts
 * `controller` and is reported through `onSignal`; later ones change nothing.
 *
 * The listeners stay registered after the first signal, on purpose. Under
 * `tsx watch`, one Ctrl+C in a terminal reaches the worker twice (the
 * terminal's own SIGINT, then tsx relaying it), and a signal that finds no
 * listener left ends the process at once (tsx's preloaded handler exits, as
 * Node's default action would), killing the drain midway. So a repeated
 * signal is not "quit now": SHUTDOWN_FORCE_TIME bounds the drain instead.
 * Signal listeners never keep Node alive.
 *
 * `target` is a test seam; production listens on `process`. Returns a
 * function that removes the listeners.
 */
export function drainOnSignals(
  controller: AbortController,
  opts: { onSignal?: (signal: ShutdownSignal) => void; target?: NodeJS.EventEmitter } = {},
): () => void {
  const target = opts.target ?? process;
  const removals = SHUTDOWN_SIGNALS.map((signal) => {
    const listener = () => {
      if (controller.signal.aborted) return;
      opts.onSignal?.(signal);
      controller.abort();
    };
    target.on(signal, listener);
    return () => {
      target.off(signal, listener);
    };
  });
  return () => {
    for (const remove of removals) remove();
  };
}
