import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  parseApiConfig,
  parseChatConfig,
  parseMigrateConfig,
  parseWorkerConfig,
  PROCESS_VARIABLES,
} from "../src/config.js";

/**
 * Production gives each container an env file of its own, holding only what its process reads,
 * so a container never holds a secret it does not need (the API no model key, the migrator
 * nothing but its connection). deploy/env/*.env.example are the files' templates; these tests
 * hold them to src/config.ts.
 */
type Process = keyof typeof PROCESS_VARIABLES;

const deployDir = new URL("../../../deploy/", import.meta.url);

/** Each template's `NAME=value` lines, in order. */
function template(process: Process | "web"): Map<string, string> {
  const text = readFileSync(new URL(`env/${process}.env.example`, deployDir), "utf8");
  return new Map(
    [...text.matchAll(/^([A-Z][A-Z0-9_]*)=(.*)$/gm)].map((m) => [m[1] ?? "", m[2] ?? ""]),
  );
}

/** What compose.yml sets in each container's `environment`, never a secret. */
const SET_BY_COMPOSE: Record<Process, Record<string, string>> = {
  migrate: {},
  api: { TEMPORAL_ADDRESS: "temporal:7233", PORT: "3001" },
  worker: { TEMPORAL_ADDRESS: "temporal:7233", REPO_CACHE_DIR: "/repo-cache" },
  chat: { REPO_CACHE_DIR: "/repo-cache", CHAT_PORT: "3002" },
};

/** Stand-ins for the values the owner fills in: valid, and never anyone's secret or domain. */
const FILLED_IN: Record<string, string> = {
  DATABASE_URL: "postgres://app_user:0123abcd@postgres:5432/clavis",
  DATABASE_URL_MIGRATIONS: "postgres://postgres:0123abcd@postgres:5432/clavis",
  BETTER_AUTH_URL: "https://clavis.example",
  BETTER_AUTH_SECRET: randomBytes(32).toString("base64"),
  GITHUB_CLIENT_ID: "Iv1.0123456789abcdef",
  GITHUB_CLIENT_SECRET: "0123456789abcdef",
  GITHUB_APP_ID: "123456",
  GITHUB_APP_SLUG: "clavis",
  GITHUB_APP_PRIVATE_KEY_BASE64: Buffer.from(
    "-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----\n",
  ).toString("base64"),
  MASTER_KEY: randomBytes(32).toString("base64"),
  BEDROCK_API_KEY: "ABSKdeploy-template-test",
};

/** A template as the container gets it: its values, the owner's filled in, and compose's. */
function containerEnv(process: Process): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of template(process)) {
    env[name] = value === "" ? (FILLED_IN[name] ?? "") : value;
  }
  return { ...env, ...SET_BY_COMPOSE[process] };
}

const PROCESSES: Process[] = ["migrate", "api", "worker", "chat"];

describe("deploy/env templates", () => {
  it.each(PROCESSES)("%s: names only variables its process reads", (process) => {
    const reads = new Set(PROCESS_VARIABLES[process]);
    const extra = [...template(process).keys()].filter((name) => !reads.has(name));
    expect(extra).toEqual([]);
  });

  it.each(PROCESSES)("%s: leaves compose's own variables to compose", (process) => {
    const names = [...template(process).keys()];
    expect(names.filter((name) => name in SET_BY_COMPOSE[process])).toEqual([]);
    const compose = readFileSync(new URL("compose.yml", deployDir), "utf8");
    for (const [name, value] of Object.entries(SET_BY_COMPOSE[process])) {
      expect(compose).toMatch(new RegExp(`^\\s+${name}: "?${value}"?$`, "m"));
    }
  });

  it.each(PROCESSES)("%s: names no variable twice", (process) => {
    const text = readFileSync(new URL(`env/${process}.env.example`, deployDir), "utf8");
    const names = [...text.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]);
    expect(names.length).toBe(new Set(names).size);
  });

  it("starts each process once the owner's values are filled in", () => {
    expect(parseMigrateConfig(containerEnv("migrate")).migrationsUrl).toMatch(/^postgres:/);
    expect(parseApiConfig(containerEnv("api")).publicOrigin).toBe("https://clavis.example");
    expect(parseChatConfig(containerEnv("chat")).publicOrigin).toBe("https://clavis.example");
    for (const parse of [parseWorkerConfig, parseChatConfig]) {
      const { platform, platformSpend } = parse(
        containerEnv(parse === parseWorkerConfig ? "worker" : "chat"),
      ).llm;
      expect(platform).toEqual({
        provider: "bedrock",
        model: "qwen.qwen3-235b-a22b-2507-v1:0",
        apiKey: FILLED_IN.BEDROCK_API_KEY,
        region: "eu-north-1",
      });
      expect(platformSpend).toMatchObject({
        publicWikisDailyCapMicros: 5_000_000,
        orgPrivateWikisDailyBudgetMicros: 5_000_000,
        orgQuestionsDailyBudgetMicros: 1_000_000,
      });
    }
  });

  it("gives the API no model key and the migrator only its connection", () => {
    const api = [...template("api").keys()];
    expect(api.filter((name) => /BEDROCK|PLATFORM_LLM/.test(name))).toEqual([]);
    expect([...template("migrate").keys()]).toEqual(["DATABASE_URL_MIGRATIONS"]);
  });

  it("gives the web-app only the legal pages' public contact address, left for the operator", () => {
    expect([...template("web").entries()]).toEqual([["LEGAL_CONTACT_EMAIL", ""]]);
    const compose = readFileSync(new URL("compose.yml", deployDir), "utf8");
    expect(compose).toMatch(/^ {4}env_file:\n {6}- env\/web\.env$/m);
  });

  it("leaves every secret and the domain empty, for the owner to fill in on the server", () => {
    for (const process of PROCESSES) {
      for (const name of Object.keys(FILLED_IN)) {
        if (template(process).has(name)) expect(template(process).get(name), name).toBe("");
      }
    }
  });
});
