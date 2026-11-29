// Test fixture, run by mermaid-validator.test.ts in a child process under `node --import tsx`, as
// the dev worker runs: it prints the Node flags the validator's worker thread was started with.
import { createMermaidValidator } from "../../src/generation/mermaid/validator.js";

const validator = await createMermaidValidator({
  workerUrl: new URL("./mermaid-flags-worker.mjs", import.meta.url),
});
const verdict = await validator.validate("anything");
await validator.close();
console.log(`verdict: ${JSON.stringify(verdict)}`);
