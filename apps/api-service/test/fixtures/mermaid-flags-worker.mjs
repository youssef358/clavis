// Test fixture: a validator worker that answers each canary with the type the real worker
// reports, and any other diagram with the Node flags the thread was started with as the type, so
// a test can see which of its parent's flags (such as tsx's `--import tsx`) the thread inherits.
import process from "node:process";
import { parentPort } from "node:worker_threads";

const CANARY_TYPES = {
  flowchart: "flowchart-v2",
  sequenceDiagram: "sequence",
  classDiagram: "classDiagram",
  "stateDiagram-v2": "stateDiagram",
  erDiagram: "er",
};

parentPort.on("message", ({ id, source }) => {
  const keyword = source.split(/\s/, 1)[0];
  const diagramType = CANARY_TYPES[keyword] ?? `flags:${process.execArgv.join(" ")}`;
  parentPort.postMessage({ id, ok: true, diagramType });
});
