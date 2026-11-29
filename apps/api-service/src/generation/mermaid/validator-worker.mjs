// The Mermaid validator's worker thread; validator.ts owns it and documents the protocol.
//
// Plain ESM JavaScript on purpose: it runs unchanged under tsx, Vitest and node, with no type
// stripping (which forbids non-erasable syntax that tsc would not flag) and no build step.
import { parentPort } from "node:worker_threads";
import { JSDOM } from "jsdom";

// mermaid sanitises label text with DOMPurify, and DOMPurify binds to `window` once, when
// mermaid's module loads. Without a window, every diagram with a label fails to parse with
// "DOMPurify.addHook is not a function": a valid diagram reported as broken. The window lives in
// this thread's own globals only, so the activity worker's main thread never gains a DOM.
globalThis.window = new JSDOM("").window;
const { default: mermaid } = await import("mermaid");
mermaid.initialize({ startOnLoad: false, securityLevel: "strict", logLevel: "fatal" });

// Parser errors quote the offending line and list the expected tokens; that is plenty for the
// repair prompt, and a cap keeps a pathological message out of it.
const MAX_ERROR_CHARS = 2_000;

parentPort.on("message", async ({ id, source }) => {
  try {
    const { diagramType } = await mermaid.parse(source);
    parentPort.postMessage({ id, ok: true, diagramType });
  } catch (error) {
    // Every rejection is a verdict on the diagram: syntax errors, unknown diagram types, and the
    // TypeErrors some malformed input provokes inside mermaid alike. Whether the validator itself
    // works is decided by the canary and by this thread staying alive, never by the error's class.
    const message = error instanceof Error ? error.message : String(error);
    parentPort.postMessage({ id, ok: false, error: message.slice(0, MAX_ERROR_CHARS) });
  }
});
