// Test fixture: a validator worker in which one diagram type's parser failed to load (mermaid
// loads each type's code lazily, on first use). Every other canary parses; every sequence diagram
// is rejected with an error, which would read as "this diagram is invalid".
import { parentPort } from "node:worker_threads";

const LOADED_TYPES = {
  flowchart: "flowchart-v2",
  classDiagram: "classDiagram",
  "stateDiagram-v2": "stateDiagram",
  erDiagram: "er",
};

parentPort.on("message", ({ id, source }) => {
  const diagramType = LOADED_TYPES[source.split(/\s/, 1)[0]];
  parentPort.postMessage(
    diagramType === undefined
      ? { id, ok: false, error: "The sequence diagram parser failed to load." }
      : { id, ok: true, diagramType },
  );
});
