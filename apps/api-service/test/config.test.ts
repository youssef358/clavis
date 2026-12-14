import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import {
  parseApiConfig,
  parseChatConfig,
  parseLlmAdminConfig,
  parseMigrateConfig,
  parseWorkerConfig,
  platformKeyLine,
  PROCESS_VARIABLES,
} from "../src/config.js";
import { REPO_ROOT } from "../src/paths.js";
import { DEFAULT_TOOL_LIMITS } from "../src/tools/repo-tools.js";

/** 32 recognisable bytes, and MASTER_KEY as `openssl rand -base64 32` would print them. */
const MASTER_KEY_BYTES = Buffer.alloc(32, 7);
const MASTER_KEY = MASTER_KEY_BYTES.toString("base64");

// The auth secrets are required (the config fails loudly without them), so
// every case that expects parseApiConfig to succeed must supply them.
const validEnv = {
  DATABASE_URL: "postgres://app_user:app_user@localhost:5432/clavis",
  TEMPORAL_ADDRESS: "localhost:7233",
  BETTER_AUTH_SECRET: "x".repeat(32),
  BETTER_AUTH_URL: "http://localhost:3000",
  GITHUB_CLIENT_ID: "gh-id",
  GITHUB_CLIENT_SECRET: "gh-secret",
  // The GitHub App credentials are required too, so every case that expects
  // parseApiConfig to succeed must supply them.
  GITHUB_APP_ID: "123456",
  GITHUB_APP_SLUG: "clavis-local",
  GITHUB_APP_PRIVATE_KEY_BASE64: Buffer.from(
    "-----BEGIN RSA PRIVATE KEY-----\nz\n-----END RSA PRIVATE KEY-----\n",
  ).toString("base64"),
  // The API seals the LLM keys Organizations save through it, with the
  // worker's key.
  MASTER_KEY,
};

/**
 * Everything the worker needs and not one API-only variable: no BETTER_AUTH_*,
 * no GITHUB_CLIENT_*, no GITHUB_APP_SLUG, no PORT.
 */
const validWorkerEnv = {
  DATABASE_URL: validEnv.DATABASE_URL,
  TEMPORAL_ADDRESS: validEnv.TEMPORAL_ADDRESS,
  GITHUB_APP_ID: validEnv.GITHUB_APP_ID,
  GITHUB_APP_PRIVATE_KEY_BASE64: validEnv.GITHUB_APP_PRIVATE_KEY_BASE64,
  PLATFORM_LLM_API_KEY: "sk-or-v1-test",
  MASTER_KEY,
};

/**
 * Everything the chat service needs and nothing it does not read: no
 * GITHUB_CLIENT_*, no GITHUB_APP_SLUG, no TEMPORAL_ADDRESS, no PORT.
 */
const validChatEnv = {
  DATABASE_URL: validEnv.DATABASE_URL,
  BETTER_AUTH_SECRET: validEnv.BETTER_AUTH_SECRET,
  BETTER_AUTH_URL: validEnv.BETTER_AUTH_URL,
  GITHUB_APP_ID: validEnv.GITHUB_APP_ID,
  GITHUB_APP_PRIVATE_KEY_BASE64: validEnv.GITHUB_APP_PRIVATE_KEY_BASE64,
  PLATFORM_LLM_API_KEY: "sk-or-v1-test",
  MASTER_KEY,
};

/** The variables one ZodError names, sorted; [] when `parse` succeeds. */
function rejected(parse: () => unknown): string[] {
  try {
    parse();
    return [];
  } catch (error) {
    if (!(error instanceof ZodError)) throw error;
    return error.issues.map((issue) => String(issue.path[0])).sort();
  }
}

/** The message `parse` throws with. */
function thrownMessage(parse: () => unknown): string {
  try {
    parse();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("expected the parse to throw");
}

describe("parseApiConfig", () => {
  it("parses a valid environment", () => {
    const config = parseApiConfig(validEnv);
    expect(config.databaseUrl).toBe(validEnv.DATABASE_URL);
    expect(config.temporalAddress).toBe("localhost:7233");
  });

  it("applies guardrail defaults (config-driven, loose in dev)", () => {
    const config = parseApiConfig(validEnv);
    expect(config.guardrails.maxRepoFiles).toBe(50_000);
    expect(config.guardrails.maxGenerationsPerOrgPerDay).toBe(100);
  });

  it("rejects a missing DATABASE_URL", () => {
    expect(() => parseApiConfig({ ...validEnv, DATABASE_URL: undefined })).toThrow();
  });

  it("falls back to guardrail defaults when env vars are empty strings", () => {
    const config = parseApiConfig({
      ...validEnv,
      GUARDRAIL_MAX_REPO_FILES: "",
      GUARDRAIL_MAX_GENERATIONS_PER_ORG_PER_DAY: "",
    });
    expect(config.guardrails.maxRepoFiles).toBe(50_000);
    expect(config.guardrails.maxGenerationsPerOrgPerDay).toBe(100);
  });

  it("reads PORT and each guardrail limit into its own field, in both processes", () => {
    const limits = {
      GUARDRAIL_MAX_REPO_FILES: "10",
      GUARDRAIL_MAX_REPO_SIZE_KB: "20",
      GUARDRAIL_MAX_GENERATIONS_PER_ORG_PER_DAY: "30",
      GUARDRAIL_MAX_PUBLIC_WIKIS_PER_ORG_PER_DAY: "4",
    };
    const expected = {
      maxRepoFiles: 10,
      maxRepoSizeKb: 20,
      maxGenerationsPerOrgPerDay: 30,
      maxPublicWikisPerOrgPerDay: 4,
    };
    const api = parseApiConfig({ ...validEnv, ...limits, PORT: "4000" });
    expect(api.port).toBe(4000);
    expect(api.guardrails).toEqual(expected);
    // The API checks the size when a repository is added; the worker checks
    // the quota and the checkout's size and file count. Both must read the
    // operator's limits, not the defaults.
    expect(parseWorkerConfig({ ...validWorkerEnv, ...limits }).guardrails).toEqual(expected);
  });

  it("reads the platform installation's id, and has none when it is unset or empty", () => {
    expect(parseApiConfig(validEnv).githubPlatformInstallationId).toBeNull();
    expect(
      parseApiConfig({ ...validEnv, GITHUB_APP_PLATFORM_INSTALLATION_ID: "" })
        .githubPlatformInstallationId,
    ).toBeNull();
    expect(
      parseApiConfig({ ...validEnv, GITHUB_APP_PLATFORM_INSTALLATION_ID: " 98765432 " })
        .githubPlatformInstallationId,
    ).toBe("98765432");
  });

  it("rejects a platform installation id that is not GitHub's numeric id", () => {
    for (const id of ["inst-1", "12a", "-5", "0"]) {
      expect(() =>
        parseApiConfig({ ...validEnv, GITHUB_APP_PLATFORM_INSTALLATION_ID: id }),
      ).toThrow(/GITHUB_APP_PLATFORM_INSTALLATION_ID/);
    }
  });
});

describe("parseApiConfig — auth secrets", () => {
  const base = validEnv;

  it("parses auth config", () => {
    const config = parseApiConfig(base);
    expect(config.auth.secret).toBe("x".repeat(32));
    expect(config.auth.baseUrl).toBe("http://localhost:3000");
    expect(config.auth.github.clientId).toBe("gh-id");
  });

  it("defaults PORT to 3001: the web-app serves 3000 and proxies /api/* here", () => {
    expect(parseApiConfig(validEnv).port).toBe(3001);
    expect(parseApiConfig({ ...validEnv, PORT: "" }).port).toBe(3001);
  });

  it("derives the public origin from BETTER_AUTH_URL, as a browser's Origin header spells it", () => {
    const originOf = (url: string) => parseApiConfig({ ...validEnv, BETTER_AUTH_URL: url });
    expect(originOf("http://localhost:3000").publicOrigin).toBe("http://localhost:3000");
    expect(originOf("http://localhost:3000/").publicOrigin).toBe("http://localhost:3000");
    expect(originOf("https://clavis.example/wiki/").publicOrigin).toBe("https://clavis.example");
    // A browser sends the scheme and host in lower case and leaves out the
    // scheme's default port; an exact comparison needs the same spelling.
    expect(originOf("HTTPS://Clavis.Example:443/").publicOrigin).toBe("https://clavis.example");
    // Better Auth keeps the URL as given: only the public origin is normalised.
    expect(originOf("https://clavis.example/wiki/").auth.baseUrl).toBe(
      "https://clavis.example/wiki/",
    );
  });

  it("rejects a BETTER_AUTH_URL that is not http(s), whose origin would be the string null", () => {
    // new URL("localhost:3000").origin is "null", and a sandboxed iframe sends
    // `Origin: null`: the CSRF check would then let any page's forms through.
    for (const url of ["localhost:3000", "mailto:ops@clavis.example", "file:///srv/clavis"]) {
      expect(rejected(() => parseApiConfig({ ...validEnv, BETTER_AUTH_URL: url }))).toEqual([
        "BETTER_AUTH_URL",
      ]);
    }
  });

  it("rejects a missing BETTER_AUTH_SECRET", () => {
    expect(() => parseApiConfig({ ...base, BETTER_AUTH_SECRET: undefined })).toThrow();
  });

  it("rejects a short BETTER_AUTH_SECRET", () => {
    expect(() => parseApiConfig({ ...base, BETTER_AUTH_SECRET: "too-short" })).toThrow();
  });
});

describe("parseApiConfig — github app", () => {
  const base = validEnv;

  it("decodes the private key from base64", () => {
    const config = parseApiConfig(base);
    expect(config.githubApp.appId).toBe("123456");
    expect(config.githubInstall.slug).toBe("clavis-local");
    expect(config.githubApp.privateKey).toContain("BEGIN RSA PRIVATE KEY");
  });

  it("rejects a private key that is not base64-encoded PEM", () => {
    expect(() =>
      parseApiConfig({
        ...base,
        GITHUB_APP_PRIVATE_KEY_BASE64: Buffer.from("nope").toString("base64"),
      }),
    ).toThrow(/PEM/);
  });

  it("defaults the repo cache dir and size guardrail", () => {
    // The repo cache is the worker's alone; the API keeps the size Guardrail,
    // which it checks when a repository is added.
    expect(parseWorkerConfig(validWorkerEnv).repoCache.rootDir).toMatch(/repos$/);
    expect(parseApiConfig(base).guardrails.maxRepoSizeKb).toBe(2_000_000);
  });
});

describe("one config per process", () => {
  it("parseApiConfig still requires the auth secrets", () => {
    for (const name of [
      "BETTER_AUTH_SECRET",
      "BETTER_AUTH_URL",
      "GITHUB_CLIENT_ID",
      "GITHUB_CLIENT_SECRET",
      "GITHUB_APP_SLUG",
    ]) {
      expect(rejected(() => parseApiConfig({ ...validEnv, [name]: undefined }))).toEqual([name]);
    }
  });

  it("parseApiConfig requires MASTER_KEY and decodes it exactly as the worker does", () => {
    // The API seals the keys Organizations save; the worker opens them. Two
    // readings of one variable must agree byte for byte.
    expect(parseApiConfig(validEnv).masterKey).toEqual(MASTER_KEY_BYTES);
    expect(parseApiConfig(validEnv).masterKey).toEqual(
      parseWorkerConfig(validWorkerEnv).llm.masterKey,
    );
    expect(thrownMessage(() => parseApiConfig({ ...validEnv, MASTER_KEY: undefined }))).toMatch(
      /MASTER_KEY is required: generate one with `openssl rand -base64 32`/,
    );
    for (const key of ["", "not-a-key", MASTER_KEY.replace(/=$/, "")]) {
      const message = thrownMessage(() => parseApiConfig({ ...validEnv, MASTER_KEY: key }));
      expect(message).toMatch(/MASTER_KEY must be base64 that decodes to exactly 32 bytes/);
      if (key) expect(message).not.toContain(key);
    }
  });

  it("parseApiConfig needs none of the worker's model, cache or generation variables", () => {
    // validEnv has no PLATFORM_LLM_API_KEY; invalid values are ignored too,
    // because the API never reads them.
    expect(rejected(() => parseApiConfig(validEnv))).toEqual([]);
    const config = parseApiConfig({
      ...validEnv,
      PLATFORM_LLM_PROVIDER: "anthropic",
      REPO_CACHE_MAX_BYTES: "x",
      GENERATION_MAX_PAGES: "1",
    });
    expect(config).not.toHaveProperty("llm");
    expect(config).not.toHaveProperty("repoCache");
    expect(config).not.toHaveProperty("generation");
  });

  it("parseWorkerConfig succeeds with no BETTER_AUTH_*, GITHUB_CLIENT_*, GITHUB_APP_SLUG or PORT", () => {
    const config = parseWorkerConfig(validWorkerEnv);
    expect(config.databaseUrl).toBe(validEnv.DATABASE_URL);
    expect(config.temporalAddress).toBe("localhost:7233");
    expect(config.githubApp.appId).toBe("123456");
    expect(config.githubApp.privateKey).toContain("BEGIN RSA PRIVATE KEY");
    expect(config).not.toHaveProperty("auth");
    expect(config).not.toHaveProperty("port");
    expect(config).not.toHaveProperty("githubInstall");
    // Present but blank or malformed, as a developer's .env or a test may
    // leave them, they are still none of the worker's business.
    expect(
      rejected(() =>
        parseWorkerConfig({
          ...validWorkerEnv,
          BETTER_AUTH_SECRET: "",
          BETTER_AUTH_URL: "not a url",
          GITHUB_CLIENT_ID: "",
          GITHUB_CLIENT_SECRET: "",
          GITHUB_APP_SLUG: "",
          PORT: "not a port",
        }),
      ),
    ).toEqual([]);
  });

  it("parseWorkerConfig requires PLATFORM_LLM_API_KEY and MASTER_KEY", () => {
    expect(
      rejected(() => parseWorkerConfig({ ...validWorkerEnv, PLATFORM_LLM_API_KEY: undefined })),
    ).toEqual(["PLATFORM_LLM_API_KEY"]);
    expect(
      rejected(() => parseWorkerConfig({ ...validWorkerEnv, PLATFORM_LLM_API_KEY: "" })),
    ).toEqual(["PLATFORM_LLM_API_KEY"]);
    expect(
      thrownMessage(() => parseWorkerConfig({ ...validWorkerEnv, MASTER_KEY: undefined })),
    ).toMatch(/MASTER_KEY is required: generate one with `openssl rand -base64 32`/);
  });

  it("names every missing variable of a process in one error", () => {
    expect(rejected(() => parseWorkerConfig({}))).toEqual([
      "DATABASE_URL",
      "GITHUB_APP_ID",
      "GITHUB_APP_PRIVATE_KEY_BASE64",
      "MASTER_KEY",
      "PLATFORM_LLM_API_KEY",
      "TEMPORAL_ADDRESS",
    ]);
    expect(rejected(() => parseApiConfig({}))).toEqual([
      "BETTER_AUTH_SECRET",
      "BETTER_AUTH_URL",
      "DATABASE_URL",
      "GITHUB_APP_ID",
      "GITHUB_APP_PRIVATE_KEY_BASE64",
      "GITHUB_APP_SLUG",
      "GITHUB_CLIENT_ID",
      "GITHUB_CLIENT_SECRET",
      "MASTER_KEY",
      "TEMPORAL_ADDRESS",
    ]);
  });
});

describe("parseWorkerConfig", () => {
  it("decodes MASTER_KEY to its 32 bytes", () => {
    expect(parseWorkerConfig(validWorkerEnv).llm.masterKey).toEqual(MASTER_KEY_BYTES);
  });

  it("rejects a MASTER_KEY that is not 32 bytes", () => {
    for (const key of [
      "",
      Buffer.alloc(16, 7).toString("base64"),
      Buffer.alloc(33, 7).toString("base64"),
      // 32 bytes, but not as `openssl rand -base64 32` prints them
      MASTER_KEY.replace(/=$/, ""),
      Buffer.alloc(32, 255).toString("base64url"),
      "a passphrase rather than a key",
    ]) {
      const message = thrownMessage(() =>
        parseWorkerConfig({ ...validWorkerEnv, MASTER_KEY: key }),
      );
      expect(message).toMatch(/MASTER_KEY must be base64 that decodes to exactly 32 bytes/);
      expect(message).toMatch(/openssl rand -base64 32/);
    }
  });

  it("rejects a GitHub App key that is not base64-encoded PEM", () => {
    expect(() =>
      parseWorkerConfig({
        ...validWorkerEnv,
        GITHUB_APP_PRIVATE_KEY_BASE64: Buffer.from("nope").toString("base64"),
      }),
    ).toThrow(/PEM/);
  });

  it("never repeats a secret's value in its error", () => {
    const secrets = {
      MASTER_KEY: "my-master-passphrase-not-base64",
      GITHUB_APP_PRIVATE_KEY_BASE64: Buffer.from("secret material, not a PEM").toString("base64"),
    };
    const message = thrownMessage(() => parseWorkerConfig({ ...validWorkerEnv, ...secrets }));
    expect(message).toMatch(/MASTER_KEY/);
    expect(message).toMatch(/PEM/);
    for (const value of Object.values(secrets)) expect(message).not.toContain(value);
    expect(message).not.toContain("secret material");
    const apiMessage = thrownMessage(() =>
      parseApiConfig({ ...validEnv, BETTER_AUTH_SECRET: "short-but-secret" }),
    );
    expect(apiMessage).toMatch(/BETTER_AUTH_SECRET must be at least 32 characters/);
    expect(apiMessage).not.toContain("short-but-secret");
  });

  it("resolves a relative REPO_CACHE_DIR against the repo root", () => {
    // The monorepo root, wherever the process was started from.
    expect(existsSync(join(REPO_ROOT, "pnpm-workspace.yaml"))).toBe(true);
    expect(parseWorkerConfig(validWorkerEnv).repoCache.rootDir).toBe(
      join(REPO_ROOT, ".cache", "repos"),
    );
    const config = parseWorkerConfig({ ...validWorkerEnv, REPO_CACHE_DIR: "./var/checkouts" });
    expect(config.repoCache.rootDir).toBe(join(REPO_ROOT, "var", "checkouts"));
    expect(isAbsolute(config.repoCache.rootDir)).toBe(true);
  });

  it("keeps an absolute REPO_CACHE_DIR", () => {
    const absolute = resolve(tmpdir(), "clavis-repo-cache");
    expect(
      parseWorkerConfig({ ...validWorkerEnv, REPO_CACHE_DIR: absolute }).repoCache.rootDir,
    ).toBe(absolute);
  });

  it("applies the generation and cache defaults", () => {
    const expected = {
      repoCache: {
        rootDir: join(REPO_ROOT, ".cache", "repos"),
        maxBytes: 21_474_836_480,
        minIdleMs: 60 * 60_000,
        maxIdleMs: 7 * 24 * 60 * 60_000,
        sweepIntervalMs: 3_600_000,
      },
      generation: {
        maxPages: 20,
        pageConcurrency: 4,
        pageMaxSteps: 24,
        pageMaxPromptTokens: 64_000,
      },
      guardrails: {
        maxRepoFiles: 50_000,
        maxRepoSizeKb: 2_000_000,
        maxGenerationsPerOrgPerDay: 100,
        maxPublicWikisPerOrgPerDay: 3,
      },
      platformModel: "qwen/qwen3-235b-a22b-2507",
    };
    const blank = Object.fromEntries(
      [
        "REPO_CACHE_DIR",
        "REPO_CACHE_MAX_BYTES",
        "REPO_CACHE_MIN_IDLE_MINUTES",
        "REPO_CACHE_MAX_IDLE_DAYS",
        "GENERATION_MAX_PAGES",
        "GENERATION_PAGE_CONCURRENCY",
        "GENERATION_PAGE_MAX_STEPS",
        "GENERATION_PAGE_MAX_PROMPT_TOKENS",
        "GUARDRAIL_MAX_REPO_FILES",
        "GUARDRAIL_MAX_REPO_SIZE_KB",
        "GUARDRAIL_MAX_GENERATIONS_PER_ORG_PER_DAY",
        "GUARDRAIL_MAX_PUBLIC_WIKIS_PER_ORG_PER_DAY",
        "PLATFORM_LLM_MODEL",
      ].map((name) => [name, ""]),
    );
    // Unset, and set but empty (`NAME=` in .env), both mean the default.
    for (const env of [validWorkerEnv, { ...validWorkerEnv, ...blank }]) {
      const config = parseWorkerConfig(env);
      expect({
        repoCache: config.repoCache,
        generation: config.generation,
        guardrails: config.guardrails,
        platformModel: config.llm.platform.model,
      }).toEqual(expected);
    }
  });

  it("reads each cache, generation and model variable into its own field", () => {
    const config = parseWorkerConfig({
      ...validWorkerEnv,
      REPO_CACHE_MAX_BYTES: "1000",
      REPO_CACHE_MIN_IDLE_MINUTES: "25",
      REPO_CACHE_MAX_IDLE_DAYS: "2",
      GENERATION_MAX_PAGES: "7",
      GENERATION_PAGE_CONCURRENCY: "3",
      GENERATION_PAGE_MAX_STEPS: "11",
      GENERATION_PAGE_MAX_PROMPT_TOKENS: "50000",
      PLATFORM_LLM_MODEL: "anthropic/claude-haiku-5.5",
      PLATFORM_LLM_INPUT_USD_PER_MTOK: "1",
      PLATFORM_LLM_OUTPUT_USD_PER_MTOK: "5",
    });
    expect(config.repoCache).toMatchObject({
      maxBytes: 1000,
      minIdleMs: 25 * 60_000,
      maxIdleMs: 2 * 24 * 60 * 60_000,
    });
    expect(config.generation).toEqual({
      maxPages: 7,
      pageConcurrency: 3,
      pageMaxSteps: 11,
      pageMaxPromptTokens: 50_000,
    });
    expect(config.llm.platform).toEqual({
      provider: "openrouter",
      model: "anthropic/claude-haiku-5.5",
      apiKey: "sk-or-v1-test",
    });
    expect(config.llm.platformSpend.price).toEqual({ inputUsdPerMtok: 1, outputUsdPerMtok: 5 });
  });

  it("rejects a GENERATION_MAX_PAGES with no room for the overview and architecture pages", () => {
    expect(
      rejected(() => parseWorkerConfig({ ...validWorkerEnv, GENERATION_MAX_PAGES: "1" })),
    ).toEqual(["GENERATION_MAX_PAGES"]);
    expect(
      parseWorkerConfig({ ...validWorkerEnv, GENERATION_MAX_PAGES: "2" }).generation.maxPages,
    ).toBe(2);
  });

  it("rejects a REPO_CACHE_MIN_IDLE_MINUTES that a page activity could outlast", () => {
    // The idle guard is all that keeps eviction off a checkout a page is still
    // reading, and a page activity runs for up to 15 minutes.
    for (const minutes of ["0", "1", "15", "19"]) {
      const env = { ...validWorkerEnv, REPO_CACHE_MIN_IDLE_MINUTES: minutes };
      expect(rejected(() => parseWorkerConfig(env))).toEqual(["REPO_CACHE_MIN_IDLE_MINUTES"]);
      expect(thrownMessage(() => parseWorkerConfig(env))).toMatch(
        /REPO_CACHE_MIN_IDLE_MINUTES must be at least 20: .*15 minutes/,
      );
    }
    expect(
      parseWorkerConfig({ ...validWorkerEnv, REPO_CACHE_MIN_IDLE_MINUTES: "20" }).repoCache
        .minIdleMs,
    ).toBe(20 * 60_000);
  });
});

describe("parseWorkerConfig — the Platform Key's provider", () => {
  /** Clavis's key on Bedrock, as production runs it: no OpenRouter key at all. */
  const bedrockEnv = {
    ...validWorkerEnv,
    PLATFORM_LLM_API_KEY: undefined,
    PLATFORM_LLM_PROVIDER: "bedrock",
    BEDROCK_API_KEY: "bedrock-api-key-test",
    BEDROCK_REGION: "eu-north-1",
  };

  it("defaults to OpenRouter and ignores the Bedrock variables", () => {
    const blank = { PLATFORM_LLM_PROVIDER: "", BEDROCK_API_KEY: "", BEDROCK_REGION: "" };
    for (const env of [validWorkerEnv, { ...validWorkerEnv, ...blank }]) {
      expect(parseWorkerConfig(env).llm.platform).toEqual({
        provider: "openrouter",
        model: "qwen/qwen3-235b-a22b-2507",
        apiKey: "sk-or-v1-test",
      });
    }
  });

  it("reads the Bedrock key, Region and model when PLATFORM_LLM_PROVIDER=bedrock", () => {
    expect(parseWorkerConfig(bedrockEnv).llm.platform).toEqual({
      provider: "bedrock",
      // The production model, so dev runs what production runs.
      model: "qwen.qwen3-235b-a22b-2507-v1:0",
      apiKey: "bedrock-api-key-test",
      region: "eu-north-1",
    });
    const chosen = {
      ...bedrockEnv,
      PLATFORM_LLM_MODEL: "zai.glm-4.7-flash",
      PLATFORM_LLM_INPUT_USD_PER_MTOK: "0.07",
      PLATFORM_LLM_OUTPUT_USD_PER_MTOK: "0.4",
    };
    expect(parseWorkerConfig(chosen).llm.platform.model).toBe("zai.glm-4.7-flash");
  });

  it("requires the Bedrock key and Region with bedrock, and no longer the OpenRouter key", () => {
    expect(rejected(() => parseWorkerConfig(bedrockEnv))).toEqual([]);
    expect(
      rejected(() =>
        parseWorkerConfig({ ...bedrockEnv, BEDROCK_API_KEY: undefined, BEDROCK_REGION: "" }),
      ),
    ).toEqual(["BEDROCK_API_KEY", "BEDROCK_REGION"]);
  });

  it("names an unknown provider together with every other problem", () => {
    expect(
      rejected(() =>
        parseWorkerConfig({
          ...validWorkerEnv,
          PLATFORM_LLM_PROVIDER: "anthropic",
          DATABASE_URL: undefined,
        }),
      ),
    ).toEqual(["DATABASE_URL", "PLATFORM_LLM_PROVIDER"]);
  });

  it("never repeats the Bedrock key in its error", () => {
    const message = thrownMessage(() =>
      parseWorkerConfig({ ...bedrockEnv, BEDROCK_REGION: undefined }),
    );
    expect(message).toMatch(/BEDROCK_REGION/);
    expect(message).not.toContain("bedrock-api-key-test");
  });

  it("names the provider, Region and model at start-up, never the key", () => {
    const bedrockLine = platformKeyLine(parseWorkerConfig(bedrockEnv).llm.platform);
    expect(bedrockLine).toBe(
      "Clavis's key on Amazon Bedrock (eu-north-1, qwen.qwen3-235b-a22b-2507-v1:0)",
    );
    expect(bedrockLine).not.toContain("bedrock-api-key-test");
    const openRouterLine = platformKeyLine(parseWorkerConfig(validWorkerEnv).llm.platform);
    expect(openRouterLine).toBe("Clavis's key on OpenRouter (qwen/qwen3-235b-a22b-2507)");
    expect(openRouterLine).not.toContain("sk-or-v1-test");
  });

  it("accepts any AWS Region's code as BEDROCK_REGION", () => {
    for (const region of ["eu-north-1", "us-east-1", "ap-southeast-2", "us-gov-west-1"]) {
      expect(parseWorkerConfig({ ...bedrockEnv, BEDROCK_REGION: region }).llm.platform).toEqual(
        expect.objectContaining({ region }),
      );
    }
  });

  it("refuses a BEDROCK_REGION that is not a Region's code, at start-up", () => {
    // A long-term key works only in its own Region, and a mistyped Region fails at the first
    // model call, which in a Generation comes after the clone.
    for (const region of ["stockholm", "eu-north1", "EU-NORTH-1", " eu-north-1", "eu-north-1a"]) {
      const env = { ...bedrockEnv, BEDROCK_REGION: region };
      expect(rejected(() => parseWorkerConfig(env))).toEqual(["BEDROCK_REGION"]);
      expect(thrownMessage(() => parseWorkerConfig(env))).toMatch(
        /BEDROCK_REGION must be an AWS Region's code, such as eu-north-1/,
      );
    }
  });

  it("refuses a BEDROCK_API_KEY pasted with quotes or whitespace, never repeating it", () => {
    for (const key of [
      '"ABSKsecret"',
      "'ABSKsecret'",
      "ABSKsecret\n",
      " ABSKsecret",
      "ABSK secret",
    ]) {
      const env = { ...bedrockEnv, BEDROCK_API_KEY: key };
      expect(rejected(() => parseWorkerConfig(env))).toEqual(["BEDROCK_API_KEY"]);
      const message = thrownMessage(() => parseWorkerConfig(env));
      expect(message).toMatch(/BEDROCK_API_KEY holds quotes or whitespace/);
      expect(message).not.toContain("secret");
    }
  });
});

describe("parseChatConfig", () => {
  it("succeeds with no GITHUB_CLIENT_*, GITHUB_APP_SLUG, TEMPORAL_ADDRESS or PORT", () => {
    const config = parseChatConfig(validChatEnv);
    expect(config.databaseUrl).toBe(validEnv.DATABASE_URL);
    expect(config.githubApp.appId).toBe("123456");
    expect(config.githubApp.privateKey).toContain("BEGIN RSA PRIVATE KEY");
    expect(config).not.toHaveProperty("auth");
    expect(config).not.toHaveProperty("temporalAddress");
    expect(config).not.toHaveProperty("githubInstall");
    expect(config).not.toHaveProperty("generation");
    // Present but blank or malformed, as a shared .env leaves them, they are
    // still none of the chat service's business.
    expect(
      rejected(() =>
        parseChatConfig({
          ...validChatEnv,
          GITHUB_CLIENT_ID: "",
          GITHUB_CLIENT_SECRET: "",
          GITHUB_APP_SLUG: "",
          TEMPORAL_ADDRESS: "",
          PORT: "not a port",
          GENERATION_MAX_PAGES: "1",
          GUARDRAIL_MAX_REPO_FILES: "many",
        }),
      ),
    ).toEqual([]);
  });

  it("names every missing variable in one error", () => {
    expect(rejected(() => parseChatConfig({}))).toEqual([
      "BETTER_AUTH_SECRET",
      "BETTER_AUTH_URL",
      "DATABASE_URL",
      "GITHUB_APP_ID",
      "GITHUB_APP_PRIVATE_KEY_BASE64",
      "MASTER_KEY",
      "PLATFORM_LLM_API_KEY",
    ]);
  });

  it("reads the session, the public origin, MASTER_KEY and the cache exactly as the other processes", () => {
    // The session reader verifies cookies the API signed, the service opens
    // keys the API sealed, and it shares the worker's checkouts: each pair of
    // readings must agree.
    const chat = parseChatConfig(validChatEnv);
    const api = parseApiConfig(validEnv);
    const worker = parseWorkerConfig(validWorkerEnv);
    expect(chat.session).toEqual({ secret: api.auth.secret, baseUrl: api.auth.baseUrl });
    expect(chat.publicOrigin).toBe(api.publicOrigin);
    expect(chat.llm.masterKey).toEqual(MASTER_KEY_BYTES);
    expect(chat.llm.masterKey).toEqual(worker.llm.masterKey);
    expect(chat.repoCache).toEqual(worker.repoCache);
    const spelled = parseChatConfig({
      ...validChatEnv,
      BETTER_AUTH_URL: "HTTPS://Clavis.Example:443/",
    });
    expect(spelled.publicOrigin).toBe("https://clavis.example");
    expect(spelled.session.baseUrl).toBe("HTTPS://Clavis.Example:443/");
  });

  it("refuses the session variables the API refuses, without repeating a secret", () => {
    expect(
      rejected(() => parseChatConfig({ ...validChatEnv, BETTER_AUTH_URL: "localhost:3000" })),
    ).toEqual(["BETTER_AUTH_URL"]);
    const secrets = {
      BETTER_AUTH_SECRET: "short-but-secret",
      MASTER_KEY: "my-master-passphrase-not-base64",
    };
    const message = thrownMessage(() => parseChatConfig({ ...validChatEnv, ...secrets }));
    expect(message).toMatch(/BETTER_AUTH_SECRET must be at least 32 characters/);
    expect(message).toMatch(/MASTER_KEY must be base64 that decodes to exactly 32 bytes/);
    for (const value of Object.values(secrets)) expect(message).not.toContain(value);
  });

  it("applies the chat defaults, unset or empty", () => {
    const expected = {
      port: 3002,
      guardrails: { maxChatQuestionsPerOrgPerDay: 200 },
      chat: {
        maxSteps: 10,
        maxPromptTokens: 48_000,
        historyMessages: 12,
        answerTimeoutMs: 180_000,
        checkoutWaitMs: 30_000,
        maxOutputTokens: 8_192,
        maxReadingOutputTokens: 4_096,
        answerStallMs: 30_000,
        maxReadBytes: 72_000,
      },
      platform: {
        provider: "openrouter",
        model: "qwen/qwen3-235b-a22b-2507",
        apiKey: "sk-or-v1-test",
      },
    };
    const blank = Object.fromEntries(
      [
        "CHAT_PORT",
        "GUARDRAIL_MAX_CHAT_QUESTIONS_PER_ORG_PER_DAY",
        "CHAT_MAX_STEPS",
        "CHAT_MAX_PROMPT_TOKENS",
        "CHAT_HISTORY_MESSAGES",
        "CHAT_ANSWER_TIMEOUT_SECONDS",
        "CHAT_CHECKOUT_WAIT_SECONDS",
        "CHAT_MAX_OUTPUT_TOKENS",
        "CHAT_MAX_READING_OUTPUT_TOKENS",
        "CHAT_ANSWER_STALL_SECONDS",
        "CHAT_MAX_READ_BYTES",
        "PLATFORM_LLM_PROVIDER",
        "PLATFORM_LLM_MODEL",
      ].map((name) => [name, ""]),
    );
    for (const env of [validChatEnv, { ...validChatEnv, ...blank }]) {
      const config = parseChatConfig(env);
      expect({
        port: config.port,
        guardrails: config.guardrails,
        chat: config.chat,
        platform: config.llm.platform,
      }).toEqual(expected);
    }
  });

  it("reads each chat variable into its own field", () => {
    const config = parseChatConfig({
      ...validChatEnv,
      CHAT_PORT: "4002",
      GUARDRAIL_MAX_CHAT_QUESTIONS_PER_ORG_PER_DAY: "25",
      CHAT_MAX_STEPS: "6",
      CHAT_MAX_PROMPT_TOKENS: "32000",
      CHAT_HISTORY_MESSAGES: "4",
      CHAT_ANSWER_TIMEOUT_SECONDS: "90",
      CHAT_CHECKOUT_WAIT_SECONDS: "12",
      CHAT_MAX_OUTPUT_TOKENS: "4096",
      CHAT_MAX_READING_OUTPUT_TOKENS: "2048",
      CHAT_ANSWER_STALL_SECONDS: "45",
      CHAT_MAX_READ_BYTES: "48000",
      PLATFORM_LLM_MODEL: "anthropic/claude-haiku-5.5",
      PLATFORM_LLM_INPUT_USD_PER_MTOK: "1",
      PLATFORM_LLM_OUTPUT_USD_PER_MTOK: "5",
      REPO_CACHE_MIN_IDLE_MINUTES: "25",
    });
    expect(config.port).toBe(4002);
    expect(config.guardrails).toEqual({ maxChatQuestionsPerOrgPerDay: 25 });
    expect(config.chat).toEqual({
      maxSteps: 6,
      maxPromptTokens: 32_000,
      historyMessages: 4,
      answerTimeoutMs: 90_000,
      checkoutWaitMs: 12_000,
      maxOutputTokens: 4_096,
      maxReadingOutputTokens: 2_048,
      answerStallMs: 45_000,
      maxReadBytes: 48_000,
    });
    expect(config.llm.platform.model).toBe("anthropic/claude-haiku-5.5");
    expect(config.repoCache.minIdleMs).toBe(25 * 60_000);
  });

  it.each<[string, string[], string[]]>([
    // The last step may not call tools: below 2, nothing could be read first.
    ["CHAT_MAX_STEPS", ["0", "1", "2.5", "many"], ["2", "40"]],
    ["CHAT_MAX_PROMPT_TOKENS", ["0", "-1"], ["1", "200000"]],
    ["CHAT_HISTORY_MESSAGES", ["-1", "1.5"], ["0", "100"]],
    // At most 10 minutes: below the cache's idle floor of 20.
    ["CHAT_ANSWER_TIMEOUT_SECONDS", ["0", "9", "601"], ["10", "600"]],
    // At most 45 seconds: within the proxy's 60-second idle timeout.
    ["CHAT_CHECKOUT_WAIT_SECONDS", ["0", "46", "60"], ["1", "45"]],
    // Within what models write; OpenRouter refuses to route past a model's limit.
    ["CHAT_MAX_OUTPUT_TOKENS", ["0", "1023", "32769", "lots"], ["1024", "32768"]],
    // The same range: a step that may read may also answer, of the model's own accord.
    ["CHAT_MAX_READING_OUTPUT_TOKENS", ["0", "1023", "32769", "lots"], ["1024", "32768"]],
    // At least 10 seconds, over four times the longest pause measured inside an answer call
    // (2.4 seconds, while it named its sources); at most the longest time budget.
    ["CHAT_ANSWER_STALL_SECONDS", ["0", "9", "601", "soon"], ["10", "600"]],
    // At least one whole read_file call (24,000 bytes).
    ["CHAT_MAX_READ_BYTES", ["0", "23999", "1000001"], ["24000", "1000000"]],
    ["CHAT_PORT", ["0", "port"], ["1", "65535"]],
    ["GUARDRAIL_MAX_CHAT_QUESTIONS_PER_ORG_PER_DAY", ["0", "-3", "lots"], ["1", "10000"]],
  ])("bounds %s", (name, refused, accepted) => {
    for (const value of refused) {
      expect(rejected(() => parseChatConfig({ ...validChatEnv, [name]: value }))).toEqual([name]);
    }
    for (const value of accepted) {
      expect(rejected(() => parseChatConfig({ ...validChatEnv, [name]: value }))).toEqual([]);
    }
  });

  it("floors CHAT_MAX_READ_BYTES at one whole read_file call", () => {
    const whole = DEFAULT_TOOL_LIMITS.maxReadBytes;
    const rejects = (value: number) =>
      rejected(() => parseChatConfig({ ...validChatEnv, CHAT_MAX_READ_BYTES: String(value) }));
    expect(rejects(whole - 1)).toEqual(["CHAT_MAX_READ_BYTES"]);
    expect(rejects(whole)).toEqual([]);
  });

  it("leaves the API and the worker blind to the chat service's variables", () => {
    const chatOnly = {
      CHAT_PORT: "port",
      GUARDRAIL_MAX_CHAT_QUESTIONS_PER_ORG_PER_DAY: "0",
      CHAT_MAX_STEPS: "1",
      CHAT_MAX_PROMPT_TOKENS: "0",
      CHAT_HISTORY_MESSAGES: "-1",
      CHAT_ANSWER_TIMEOUT_SECONDS: "1",
      CHAT_CHECKOUT_WAIT_SECONDS: "99",
      CHAT_MAX_OUTPUT_TOKENS: "1",
      CHAT_MAX_READING_OUTPUT_TOKENS: "1",
      CHAT_ANSWER_STALL_SECONDS: "1",
      CHAT_MAX_READ_BYTES: "1",
    };
    expect(rejected(() => parseApiConfig({ ...validEnv, ...chatOnly }))).toEqual([]);
    expect(rejected(() => parseWorkerConfig({ ...validWorkerEnv, ...chatOnly }))).toEqual([]);
  });
});

describe("parseChatConfig — the Platform Key's provider", () => {
  /** Clavis's key on Bedrock, as the worker's: no OpenRouter key at all. */
  const bedrock = {
    PLATFORM_LLM_API_KEY: undefined,
    PLATFORM_LLM_PROVIDER: "bedrock",
    BEDROCK_API_KEY: "bedrock-api-key-test",
    BEDROCK_REGION: "eu-north-1",
  };

  it("reads the Bedrock key, Region and model exactly as the worker does", () => {
    const platform = parseChatConfig({ ...validChatEnv, ...bedrock }).llm.platform;
    expect(platform).toEqual({
      provider: "bedrock",
      model: "qwen.qwen3-235b-a22b-2507-v1:0",
      apiKey: "bedrock-api-key-test",
      region: "eu-north-1",
    });
    expect(platform).toEqual(parseWorkerConfig({ ...validWorkerEnv, ...bedrock }).llm.platform);
  });

  it("requires the Bedrock key and Region with bedrock, and no longer the OpenRouter key", () => {
    expect(rejected(() => parseChatConfig({ ...validChatEnv, ...bedrock }))).toEqual([]);
    expect(
      rejected(() =>
        parseChatConfig({
          ...validChatEnv,
          ...bedrock,
          BEDROCK_API_KEY: undefined,
          BEDROCK_REGION: "",
        }),
      ),
    ).toEqual(["BEDROCK_API_KEY", "BEDROCK_REGION"]);
  });

  it("names an unknown provider together with every other problem", () => {
    expect(
      rejected(() =>
        parseChatConfig({
          ...validChatEnv,
          PLATFORM_LLM_PROVIDER: "anthropic",
          DATABASE_URL: undefined,
        }),
      ),
    ).toEqual(["DATABASE_URL", "PLATFORM_LLM_PROVIDER"]);
  });

  it("never repeats the Bedrock key in its error", () => {
    const message = thrownMessage(() =>
      parseChatConfig({ ...validChatEnv, ...bedrock, BEDROCK_REGION: undefined }),
    );
    expect(message).toMatch(/BEDROCK_REGION/);
    expect(message).not.toContain("bedrock-api-key-test");
  });

  it("checks the Region and the key as the worker does", () => {
    expect(
      rejected(() =>
        parseChatConfig({
          ...validChatEnv,
          ...bedrock,
          BEDROCK_API_KEY: '"bedrock-api-key-test"',
          BEDROCK_REGION: "stockholm",
        }),
      ),
    ).toEqual(["BEDROCK_API_KEY", "BEDROCK_REGION"]);
  });
});

describe("the price of Clavis's key and its daily limits", () => {
  const bedrock = {
    PLATFORM_LLM_API_KEY: undefined,
    PLATFORM_LLM_PROVIDER: "bedrock",
    BEDROCK_API_KEY: "bedrock-api-key-test",
    BEDROCK_REGION: "eu-north-1",
  };
  type WithSpend = ReturnType<typeof parseWorkerConfig> | ReturnType<typeof parseChatConfig>;
  /** Both processes that hold Clavis's key, on each provider. */
  const processes: Array<[string, (env: Record<string, string | undefined>) => WithSpend]> = [
    ["the worker on openrouter", (env) => parseWorkerConfig({ ...validWorkerEnv, ...env })],
    [
      "the worker on bedrock",
      (env) => parseWorkerConfig({ ...validWorkerEnv, ...bedrock, ...env }),
    ],
    ["the chat service on openrouter", (env) => parseChatConfig({ ...validChatEnv, ...env })],
    [
      "the chat service on bedrock",
      (env) => parseChatConfig({ ...validChatEnv, ...bedrock, ...env }),
    ],
  ];
  const AMOUNTS = [
    ["PLATFORM_PUBLIC_WIKIS_DAILY_CAP_USD", "publicWikisDailyCapMicros"],
    ["GUARDRAIL_ORG_PRIVATE_WIKIS_DAILY_BUDGET_USD", "orgPrivateWikisDailyBudgetMicros"],
    ["GUARDRAIL_ORG_QUESTIONS_DAILY_BUDGET_USD", "orgQuestionsDailyBudgetMicros"],
  ] as const;
  const PRICES = ["PLATFORM_LLM_INPUT_USD_PER_MTOK", "PLATFORM_LLM_OUTPUT_USD_PER_MTOK"] as const;

  it.each(processes)("defaults %s to Bedrock's list price and the owner's limits", (_, parse) => {
    const blank = Object.fromEntries(
      [...PRICES, ...AMOUNTS.map(([name]) => name), "PLATFORM_LLM_MODEL"].map((name) => [name, ""]),
    );
    // Unset, and set but empty (`NAME=` in .env), both mean the default.
    for (const env of [{}, blank]) {
      expect(parse(env).llm.platformSpend).toEqual({
        price: { inputUsdPerMtok: 0.22, outputUsdPerMtok: 0.88 },
        publicWikisDailyCapMicros: 5_000_000,
        orgPrivateWikisDailyBudgetMicros: 5_000_000,
        orgQuestionsDailyBudgetMicros: 1_000_000,
      });
    }
  });

  it("allows 3 public wikis per Organization a day by default, in the API and the worker", () => {
    expect(parseWorkerConfig(validWorkerEnv).guardrails.maxPublicWikisPerOrgPerDay).toBe(3);
    expect(parseApiConfig(validEnv).guardrails.maxPublicWikisPerOrgPerDay).toBe(3);
    const blank = { GUARDRAIL_MAX_PUBLIC_WIKIS_PER_ORG_PER_DAY: "" };
    expect(
      parseWorkerConfig({ ...validWorkerEnv, ...blank }).guardrails.maxPublicWikisPerOrgPerDay,
    ).toBe(3);
  });

  it.each(processes)("reads each amount of %s in dollars as micro-dollars", (_, parse) => {
    for (const [name, field] of AMOUNTS) {
      expect(parse({ [name]: "0.5" }).llm.platformSpend[field]).toBe(500_000);
      expect(parse({ [name]: "12" }).llm.platformSpend[field]).toBe(12_000_000);
      // 0 refuses every new piece of work of its kind on Clavis's key.
      expect(parse({ [name]: "0" }).llm.platformSpend[field]).toBe(0);
    }
  });

  it.each(processes)("refuses a negative or non-numeric amount in %s", (_, parse) => {
    for (const [name] of AMOUNTS) {
      for (const value of ["-1", "-0.01", "five dollars", "Infinity"]) {
        expect(rejected(() => parse({ [name]: value }))).toEqual([name]);
      }
    }
  });

  it.each(processes)(
    "reads decimal prices in %s, and refuses negative or non-numeric ones",
    (_, parse) => {
      expect(
        parse({
          PLATFORM_LLM_INPUT_USD_PER_MTOK: "0.072",
          PLATFORM_LLM_OUTPUT_USD_PER_MTOK: "0.288",
        }).llm.platformSpend.price,
      ).toEqual({ inputUsdPerMtok: 0.072, outputUsdPerMtok: 0.288 });
      for (const name of PRICES) {
        for (const value of ["-0.22", "cheap", "Infinity"]) {
          expect(rejected(() => parse({ [name]: value }))).toEqual([name]);
        }
      }
    },
  );

  it.each(processes)("refuses a model %s sets without both prices", (_, parse) => {
    const model = { PLATFORM_LLM_MODEL: "zai.glm-4.7-flash" };
    // The default prices are the default model's: another model's would be a guess.
    expect(rejected(() => parse(model))).toEqual([...PRICES]);
    const message = thrownMessage(() => parse(model));
    expect(message).toContain("PLATFORM_LLM_INPUT_USD_PER_MTOK");
    expect(message).toContain("PLATFORM_LLM_OUTPUT_USD_PER_MTOK");
    expect(message).toContain("PLATFORM_LLM_MODEL");
    expect(
      rejected(() =>
        parse({
          ...model,
          PLATFORM_LLM_INPUT_USD_PER_MTOK: "0.07",
          PLATFORM_LLM_OUTPUT_USD_PER_MTOK: "",
        }),
      ),
    ).toEqual(["PLATFORM_LLM_OUTPUT_USD_PER_MTOK"]);
    // Named together with every other problem, in one error.
    expect(rejected(() => parse({ ...model, DATABASE_URL: undefined }))).toEqual([
      "DATABASE_URL",
      ...PRICES,
    ]);

    const priced = parse({
      ...model,
      PLATFORM_LLM_INPUT_USD_PER_MTOK: "0.07",
      PLATFORM_LLM_OUTPUT_USD_PER_MTOK: "0.4",
    });
    expect(priced.llm.platform.model).toBe("zai.glm-4.7-flash");
    expect(priced.llm.platformSpend.price).toEqual({
      inputUsdPerMtok: 0.07,
      outputUsdPerMtok: 0.4,
    });
  });

  it("bounds GUARDRAIL_MAX_PUBLIC_WIKIS_PER_ORG_PER_DAY as the other guardrails", () => {
    const name = "GUARDRAIL_MAX_PUBLIC_WIKIS_PER_ORG_PER_DAY";
    for (const value of ["0", "-3", "1.5", "lots"]) {
      expect(rejected(() => parseWorkerConfig({ ...validWorkerEnv, [name]: value }))).toEqual([
        name,
      ]);
    }
    for (const value of ["1", "50"]) {
      expect(rejected(() => parseWorkerConfig({ ...validWorkerEnv, [name]: value }))).toEqual([]);
    }
  });

  it("gives the worker and the chat service the same prices and limits", () => {
    const env = {
      PLATFORM_LLM_INPUT_USD_PER_MTOK: "0.3",
      PLATFORM_LLM_OUTPUT_USD_PER_MTOK: "1.2",
      PLATFORM_PUBLIC_WIKIS_DAILY_CAP_USD: "7",
      GUARDRAIL_ORG_PRIVATE_WIKIS_DAILY_BUDGET_USD: "2.5",
      GUARDRAIL_ORG_QUESTIONS_DAILY_BUDGET_USD: "0.25",
    };
    const worker = parseWorkerConfig({ ...validWorkerEnv, ...env }).llm.platformSpend;
    expect(worker).toEqual({
      price: { inputUsdPerMtok: 0.3, outputUsdPerMtok: 1.2 },
      publicWikisDailyCapMicros: 7_000_000,
      orgPrivateWikisDailyBudgetMicros: 2_500_000,
      orgQuestionsDailyBudgetMicros: 250_000,
    });
    expect(parseChatConfig({ ...validChatEnv, ...env }).llm.platformSpend).toEqual(worker);
  });

  it("leaves the API blind to the prices and the amounts", () => {
    const spendOnly = {
      PLATFORM_LLM_MODEL: "zai.glm-4.7-flash",
      PLATFORM_LLM_INPUT_USD_PER_MTOK: "-1",
      PLATFORM_PUBLIC_WIKIS_DAILY_CAP_USD: "lots",
      GUARDRAIL_ORG_PRIVATE_WIKIS_DAILY_BUDGET_USD: "-5",
      GUARDRAIL_ORG_QUESTIONS_DAILY_BUDGET_USD: "x",
    };
    expect(rejected(() => parseApiConfig({ ...validEnv, ...spendOnly }))).toEqual([]);
  });
});

describe("parseLlmAdminConfig", () => {
  it("needs only DATABASE_URL and MASTER_KEY", () => {
    expect(
      parseLlmAdminConfig({ DATABASE_URL: validEnv.DATABASE_URL, MASTER_KEY: MASTER_KEY }),
    ).toEqual({ databaseUrl: validEnv.DATABASE_URL, masterKey: MASTER_KEY_BYTES });
    expect(rejected(() => parseLlmAdminConfig({}))).toEqual(["DATABASE_URL", "MASTER_KEY"]);
  });
});

describe("parseMigrateConfig", () => {
  it("needs only the owner's connection, DATABASE_URL_MIGRATIONS", () => {
    const owner = "postgres://postgres:postgres@postgres:5432/clavis";
    // The migrate container gets the other processes' variables from the same
    // .env; it ignores them, valid or not.
    expect(
      parseMigrateConfig({ DATABASE_URL_MIGRATIONS: owner, MASTER_KEY: "not-a-key", PORT: "x" }),
    ).toEqual({ migrationsUrl: owner });
  });

  it("refuses to fall back to the app's connection, which owns no table", () => {
    expect(rejected(() => parseMigrateConfig({ DATABASE_URL: validEnv.DATABASE_URL }))).toEqual([
      "DATABASE_URL_MIGRATIONS",
    ]);
    expect(rejected(() => parseMigrateConfig({ DATABASE_URL_MIGRATIONS: "" }))).toEqual([
      "DATABASE_URL_MIGRATIONS",
    ]);
  });
});

describe("parseWorkerConfig — scheduled refresh", () => {
  const SETTINGS = [
    "PLATFORM_SCHEDULED_REFRESH_DAILY_CAP_USD",
    "SCHEDULED_REFRESH_PUBLIC_INTERVAL_HOURS",
    "SCHEDULED_REFRESH_VISIBILITY_INTERVAL_HOURS",
    "SCHEDULED_REFRESH_ITEMS_PER_TICK",
    "SCHEDULED_REFRESH_CONCURRENCY",
  ] as const;
  const HOUR_MS = 60 * 60 * 1000;

  it("defaults to its own $5 a day, a week, a day, 25 items and 2 at once", () => {
    const blank = Object.fromEntries(SETTINGS.map((name) => [name, ""]));
    // Unset, and set but empty (`NAME=` in .env), both mean the default.
    for (const env of [{}, blank]) {
      expect(parseWorkerConfig({ ...validWorkerEnv, ...env }).scheduledRefresh).toEqual({
        dailyCapMicros: 5_000_000,
        publicIntervalMs: 168 * HOUR_MS,
        visibilityIntervalMs: 24 * HOUR_MS,
        itemsPerTick: 25,
        concurrency: 2,
      });
    }
  });

  it("reads the operator's values", () => {
    const config = parseWorkerConfig({
      ...validWorkerEnv,
      PLATFORM_SCHEDULED_REFRESH_DAILY_CAP_USD: "2.5",
      SCHEDULED_REFRESH_PUBLIC_INTERVAL_HOURS: "72",
      SCHEDULED_REFRESH_VISIBILITY_INTERVAL_HOURS: "6",
      SCHEDULED_REFRESH_ITEMS_PER_TICK: "10",
      SCHEDULED_REFRESH_CONCURRENCY: "1",
    }).scheduledRefresh;
    expect(config).toEqual({
      dailyCapMicros: 2_500_000,
      publicIntervalMs: 72 * HOUR_MS,
      visibilityIntervalMs: 6 * HOUR_MS,
      itemsPerTick: 10,
      concurrency: 1,
    });
  });

  it("accepts a cap of 0, which refuses every scheduled public Generation", () => {
    const config = parseWorkerConfig({
      ...validWorkerEnv,
      PLATFORM_SCHEDULED_REFRESH_DAILY_CAP_USD: "0",
    }).scheduledRefresh;
    expect(config.dailyCapMicros).toBe(0);
  });

  it("refuses a negative cap and anything but a positive integer elsewhere", () => {
    const name = "PLATFORM_SCHEDULED_REFRESH_DAILY_CAP_USD";
    for (const value of ["-1", "lots", "Infinity"]) {
      expect(rejected(() => parseWorkerConfig({ ...validWorkerEnv, [name]: value }))).toEqual([
        name,
      ]);
    }
    for (const other of SETTINGS.filter((setting) => setting !== name)) {
      for (const value of ["0", "-2", "1.5", "often"]) {
        expect(rejected(() => parseWorkerConfig({ ...validWorkerEnv, [other]: value }))).toEqual([
          other,
        ]);
      }
    }
  });

  it("leaves the cap apart from the members' public-wiki cap", () => {
    const config = parseWorkerConfig({
      ...validWorkerEnv,
      PLATFORM_PUBLIC_WIKIS_DAILY_CAP_USD: "3",
      PLATFORM_SCHEDULED_REFRESH_DAILY_CAP_USD: "7",
    });
    expect(config.llm.platformSpend.publicWikisDailyCapMicros).toBe(3_000_000);
    expect(config.scheduledRefresh.dailyCapMicros).toBe(7_000_000);
  });

  it("gives the worker the platform installation, which reads public repositories' metadata", () => {
    expect(parseWorkerConfig(validWorkerEnv).githubPlatformInstallationId).toBeNull();
    expect(
      parseWorkerConfig({ ...validWorkerEnv, GITHUB_APP_PLATFORM_INSTALLATION_ID: " 98765432 " })
        .githubPlatformInstallationId,
    ).toBe("98765432");
    expect(
      rejected(() =>
        parseWorkerConfig({ ...validWorkerEnv, GITHUB_APP_PLATFORM_INSTALLATION_ID: "inst-1" }),
      ),
    ).toEqual(["GITHUB_APP_PLATFORM_INSTALLATION_ID"]);
  });

  it("is read by the worker alone", () => {
    const bad = Object.fromEntries(SETTINGS.map((name) => [name, "lots"]));
    expect(rejected(() => parseApiConfig({ ...validEnv, ...bad }))).toEqual([]);
    expect(rejected(() => parseChatConfig({ ...validChatEnv, ...bad }))).toEqual([]);
    expect(PROCESS_VARIABLES.worker).toEqual(expect.arrayContaining([...SETTINGS]));
  });
});
