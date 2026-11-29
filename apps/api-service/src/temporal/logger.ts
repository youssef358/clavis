import { formatWithOptions } from "node:util";
import { DefaultLogger, type LogEntry, type LogLevel, type Logger } from "@temporalio/worker";
import { redactForLog } from "../llm/redact.js";

/**
 * One line, whole: redactForLog bounds the copy, so nothing needs inspect's depth
 * limit, and a container's log driver keeps a one-line entry as one record. No
 * colours: escape codes would reach a log file as they are.
 */
const INSPECT_OPTIONS = { depth: Infinity, breakLength: Infinity, colors: false };

/**
 * The metadata of one entry, safe to print. Temporal logs "Activity failed" with the
 * activity's error as `meta.error`, and its default log function prints `meta` through
 * util.inspect as it is: for a model call, the AI SDK error with the provider's response
 * body and headers, and the request body (the prompt, which quotes private source code)
 * hidden only by inspect's depth. None of that may reach a log.
 *
 * Never throws: Temporal logs a failed activity from a `finally` block, where an error
 * thrown by the logger would replace the activity's own.
 */
function printableMeta(meta: unknown): unknown {
  try {
    return redactForLog(meta);
  } catch (error) {
    return `[metadata could not be redacted: ${error instanceof Error ? error.name : typeof error}]`;
  }
}

/**
 * Temporal's DefaultLogger whose metadata passes through redactForLog. Installed by main.ts
 * via Runtime.install.
 *
 * Each entry prints as Temporal's default log function prints it, `<ISO time> [LEVEL]
 * message meta` on stderr, except that the metadata is redacted and on one line.
 */
export function createRedactingLogger(level: LogLevel = "INFO"): Logger {
  return new DefaultLogger(level, (entry: LogEntry) => {
    const time = new Date(Number(entry.timestampNanos / 1_000_000n)).toISOString();
    const meta =
      entry.meta === undefined
        ? ""
        : ` ${formatWithOptions(INSPECT_OPTIONS, printableMeta(entry.meta))}`;
    process.stderr.write(`${time} [${entry.level}] ${entry.message}${meta}\n`);
  });
}
