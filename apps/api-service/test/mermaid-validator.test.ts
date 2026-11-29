import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ALLOWED_DIAGRAM_TYPES,
  createMermaidValidator,
  MermaidValidatorUnavailableError,
  type MermaidValidator,
} from "../src/generation/mermaid/validator.js";

const fixtureWorker = (name: string) => new URL(`./fixtures/${name}`, import.meta.url);

/**
 * Diagrams carrying the mistakes models make, each `<name>.mmd` beside an optional
 * `<name>.fixed.mmd` that corrects it. A name starts with its diagram's family, which fixes the
 * type the correction must parse as.
 */
const BROKEN_LIBRARY = new URL("./fixtures/mermaid/broken/", import.meta.url);
const FAMILY_TYPES: Readonly<Record<string, string>> = {
  flowchart: "flowchart-v2",
  sequence: "sequence",
  class: "classDiagram",
  state: "stateDiagram",
  er: "er",
};
const libraryFiles = readdirSync(BROKEN_LIBRARY)
  .filter((name) => name.endsWith(".mmd"))
  .sort();
const brokenFiles = libraryFiles.filter((name) => !name.endsWith(".fixed.mmd"));
const fixedFiles = libraryFiles.filter((name) => name.endsWith(".fixed.mmd"));

const familyOf = (name: string) => name.slice(0, name.indexOf("-"));

/** A library diagram as the fence finder hands it over: LF line endings, no final newline. */
function libraryDiagram(name: string): string {
  return readFileSync(new URL(name, BROKEN_LIBRARY), "utf8").replace(/\r\n?/g, "\n").trimEnd();
}

/**
 * A valid diagram that mermaid 12.1.0 takes 4–6 s to parse (measured), far past a 500 ms
 * timeout, while staying under the 50 000-character cap (it is ~31 000).
 */
function slowClassDiagram(): string {
  const lines = ["classDiagram"];
  for (let i = 0; i < 400; i++) {
    lines.push(
      `  class C${i} {`,
      `    +String field${i}`,
      `    +method${i}() void`,
      "  }",
      `  C${i} <|-- C${i + 1}`,
    );
  }
  return lines.join("\n");
}

/** Runs a fixture script in a child process under `node --import tsx`, as the dev worker runs. */
async function runUnderTsx(script: string): Promise<{ code: number | null; output: string }> {
  const child = spawn(process.execPath, ["--import", "tsx", script], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  // A worker left ref'd when idle keeps the child alive for ever: give up before the test does.
  const giveUp = setTimeout(() => child.kill("SIGKILL"), 60_000);
  // "close", not "exit": it fires once the child's output has been read to the end.
  const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
  clearTimeout(giveUp);
  return { code, output };
}

describe("createMermaidValidator", () => {
  // One validator for the whole file: starting jsdom + mermaid in a worker costs ~2 s.
  let validator: MermaidValidator;

  beforeAll(async () => {
    validator = await createMermaidValidator();
  }, 120_000);

  afterAll(async () => {
    await validator.close();
  });

  /** The error of a verdict that must be a rejection. */
  async function rejection(source: string): Promise<string> {
    const verdict = await validator.validate(source);
    if (verdict.ok) throw new Error(`expected a rejection, got a valid ${verdict.diagramType}`);
    return verdict.error;
  }

  it("never puts a window global on the main thread", () => {
    expect("window" in globalThis).toBe(false);
  });

  it.each([
    {
      name: "a labelled flowchart",
      source: "flowchart TD\n  A[Start] --> B",
      type: "flowchart-v2",
    },
    { name: "a graph", source: "graph LR\n  A[One] -->|calls| B[Two]", type: "flowchart-v2" },
    {
      name: "a sequence diagram",
      source: "sequenceDiagram\n  participant U as User\n  U->>API: GET /repos\n  API-->>U: 200 OK",
      type: "sequence",
    },
    {
      name: "a class diagram",
      source:
        "classDiagram\n  class Animal {\n    +String name\n    +speak() void\n  }\n  Animal <|-- Dog",
      type: "classDiagram",
    },
    {
      name: "a state diagram",
      source: "stateDiagram-v2\n  [*] --> Idle\n  Idle --> Running : start\n  Running --> [*]",
      type: "stateDiagram",
    },
    {
      name: "an ER diagram",
      source: "erDiagram\n  CUSTOMER ||--o{ ORDER : places\n  ORDER ||--|{ LINE_ITEM : contains",
      type: "er",
    },
  ])("accepts $name as $type", async ({ source, type }) => {
    await expect(validator.validate(source)).resolves.toEqual({ ok: true, diagramType: type });
  });

  it("allows exactly the five diagram types the pages may use", () => {
    expect([...ALLOWED_DIAGRAM_TYPES].sort()).toEqual([
      "classDiagram",
      "er",
      "flowchart-v2",
      "sequence",
      "stateDiagram",
    ]);
  });

  it("rejects a syntax error with mermaid's message", async () => {
    await expect(rejection("flowchart TD\n  A[oops --> B")).resolves.toMatch(
      /^Parse error on line \d+/,
    );
  });

  it("rejects a bare subgraph line, on which mermaid throws a TypeError", async () => {
    await expect(rejection("flowchart TD\n  A --> B\n  subgraph\n  end")).resolves.toMatch(
      /Cannot read properties of undefined/,
    );
  });

  it("rejects an unknown diagram type and an empty diagram", async () => {
    await expect(rejection("notADiagram\n  A --> B")).resolves.toMatch(/No diagram type detected/);
    await expect(rejection("")).resolves.toMatch(/No diagram type detected/);
  });

  it("rejects a diagram type outside the allow-list even though mermaid parses it", async () => {
    await expect(rejection('pie title Pets\n  "Dogs" : 386\n  "Cats" : 85')).resolves.toMatch(
      /"pie" is not allowed/,
    );
  });

  it("rejects a diagram longer than the renderer's 50 000-character limit", async () => {
    // Real nodes and no comments: the renderer measures the text after removing comments and
    // directives, so only content like this counts towards its limit. 1 200 nodes, no edges
    // (mermaid caps edges at 500), ~61 000 characters.
    const label = "Handles the request and returns a result"; // 40 characters
    const nodes = Array.from({ length: 1_200 }, (_, i) => `  N${i}["${label}"]`);

    await expect(rejection(["flowchart TD", ...nodes].join("\n"))).resolves.toMatch(
      /the limit is 50000/,
    );
  });

  it("counts comments towards the cap, more strictly than the renderer does", async () => {
    const commented = `flowchart TD\n  %% ${"x".repeat(50_000)}\n  A --> B`;

    await expect(rejection(commented)).resolves.toMatch(/the limit is 50000/);
  });

  it("answers concurrent requests with their own verdicts", async () => {
    const verdicts = await Promise.all([
      validator.validate("sequenceDiagram\n  A->>B: hi"),
      validator.validate("flowchart TD\n  A[oops --> B"),
      validator.validate("erDiagram\n  A ||--o{ B : has"),
    ]);

    expect(verdicts.map((v) => (v.ok ? v.diagramType : "invalid"))).toEqual([
      "sequence",
      "invalid",
      "er",
    ]);
  });

  describe("the library of broken model output (test/fixtures/mermaid/broken)", () => {
    it("pairs every correction with its broken diagram and names each file's family", () => {
      expect(brokenFiles.length).toBeGreaterThanOrEqual(18);
      for (const name of fixedFiles) {
        expect(brokenFiles).toContain(name.replace(/\.fixed\.mmd$/, ".mmd"));
      }
      for (const name of libraryFiles) {
        expect(Object.keys(FAMILY_TYPES)).toContain(familyOf(name));
      }
    });

    it.each(brokenFiles)("rejects %s with a parser error", async (name) => {
      // A syntax error inside a known diagram type: never an unknown type, the allow-list or
      // the size cap, which would pass for reasons the fixture is not about.
      await expect(rejection(libraryDiagram(name))).resolves.toMatch(
        /^(Parse|Lexical) error on line \d+/,
      );
    });

    it.each(fixedFiles)("accepts %s as its family's diagram type", async (name) => {
      await expect(validator.validate(libraryDiagram(name))).resolves.toEqual({
        ok: true,
        diagramType: FAMILY_TYPES[familyOf(name)],
      });
    });
  });
});

describe("createMermaidValidator — infrastructure failures", () => {
  it("fails only a request that outlives the timeout; the next gets a fresh worker", async () => {
    const validator = await createMermaidValidator({ timeoutMs: 500 });
    try {
      const started = Date.now();
      const slow = validator.validate(slowClassDiagram());
      // Queued behind the slow parse; its own 500 ms start only once it is sent.
      const queued = validator.validate("flowchart TD\n  A[Start] --> B");

      await expect(slow).rejects.toBeInstanceOf(MermaidValidatorUnavailableError);
      expect(Date.now() - started).toBeLessThan(4_000);
      await expect(queued).resolves.toEqual({ ok: true, diagramType: "flowchart-v2" });
    } finally {
      await validator.close();
    }
    await expect(validator.validate("flowchart TD\n  A[Start] --> B")).rejects.toBeInstanceOf(
      MermaidValidatorUnavailableError,
    );
  }, 120_000);

  it("refuses to start when the labelled canary fails, as it does without the DOM shim", async () => {
    await expect(
      createMermaidValidator({ workerUrl: fixtureWorker("mermaid-no-dom-worker.mjs") }),
    ).rejects.toBeInstanceOf(MermaidValidatorUnavailableError);
  }, 120_000);

  it("refuses to start when any allowed type fails its canary, as one that did not load", async () => {
    await expect(
      createMermaidValidator({ workerUrl: fixtureWorker("mermaid-no-sequence-worker.mjs") }),
    ).rejects.toThrow(/failed its sequence canary/);
  });

  it("refuses to start when the worker crashes", async () => {
    await expect(
      createMermaidValidator({ workerUrl: fixtureWorker("mermaid-crash-worker.mjs") }),
    ).rejects.toBeInstanceOf(MermaidValidatorUnavailableError);
  });

  it("gives the worker no environment variables", async () => {
    // This process has DATABASE_URL, MASTER_KEY and PLATFORM_LLM_API_KEY (test/setup-env.ts).
    const validator = await createMermaidValidator({
      workerUrl: fixtureWorker("mermaid-env-worker.mjs"),
    });
    try {
      const verdict = await validator.validate("anything");

      expect(verdict.ok ? verdict.diagramType : verdict.error).toMatch(
        /^Diagram type "env:" is not allowed/,
      );
    } finally {
      await validator.close();
    }
  });

  it("gives the worker none of this process's Node flags, such as tsx's loader", async () => {
    // Under tsx this process's execArgv holds `--import tsx`. Inherited, it would load tsx into a
    // thread that has no environment, where os.tmpdir() is "undefined\temp" on Windows, and tsx
    // would write its transform cache into an `undefined` directory under the working directory.
    const { code, output } = await runUnderTsx("test/fixtures/mermaid-worker-flags.ts");

    expect(code, output).toBe(0);
    expect(output).toContain('verdict: {"ok":false,"error":"Diagram type \\"flags:\\" is not');
  }, 90_000);

  it("lets a process that never calls close() exit by itself, after its answer", async () => {
    const { code, output } = await runUnderTsx("test/fixtures/mermaid-no-close.ts");

    // An unref'd worker with a request in flight lets the child exit early instead, with code 13
    // (unsettled top-level await) and no verdict.
    expect(code, output).toBe(0);
    expect(output).toContain('verdict: {"ok":true,"diagramType":"sequence"}');
  }, 90_000);
});
