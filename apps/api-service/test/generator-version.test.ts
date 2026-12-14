import { describe, expect, expectTypeOf, it } from "vitest";
import type {
  FailureInfo,
  GenerateWikiInput,
  GenerateWikiResult,
  GenerationJob,
  OutlineSummary,
  PreflightResult,
  RunTrigger,
} from "../src/generation/job.js";
import { GENERATOR_CODE_VERSION, generatorVersionFor } from "../src/generation/version.js";
import type { OutlinePageKind } from "../src/wiki/types.js";

describe("generatorVersionFor", () => {
  it("combines the dated code version with the provider and the model id", () => {
    expect(GENERATOR_CODE_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}\.\d+$/);
    expect(generatorVersionFor("openrouter", "z-ai/glm-5.3-flash")).toBe(
      `${GENERATOR_CODE_VERSION}+openrouter:z-ai/glm-5.3-flash`,
    );
    expect(generatorVersionFor("bedrock", "zai.glm-4.7-flash")).toBe(
      `${GENERATOR_CODE_VERSION}+bedrock:zai.glm-4.7-flash`,
    );
  });

  it("gives different models different versions, so each misses the other's cache", () => {
    expect(generatorVersionFor("openrouter", "anthropic/claude-haiku-5.5")).not.toBe(
      generatorVersionFor("openrouter", "z-ai/glm-5.3-flash"),
    );
  });

  it("gives one model id on two providers two versions", () => {
    expect(generatorVersionFor("bedrock", "zai.glm-4.7-flash")).not.toBe(
      generatorVersionFor("openrouter", "zai.glm-4.7-flash"),
    );
  });

  it("names the code that shapes a Generation now", () => {
    // Moves with every change to a prompt, the structure logic or the refusal rules,
    // so the next Refresh regenerates every wiki the old code wrote.
    expect(GENERATOR_CODE_VERSION).toBe("2026-11-27.1");
  });

  it("refuses an empty model id", () => {
    expect(() => generatorVersionFor("openrouter", " ")).toThrow(/model id/);
  });
});

describe("generation job types", () => {
  // `satisfies` and expectTypeOf are checked by `pnpm typecheck`, not at run time:
  // this pins the shapes the workflow and its activities exchange (Interfaces).
  it("pin the shapes the workflow and its activities exchange", () => {
    const input = {
      orgId: "org_a",
      repoId: "11111111-1111-4111-8111-111111111111",
      trigger: "refresh",
      userId: "user_a",
    } satisfies GenerateWikiInput;
    const job = {
      ...input,
      repoFullName: "acme/widgets",
      revisionId: "22222222-2222-4222-8222-222222222222",
      revisionOrgId: null,
      claimant: "generate-wiki:org_a:repo/run-1",
      runId: "33333333-3333-4333-8333-333333333333",
      commitSha: "a".repeat(40),
      cloneUrl: "https://github.com/acme/widgets.git",
      installationId: null,
      model: { provider: "openrouter", modelId: "z-ai/glm-5.3-flash", keySource: "platform" },
      generatorVersion: generatorVersionFor("openrouter", "z-ai/glm-5.3-flash"),
      pageConcurrency: 4,
    } satisfies GenerationJob;

    expectTypeOf<RunTrigger>().toEqualTypeOf<"add" | "refresh" | "scheduled">();
    expectTypeOf<PreflightResult["kind"]>().toEqualTypeOf<"cache_hit" | "busy" | "generate">();
    expectTypeOf<OutlineSummary["pages"][number]["kind"]>().toEqualTypeOf<OutlinePageKind>();
    expectTypeOf<FailureInfo["detail"]>().toEqualTypeOf<string | null>();
    expectTypeOf<GenerateWikiResult["outcome"]>().toEqualTypeOf<
      "published" | "cache_hit" | "failed" | "busy"
    >();
    expect(job.generatorVersion).toBe(generatorVersionFor(job.model.provider, job.model.modelId));
  });
});
