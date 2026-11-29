import { Worker, type WorkerOptions } from "node:worker_threads";

export type MermaidVerdict = { ok: true; diagramType: string } | { ok: false; error: string };

export interface MermaidValidator {
  /** Resolves a verdict on the diagram; rejects only with MermaidValidatorUnavailableError. */
  validate(source: string): Promise<MermaidVerdict>;
  close(): Promise<void>;
}

/**
 * The validator itself is broken (its worker failed a canary, crashed, or hung), as opposed to a
 * diagram being invalid. Callers let it propagate, so the activity fails and Temporal retries it
 * on a fresh attempt; it must never be read as "this diagram is invalid", or every diagram would
 * go to repair and then be dropped.
 */
export class MermaidValidatorUnavailableError extends Error {
  override name = "MermaidValidatorUnavailableError";
}

/**
 * One labelled diagram for each type a page may carry, keyed by the `diagramType` mermaid 12.1.0
 * reports for it (verified). Those are not the keywords that start a diagram: `graph` and
 * `flowchart` both report "flowchart-v2", `classDiagram(-v2)` "classDiagram", and
 * `stateDiagram(-v2)` "stateDiagram".
 *
 * The validator parses every canary at start-up and after each restart, and is ready only if each
 * reports its own type. mermaid loads each diagram type's parser lazily, on first use, so a type
 * whose code failed to load would otherwise reject every diagram of that type as invalid, and
 * repair would then drop them all. Each canary carries label text because, without the worker's
 * DOM shim, mermaid still parses an unlabelled `A-->B` but throws on any label.
 */
const CANARIES: Readonly<Record<string, string>> = {
  "flowchart-v2": "flowchart TD\n  A[Start] --> B",
  sequence: "sequenceDiagram\n  A->>B: hi",
  classDiagram: "classDiagram\n  class A {\n    +String name\n  }",
  stateDiagram: "stateDiagram-v2\n  [*] --> Idle : start",
  er: "erDiagram\n  A ||--o{ B : has",
};

/**
 * The diagram types a page may carry: exactly those a canary proves at start-up. Anything else
 * mermaid parses (pie, gantt, mindmap, …) is refused, so the wiki carries only the diagrams the
 * page prompt asks for and the renderer is tested against.
 */
export const ALLOWED_DIAGRAM_TYPES: ReadonlySet<string> = new Set(Object.keys(CANARIES));

const WORKER_URL = new URL("./validator-worker.mjs", import.meta.url);

/**
 * The worker parses text a model wrote, so it gets nothing it does not need. No environment:
 * Node would otherwise copy process.env into it, the platform's API key, MASTER_KEY and
 * DATABASE_URL included. And a heap cap, far above the ~90 MB the thread holds after jsdom,
 * mermaid and a 400-class diagram (measured): running out ends the thread alone, with an 'error'
 * event (ERR_WORKER_OUT_OF_MEMORY, verified), which this client reports as
 * MermaidValidatorUnavailableError.
 *
 * No inherited Node flags either: a worker copies process.execArgv by default, which under tsx
 * (the dev worker) holds `--import tsx`. The worker is plain JavaScript and needs no loader, and
 * tsx, loaded into a thread with no environment, writes its transform cache under os.tmpdir(),
 * which on Windows is then "undefined\temp", relative to the working directory (verified).
 */
const WORKER_OPTIONS: WorkerOptions = {
  env: {},
  execArgv: [],
  resourceLimits: { maxOldGenerationSizeMb: 512 },
};

const DEFAULT_TIMEOUT_MS = 5_000;

/** Loading jsdom + mermaid takes ~2 s warm, far longer from a cold disk (18 s seen in Vitest). */
const STARTUP_TIMEOUT_MS = 60_000;

/**
 * mermaid.render draws an error box instead of any diagram whose text exceeds its default
 * maxTextSize (50 000 characters), but mermaid.parse never checks that, so the limit is enforced
 * here. render measures the text after removing comments and directives; this cap counts the raw
 * source, which is deliberately stricter: a diagram refused here might have rendered, but one
 * accepted here always fits.
 */
const MAX_SOURCE_CHARS = 50_000;

type WorkerReply =
  { id: number; ok: true; diagramType: string } | { id: number; ok: false; error: string };

function isWorkerReply(value: unknown): value is WorkerReply {
  if (typeof value !== "object" || value === null) return false;
  const reply = value as Record<string, unknown>;
  if (typeof reply.id !== "number") return false;
  return reply.ok === true
    ? typeof reply.diagramType === "string"
    : typeof reply.error === "string";
}

interface Pending {
  resolve: (verdict: MermaidVerdict) => void;
  reject: (error: MermaidValidatorUnavailableError) => void;
  timer: NodeJS.Timeout;
}

/** One worker thread and the requests in flight on it. */
interface Lane {
  worker: Worker;
  pending: Map<number, Pending>;
  nextId: number;
  dead: boolean;
  /** Settles once the thread has exited; set when the lane dies. */
  stopped: Promise<void>;
}

/** Kills the thread and fails everything in flight on it. Safe to call more than once. */
function kill(lane: Lane, error: MermaidValidatorUnavailableError): void {
  if (lane.dead) return;
  lane.dead = true;
  for (const waiting of lane.pending.values()) {
    clearTimeout(waiting.timer);
    waiting.reject(error);
  }
  lane.pending.clear();
  lane.stopped = lane.worker.terminate().then(
    () => undefined,
    () => undefined,
  );
}

function settle(lane: Lane, reply: unknown): void {
  if (!isWorkerReply(reply)) {
    kill(lane, new MermaidValidatorUnavailableError("The Mermaid validator worker sent garbage."));
    return;
  }
  const waiting = lane.pending.get(reply.id);
  if (!waiting) return; // its timeout already fired and killed the lane
  lane.pending.delete(reply.id);
  clearTimeout(waiting.timer);
  // An idle worker must not keep the process alive; one with a request in flight must (see send).
  if (lane.pending.size === 0) lane.worker.unref();
  waiting.resolve(
    reply.ok ? { ok: true, diagramType: reply.diagramType } : { ok: false, error: reply.error },
  );
}

function spawn(workerUrl: URL): Lane {
  const lane: Lane = {
    worker: new Worker(workerUrl, WORKER_OPTIONS),
    pending: new Map(),
    nextId: 0,
    dead: false,
    stopped: Promise.resolve(),
  };
  lane.worker.on("message", (reply: unknown) => settle(lane, reply));
  lane.worker.on("error", (error) =>
    kill(
      lane,
      new MermaidValidatorUnavailableError("The Mermaid validator worker crashed.", {
        cause: error,
      }),
    ),
  );
  lane.worker.on("exit", (code) =>
    kill(
      lane,
      new MermaidValidatorUnavailableError(`The Mermaid validator worker exited (code ${code}).`),
    ),
  );
  return lane;
}

function send(lane: Lane, source: string, timeoutMs: number): Promise<MermaidVerdict> {
  if (lane.dead) {
    return Promise.reject(
      new MermaidValidatorUnavailableError("The Mermaid validator worker is gone."),
    );
  }
  return new Promise((resolve, reject) => {
    const id = lane.nextId++;
    const timer = setTimeout(() => {
      // terminate() stops the thread even mid-parse; the next request starts a fresh one.
      kill(
        lane,
        new MermaidValidatorUnavailableError(
          `The Mermaid validator did not answer within ${timeoutMs} ms; its worker was stopped.`,
        ),
      );
    }, timeoutMs);
    // The worker alone keeps the process alive while a request is pending: ref'd here, unref'd
    // once idle (settle). Unref'ing it with a request in flight would let a short-lived process
    // exit with that request unsettled; leaving it ref'd when idle would keep the process alive
    // for ever. The timer never holds the process by itself.
    timer.unref();
    lane.pending.set(id, { resolve, reject, timer });
    lane.worker.ref();
    lane.worker.postMessage({ id, source });
  });
}

/**
 * Validates Mermaid diagrams headlessly, with mermaid 12.1.0 (pinned exactly: the web renderer must
 * pin the same version, or a diagram accepted here could fail in the browser).
 *
 * mermaid needs a DOM even to parse, so it runs in one long-lived worker_thread that carries its
 * own jsdom window (see validator-worker.mjs); this thread never gets a `window` global. The
 * validator is ready only after the worker parses a labelled canary of every allowed diagram type,
 * at creation and after every restart.
 *
 * One validator is shared by every page activity in the process. Requests reach the worker one at
 * a time, in order (mermaid parses one at a time anyway), and each request's `timeoutMs` starts
 * only when it is sent, so it measures that diagram's own parse, never the queue in front of it. A
 * request that outlives it stops the worker and fails with MermaidValidatorUnavailableError, as
 * does a crash; only that request fails, and the requests queued behind it are served by a fresh
 * worker.
 *
 * `workerUrl` is a test seam: it swaps in a deliberately broken worker.
 */
export async function createMermaidValidator(
  opts: { timeoutMs?: number; workerUrl?: URL } = {},
): Promise<MermaidValidator> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const workerUrl = opts.workerUrl ?? WORKER_URL;
  let lane: Lane | null = null;
  let starting: Promise<Lane> | null = null;
  let closed = false;
  /** Settles when the last queued request has; each request waits for it before it is sent. */
  let queue: Promise<unknown> = Promise.resolve();

  async function start(): Promise<Lane> {
    const next = spawn(workerUrl);
    try {
      for (const [diagramType, canary] of Object.entries(CANARIES)) {
        const verdict = await send(next, canary, STARTUP_TIMEOUT_MS);
        if (!verdict.ok || verdict.diagramType !== diagramType) {
          throw new MermaidValidatorUnavailableError(
            `The Mermaid validator failed its ${diagramType} canary: ` +
              (verdict.ok ? `it parsed as ${verdict.diagramType}` : verdict.error),
          );
        }
      }
    } catch (error) {
      const failure =
        error instanceof MermaidValidatorUnavailableError
          ? error
          : new MermaidValidatorUnavailableError("The Mermaid validator failed to start.", {
              cause: error,
            });
      // Never leave a thread behind: close() must not return while one is still running.
      kill(next, failure);
      await next.stopped;
      throw failure;
    }
    lane = next;
    return next;
  }

  function ready(): Promise<Lane> {
    if (closed) {
      return Promise.reject(
        new MermaidValidatorUnavailableError("The Mermaid validator is closed."),
      );
    }
    if (lane && !lane.dead) return Promise.resolve(lane);
    starting ??= start().finally(() => {
      starting = null;
    });
    return starting;
  }

  function enqueue(source: string): Promise<MermaidVerdict> {
    const turn = queue.then(async () => send(await ready(), source, timeoutMs));
    queue = turn.catch(() => undefined);
    return turn;
  }

  await ready();

  return {
    async validate(source) {
      if (closed) throw new MermaidValidatorUnavailableError("The Mermaid validator is closed.");
      if (source.length > MAX_SOURCE_CHARS) {
        return {
          ok: false,
          error: `The diagram is ${source.length} characters long; the limit is ${MAX_SOURCE_CHARS}.`,
        };
      }
      const verdict = await enqueue(source);
      if (verdict.ok && !ALLOWED_DIAGRAM_TYPES.has(verdict.diagramType)) {
        return {
          ok: false,
          error:
            `Diagram type "${verdict.diagramType}" is not allowed. Use flowchart, ` +
            "sequenceDiagram, classDiagram, stateDiagram-v2 or erDiagram.",
        };
      }
      return verdict;
    },

    async close() {
      closed = true;
      await starting?.catch(() => undefined);
      if (lane) {
        kill(lane, new MermaidValidatorUnavailableError("The Mermaid validator is closed."));
        await lane.stopped;
      }
    },
  };
}
