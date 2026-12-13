import { condition, defineSignal, setHandler } from "@temporalio/workflow";
import type { MemberGenerationInput } from "../../src/generation/job.js";

// The workflows queued-generation.test.ts runs: the real queue, and a stand-in generateWiki
// that runs until the test ends it, so the test decides when the running Generation is over.
export {
  generationRequested,
  queuedGeneration,
} from "../../src/temporal/workflows/queued-generation.js";

/** Ends the stand-in generateWiki. */
export const finishGeneration = defineSignal("finishGeneration");

/** Stands in for generateWiki under its registered name: returns its input once finished. */
export async function generateWiki(input: MemberGenerationInput): Promise<MemberGenerationInput> {
  let finished = false;
  setHandler(finishGeneration, () => {
    finished = true;
  });
  await condition(() => finished);
  return input;
}
