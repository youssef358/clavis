// Test fixture, run by mermaid-validator.test.ts in a child process under tsx: it validates one
// diagram and never calls close(), as a short-lived script might. The process must still exit by
// itself, and only after the verdict is printed.
import { createMermaidValidator } from "../../src/generation/mermaid/validator.js";

const validator = await createMermaidValidator();
const verdict = await validator.validate("sequenceDiagram\n  A->>B: hi");
console.log(`verdict: ${JSON.stringify(verdict)}`);
