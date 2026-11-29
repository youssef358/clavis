import { readdirSync, readFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The replay guard's histories (test/workflow-replay.test.ts), in the JSON form
 * `temporal workflow show --output json` and the Web UI's download produce:
 * Temporal's `historyToJSON`, written by test/capture-histories.test.ts
 * (generateWiki) and test/queued-generation.test.ts (queuedGeneration). A
 * history does not hold its workflow id, so replay uses the file's name without
 * `.json`; generateWiki only hands its id to preflight, which replay never runs,
 * and queuedGeneration never reads its own.
 */
export const HISTORIES_DIR = fileURLToPath(new URL("../fixtures/histories/", import.meta.url));

export interface RecordedHistory {
  workflowId: string;
  history: unknown;
}

/** Every recorded history, sorted by file name. */
export function loadHistories(): RecordedHistory[] {
  return readdirSync(HISTORIES_DIR)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => ({
      workflowId: name.slice(0, -".json".length),
      history: JSON.parse(readFileSync(join(HISTORIES_DIR, name), "utf8")) as unknown,
    }));
}

/**
 * Every string in a history, payloads decoded. In JSON form a payload is
 * `{ metadata: { <name>: base64 }, data: base64 }`, so an activity's input or
 * result (a GenerationJob, say) is readable only once its base64 is decoded.
 */
export function historyText(history: unknown): string {
  const parts: string[] = [];
  const visit = (node: unknown, key: string | null, inMetadata: boolean): void => {
    if (typeof node === "string") {
      parts.push(node);
      if (key === "data" || inMetadata) parts.push(Buffer.from(node, "base64").toString("utf8"));
    } else if (Array.isArray(node)) {
      for (const item of node) visit(item, null, false);
    } else if (typeof node === "object" && node !== null) {
      for (const [name, value] of Object.entries(node)) visit(value, name, key === "metadata");
    }
  };
  visit(history, null, false);
  return parts.join("\n");
}

/**
 * No installation token and no key may ever enter workflow history. The markers
 * are the shapes such secrets take (an OpenRouter key, a GitHub installation
 * token, git's token user name, a PEM); the named values are whatever this
 * process holds for each secret variable (in tests, the throwaway values of
 * test/setup-env.ts). Returns the names of what was found, never the values, so
 * a failing assertion prints no secret.
 */
export function secretsIn(text: string): string[] {
  const markers: Array<[string, string]> = [
    ["an OpenRouter key (sk-or-)", "sk-or-"],
    ["a GitHub installation token (ghs_)", "ghs_"],
    ["git's token user name (x-access-token)", "x-access-token"],
    ["a PEM block", "-----BEGIN"],
  ];
  const variables = [
    "PLATFORM_LLM_API_KEY",
    "BEDROCK_API_KEY",
    "MASTER_KEY",
    "BETTER_AUTH_SECRET",
    "GITHUB_CLIENT_SECRET",
    "GITHUB_APP_PRIVATE_KEY_BASE64",
  ];
  const found = markers.filter(([, marker]) => text.includes(marker)).map(([name]) => name);
  for (const name of variables) {
    const value = process.env[name] ?? "";
    // A value this short would match ordinary text; no real secret is that short.
    if (value.length >= 8 && text.includes(value)) found.push(name);
  }
  return found;
}

/** What replaces every `identity` ("<pid>@<hostname>") in a captured history. */
const CAPTURE_IDENTITY = "history-capture";

/**
 * Blanks the capturing machine's traces in a history's JSON form, in place: the
 * worker's and the client's identity, and stack traces, which hold this
 * checkout's absolute paths. Replay reads neither field.
 */
export function scrubHistory(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) scrubHistory(item);
  } else if (typeof node === "object" && node !== null) {
    const record = node as Record<string, unknown>;
    for (const [key, value] of Object.entries(record)) {
      if (key === "identity" && typeof value === "string") record[key] = CAPTURE_IDENTITY;
      else if (key === "stackTrace" && typeof value === "string") record[key] = "";
      else scrubHistory(value);
    }
  }
}

/** Names of the capturing machine's traces found in `text`. */
export function machineTraces(text: string): string[] {
  const normal = (value: string) => value.toLowerCase().replaceAll("\\", "/");
  const haystack = normal(text);
  const traces: Array<[string, string]> = [
    ["host name", hostname()],
    ["home directory", homedir()],
    ["temp directory", tmpdir()],
  ];
  return traces
    .filter(([, value]) => value.length >= 4 && haystack.includes(normal(value)))
    .map(([name]) => name);
}
