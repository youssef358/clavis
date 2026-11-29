/**
 * The calls one tool set has made, so a call repeated with the same arguments gets a short note
 * (repeatNote) instead of running again: its result is already in the model's transcript, and
 * sending it twice only spends tokens.
 *
 * A tool remembers a call before it runs it, so two identical calls made side by side in one
 * step run once. It forgets a call that failed on our side or ran out of time, whose retry may
 * well succeed; a call the model got wrong stays remembered, since its retry fails the same way.
 */
export interface RepeatMemo {
  /** Whether this tool set has a call to this tool with these arguments in memory. */
  seen(toolName: string, input: unknown): boolean;
  remember(toolName: string, input: unknown): void;
  forget(toolName: string, input: unknown): void;
}

/**
 * A memo for one tool set: one answer, or one page attempt. Arguments are compared as the tool
 * received them, with object keys sorted at every depth, so `{ path, startLine }` and
 * `{ startLine, path }` are the same call; array order still counts.
 */
export function createRepeatMemo(): RepeatMemo {
  const calls = new Set<string>();
  const keyOf = (toolName: string, input: unknown) => `${toolName}\n${stableJson(input)}`;
  return {
    seen: (toolName, input) => calls.has(keyOf(toolName, input)),
    remember: (toolName, input) => {
      calls.add(keyOf(toolName, input));
    },
    forget: (toolName, input) => {
      calls.delete(keyOf(toolName, input));
    },
  };
}

/**
 * What a tool answers, instead of running, to a call it has in memory. It names no position: two
 * identical calls in one step run side by side, and this note can reach the model before the
 * result it points to.
 */
export function repeatNote(toolName: string): string {
  return (
    `You already called ${toolName} with these arguments; its result is already in this ` +
    "conversation. Use it, or call a tool with different arguments."
  );
}

/** JSON with every object's keys sorted, so two equal inputs always serialise alike. */
function stableJson(value: unknown): string {
  return JSON.stringify(withSortedKeys(value));
}

function withSortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withSortedKeys);
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, withSortedKeys(record[key])]),
  );
}
