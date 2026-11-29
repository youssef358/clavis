// Test fixture: the validator worker WITHOUT its jsdom window. mermaid then throws
// "DOMPurify.addHook is not a function" on every diagram with label text: the broken DOM shim that
// the validator's labelled canary exists to catch.
import { parentPort } from "node:worker_threads";

const { default: mermaid } = await import("mermaid");
mermaid.initialize({ startOnLoad: false, securityLevel: "strict", logLevel: "fatal" });

parentPort.on("message", async ({ id, source }) => {
  try {
    const { diagramType } = await mermaid.parse(source);
    parentPort.postMessage({ id, ok: true, diagramType });
  } catch (error) {
    parentPort.postMessage({ id, ok: false, error: String(error) });
  }
});
