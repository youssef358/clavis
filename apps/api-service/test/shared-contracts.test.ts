import type {
  Citation as SharedCitation,
  GenerationStarted,
  GenerationStatus,
  RepoAdded,
  RunFailure,
  WikiFile,
  WikiTocEntry,
} from "@clavis/shared";
import { describe, expectTypeOf, it } from "vitest";
import type { FailureInfo, RunTrigger } from "../src/generation/job.js";
import type { GithubRepoMetadata } from "../src/github/client.js";
import type { GenerationStarter } from "../src/temporal/client.js";
import type { ArtifactKind, Citation, OutlinePageKind } from "../src/wiki/types.js";

// The web-app reads api-service's bodies through @clavis/shared's schemas,
// while api-service builds them from its own types. These assertions are
// checked by `tsc` (pnpm typecheck), not at run time: a drift on either side
// fails the typecheck before a body the web-app cannot parse ships.

type RunningRun = NonNullable<GenerationStatus["running"]>;
type FinishedRun = NonNullable<GenerationStatus["lastFinished"]>;

describe("shared API contracts match api-service's types", () => {
  it("has one Citation shape", () => {
    expectTypeOf<SharedCitation>().toEqualTypeOf<Citation>();
  });

  it("has one set of run triggers", () => {
    expectTypeOf<RunningRun["trigger"]>().toEqualTypeOf<RunTrigger>();
    expectTypeOf<FinishedRun["trigger"]>().toEqualTypeOf<RunTrigger>();
  });

  it("has one set of page kinds, artifacts and failure kinds", () => {
    expectTypeOf<WikiTocEntry["kind"]>().toEqualTypeOf<OutlinePageKind>();
    expectTypeOf<
      Extract<WikiFile, { kind: "artifact" }>["artifact"]
    >().toEqualTypeOf<ArtifactKind>();
    expectTypeOf<RunFailure["kind"]>().toEqualTypeOf<FailureInfo["kind"]>();
  });

  it("describes the add and Refresh responses the routes already send", () => {
    expectTypeOf<Omit<RepoAdded, "repoId" | "generation">>().toEqualTypeOf<
      Omit<GithubRepoMetadata, "description" | "language" | "stars">
    >();
    type Started = Awaited<ReturnType<GenerationStarter["start"]>>;
    expectTypeOf<GenerationStarted>().toEqualTypeOf<Started>();
  });
});
