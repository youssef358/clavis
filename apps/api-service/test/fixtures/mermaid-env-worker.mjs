// Test fixture: a validator worker that answers each canary with the type the real worker
// reports, and any other diagram with the names of its environment variables as the type, so a
// test can see which variables the validator lets the thread read.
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
  const diagramType = CANARY_TYPES[keyword] ?? `env:${Object.keys(process.env).join(",")}`;
  parentPort.postMessage({ id, ok: true, diagramType });
});
