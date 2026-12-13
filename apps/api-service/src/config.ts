import { resolve } from "node:path";
import { z } from "zod";
import { REPO_ROOT } from "./paths.js";

/*
 * Each process parses only the variables it reads: the API never needs the
 * model keys or the cache knobs, the worker never needs the auth secrets, the
 * OAuth App, the install slug or PORT, and the chat service reads sessions but
 * never signs anyone in, so it needs no OAuth App, no install slug, no Temporal
 * and no PORT. The schema is one zod fragment per concern.
 * Each parse function spreads the fragments it needs into ONE z.object and
 * parses once, so a single ZodError lists every missing or invalid variable
 * instead of stopping at the first.
 *
 * A ZodError names each variable but never shows its value: zod 4 leaves the
 * input out of its issues, and the custom checks below keep it out of their
 * messages, so a process that refuses to boot never prints a secret.
 */

const emptyStringToUndefined = (v: unknown): unknown => (v === "" ? undefined : v);

/** A positive integer with a default. `NAME=` (an empty string) means "use the default". */
function positiveInt(fallback: number) {
  return z.preprocess(emptyStringToUndefined, z.coerce.number().int().positive().default(fallback));
}

const databaseEnv = z.object({ DATABASE_URL: z.string().min(1) });

const temporalEnv = z.object({ TEMPORAL_ADDRESS: z.string().min(1) });

/**
 * The API's HTTP listener. Not 3000: the web-app serves the public origin there
 * and rewrites /api/* to this port, so browsers never call it directly.
 */
const httpEnv = z.object({ PORT: positiveInt(3001) });

/**
 * Better Auth's secret and the public origin: the API, which signs sessions in,
 * and the chat service, which reads them (createSessionReader). Both check CSRF
 * against the origin.
 */
const sessionEnv = z.object({
  BETTER_AUTH_SECRET: z.string().min(32, "BETTER_AUTH_SECRET must be at least 32 characters"),
  // The public origin browsers use. http(s) only: any other URL's origin is the
  // string "null" (`localhost:3000` without its scheme parses as one), and a
  // sandboxed iframe sends `Origin: null`, so the CSRF check would trust it.
  BETTER_AUTH_URL: z.url({
    protocol: /^https?$/,
    error: "BETTER_AUTH_URL must be an http(s) URL: the public origin, e.g. http://localhost:3000",
  }),
});

/** The OAuth App users sign in with, read by the API only. */
const githubLoginEnv = z.object({
  GITHUB_CLIENT_ID: z.string().min(1),
  GITHUB_CLIENT_SECRET: z.string().min(1),
});

/**
 * The GitHub App, which every process uses: the API reads
 * repositories through installations, the worker and the chat service mint
 * installation tokens to clone them. The key is a multi-line PEM, so .env
 * carries it base64-encoded.
 */
const githubAppEnv = z.object({
  GITHUB_APP_ID: z.string().min(1),
  GITHUB_APP_PRIVATE_KEY_BASE64: z
    .string()
    .min(1)
    .transform((value) => Buffer.from(value, "base64").toString("utf8"))
    .refine(
      (pem) => pem.includes("PRIVATE KEY-----"),
      "GITHUB_APP_PRIVATE_KEY_BASE64 does not decode to a PEM private key. " +
        "Base64-encode the .pem file GitHub gave you, not its path.",
    ),
});

/** The App's URL slug, which only the API's install link needs. */
const githubInstallEnv = z.object({ GITHUB_APP_SLUG: z.string().min(1) });

/**
 * The id of the installation of the App on Clavis's own GitHub account, which public GitHub data
 * is read with (readPublicly): by the API, and by the worker's scheduled refresh, which has no
 * member. GitHub's number, optional: unset or empty, public reads go through the Organization's
 * own installation, else the member's sign-in token.
 */
const githubPlatformInstallationEnv = z.object({
  GITHUB_APP_PLATFORM_INSTALLATION_ID: z
    .string()
    .optional()
    .transform((value) => value?.trim() || null)
    .refine(
      (value) => value === null || /^[1-9]\d*$/.test(value),
      "GITHUB_APP_PLATFORM_INSTALLATION_ID is GitHub's number for the installation: " +
        "the last part of its settings page's address (…/settings/installations/<number>).",
    ),
});

const guardrailEnv = z.object({
  GUARDRAIL_MAX_REPO_FILES: positiveInt(50_000),
  GUARDRAIL_MAX_REPO_SIZE_KB: positiveInt(2_000_000),
  GUARDRAIL_MAX_GENERATIONS_PER_ORG_PER_DAY: positiveInt(100),
  GUARDRAIL_MAX_PUBLIC_WIKIS_PER_ORG_PER_DAY: positiveInt(3),
});

/**
 * A checkout used within REPO_CACHE_MIN_IDLE_MINUTES is never evicted, and that
 * guard is all that keeps eviction off a checkout a page or an answer is still
 * reading. A page activity runs for up to 15 minutes (its startToCloseTimeout)
 * and an answer for up to 10 (CHAT_ANSWER_TIMEOUT_SECONDS), so the guard must
 * outlast both.
 */
const MIN_IDLE_FLOOR_MINUTES = 20;

const repoCacheEnv = z.object({
  REPO_CACHE_DIR: z.preprocess(emptyStringToUndefined, z.string().default("./.cache/repos")),
  REPO_CACHE_MAX_BYTES: positiveInt(21_474_836_480), // 20 GiB
  REPO_CACHE_MIN_IDLE_MINUTES: z.preprocess(
    emptyStringToUndefined,
    z.coerce
      .number()
      .int()
      .min(
        MIN_IDLE_FLOOR_MINUTES,
        `REPO_CACHE_MIN_IDLE_MINUTES must be at least ${MIN_IDLE_FLOOR_MINUTES}: ` +
          "a page activity reads its checkout for up to 15 minutes, and only this idle " +
          "guard keeps the cache from evicting that checkout meanwhile",
      )
      .default(60),
  ),
  REPO_CACHE_MAX_IDLE_DAYS: positiveInt(7),
});

/**
 * Which provider the Platform Key's calls go to: OpenRouter, or Amazon Bedrock, which
 * production uses (paid by Clavis's AWS account). Organizations always use OpenRouter.
 */
const llmProviderEnv = z.object({
  PLATFORM_LLM_PROVIDER: z.preprocess(
    emptyStringToUndefined,
    z.enum(["openrouter", "bedrock"]).default("openrouter"),
  ),
});

/**
 * The Platform Key and its model on OpenRouter: public repositories, and the private
 * ones of an Organization with no LLM Configuration. The key is deliberately NOT read
 * from OPENROUTER_API_KEY: the OpenRouter provider falls back to that variable whenever
 * it is handed an undefined key, so one BYOK bug would silently bill the Generation of
 * an Organization that saved its own key to the platform.
 *
 * The default model is Qwen3 235B A22B 2507: the one model a whole Generation was
 * measured with (on Bedrock, every page cited), and on OpenRouter every route of it
 * lists tools, tool_choice and structured outputs, which every Platform model needs.
 */
const openRouterPlatformEnv = z.object({
  PLATFORM_LLM_MODEL: z.preprocess(
    emptyStringToUndefined,
    z.string().default("qwen/qwen3-235b-a22b-2507"),
  ),
  PLATFORM_LLM_API_KEY: z.string().min(1),
});

/**
 * The Platform Key on Amazon Bedrock. A long-term Bedrock API key works in the Region it
 * was created in and nowhere else, so the Region has no default, and a value that is not a
 * Region's code is refused at start-up rather than at the first model call, which in a
 * Generation comes only after the clone. A key holding quotes or whitespace was pasted with
 * them, and Bedrock would refuse it. The default model is served in-Region in eu-north-1.
 */
const bedrockPlatformEnv = z.object({
  PLATFORM_LLM_MODEL: z.preprocess(
    emptyStringToUndefined,
    z.string().default("qwen.qwen3-235b-a22b-2507-v1:0"),
  ),
  BEDROCK_API_KEY: z
    .string()
    .min(1)
    .refine(
      (key) => !/[\s"']/.test(key),
      "BEDROCK_API_KEY holds quotes or whitespace: paste the key alone, without quotes or a line break",
    ),
  BEDROCK_REGION: z
    .string()
    .regex(
      /^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/,
      "BEDROCK_REGION must be an AWS Region's code, such as eu-north-1: the Region the Bedrock API key was created in",
    ),
});

/** A non-negative amount of US dollars with a default. `NAME=` (an empty string) means "use the default". */
function usd(fallback: number) {
  return z.preprocess(emptyStringToUndefined, z.coerce.number().nonnegative().default(fallback));
}

/** A price in US dollars per million tokens, or undefined when unset or empty. */
const usdPerMtok = z.preprocess(emptyStringToUndefined, z.coerce.number().nonnegative().optional());

/**
 * About Bedrock's list price for Qwen3 235B A22B 2507, the default model on either provider.
 * Every OpenRouter route of that model costs less. A deployment on Bedrock sets both prices to
 * the price its Region lists.
 */
const DEFAULT_PLATFORM_PRICE: PlatformPrice = { inputUsdPerMtok: 0.22, outputUsdPerMtok: 0.88 };

const PLATFORM_PRICE_VARIABLES = [
  "PLATFORM_LLM_INPUT_USD_PER_MTOK",
  "PLATFORM_LLM_OUTPUT_USD_PER_MTOK",
] as const;

/**
 * What Clavis's key costs, and what it may spend in any 24 hours: on public wikis for the whole
 * Platform, and per Organization with no key of its own on its private wikis and its questions.
 * Each amount is in US dollars; 0 refuses all new work of its kind on Clavis's key.
 */
const platformSpendEnv = z.object({
  PLATFORM_LLM_INPUT_USD_PER_MTOK: usdPerMtok,
  PLATFORM_LLM_OUTPUT_USD_PER_MTOK: usdPerMtok,
  PLATFORM_PUBLIC_WIKIS_DAILY_CAP_USD: usd(5),
  GUARDRAIL_ORG_PRIVATE_WIKIS_DAILY_BUDGET_USD: usd(5),
  GUARDRAIL_ORG_QUESTIONS_DAILY_BUDGET_USD: usd(1),
});

/**
 * The worker's scheduled refresh: its own daily cap in US dollars on Clavis's key for the public
 * wikis it regenerates, apart from PLATFORM_PUBLIC_WIKIS_DAILY_CAP_USD, which adds and Refreshes
 * use (0 refuses every scheduled public Generation); how long after its last check a public
 * repository is due again; how often each public repository's visibility is checked; how many due
 * repositories one tick takes; and how many Generations it runs at once.
 */
const scheduledRefreshEnv = z.object({
  PLATFORM_SCHEDULED_REFRESH_DAILY_CAP_USD: usd(5),
  SCHEDULED_REFRESH_PUBLIC_INTERVAL_HOURS: positiveInt(168),
  SCHEDULED_REFRESH_VISIBILITY_INTERVAL_HOURS: positiveInt(24),
  SCHEDULED_REFRESH_ITEMS_PER_TICK: positiveInt(25),
  SCHEDULED_REFRESH_CONCURRENCY: positiveInt(2),
});

const MASTER_KEY_HINT = "generate one with `openssl rand -base64 32`";

/**
 * True only for canonical base64 of exactly 32 bytes. Buffer.from skips
 * characters that are not base64, so a mistyped key would quietly decode to
 * other bytes; a value that re-encodes to itself is the key that was meant.
 */
function isBase64Of32Bytes(value: string): boolean {
  const bytes = Buffer.from(value, "base64");
  return bytes.length === 32 && bytes.toString("base64") === value;
}

/**
 * Encrypts Organizations' stored LLM keys (AES-256-GCM): the API, which seals
 * the keys saved through it, the worker and the chat service, which open them,
 * and the dev script.
 */
const masterKeyEnv = z.object({
  MASTER_KEY: z
    .string({ error: `MASTER_KEY is required: ${MASTER_KEY_HINT}` })
    .refine(
      isBase64Of32Bytes,
      `MASTER_KEY must be base64 that decodes to exactly 32 bytes: ${MASTER_KEY_HINT}`,
    )
    .transform((value) => Buffer.from(value, "base64")),
});

const generationEnv = z.object({
  // The outline always holds the overview and the architecture page, so a cap
  // below 2 could not be met.
  GENERATION_MAX_PAGES: z.preprocess(
    emptyStringToUndefined,
    z.coerce.number().int().min(2).default(20),
  ),
  GENERATION_PAGE_CONCURRENCY: positiveInt(4),
  GENERATION_PAGE_MAX_STEPS: positiveInt(24),
  // A soft cap: one step's parallel tool results can carry a prompt past it, so
  // 64K leaves room for several below 100K tokens, where some models' prices step up.
  GENERATION_PAGE_MAX_PROMPT_TOKENS: positiveInt(64_000),
});

/** An integer from `min` to `max` with a default. `NAME=` (an empty string) means "use the default". */
function boundedInt(fallback: number, min: number, max = Number.MAX_SAFE_INTEGER) {
  return z.preprocess(
    emptyStringToUndefined,
    z.coerce.number().int().min(min).max(max).default(fallback),
  );
}

/**
 * The chat service's listener. Not 3000 or 3001: the web-app serves the public
 * origin on 3000 and rewrites the chat routes here, every other /api/* route to
 * the API on 3001, so browsers never call it directly.
 */
const chatHttpEnv = z.object({ CHAT_PORT: positiveInt(3002) });

/**
 * The chat Guardrail: questions an Organization may ask in any 24 hours, across
 * all its Chat Sessions, on public and private repositories alike.
 */
const chatGuardrailEnv = z.object({
  GUARDRAIL_MAX_CHAT_QUESTIONS_PER_ORG_PER_DAY: positiveInt(200),
});

/** Each answer's budgets. */
const chatAnswerEnv = z.object({
  // Model calls per answer; the last one must call the answer tool, which
  // writes the answer. Below 2, no call could read anything first.
  CHAT_MAX_STEPS: boundedInt(10, 2),
  // A soft cap, like GENERATION_PAGE_MAX_PROMPT_TOKENS: once a prompt passes it,
  // the next call must answer, and one step's tool results land on top of it.
  CHAT_MAX_PROMPT_TOKENS: positiveInt(48_000),
  // Earlier messages of the session sent with a question, as whole exchanges (a
  // question with its answer), so an odd value rounds down by one; 0 sends none.
  CHAT_HISTORY_MESSAGES: boundedInt(12, 0),
  // At most 10 minutes, below REPO_CACHE_MIN_IDLE_MINUTES's floor of 20, so no
  // sweep evicts a checkout an answer is still reading.
  CHAT_ANSWER_TIMEOUT_SECONDS: boundedInt(180, 10, 600),
  // How long an answer waits for its checkout before it answers from the wiki
  // alone. At most 45: the answer must start well within the 60 seconds after
  // which the web-app's proxy drops an idle connection.
  CHAT_CHECKOUT_WAIT_SECONDS: boundedInt(30, 1, 45),
  // Tokens one model call of an answer may write, sent with every call so an
  // upstream's own default cannot cut an answer short. A reasoning model's
  // thinking usually counts toward it. OpenRouter routes only to providers that
  // can write that many, so a value past a model's limit leaves it no route.
  // The step that must answer gets this; the others get the reading limit.
  CHAT_MAX_OUTPUT_TOKENS: boundedInt(8_192, 1_024, 32_768),
  // Tokens a model call that may still read may write, so a model that runs on
  // before its tool call is cut sooner; at most CHAT_MAX_OUTPUT_TOKENS, which a
  // higher value is read as. A read needs a few hundred tokens, but which step
  // answers is the model's choice, so an answer written early gets this limit
  // too, and a reasoning model's thinking counts toward it: hence 4,096, over
  // four times the most a whole answer wrote when measured (956 tokens), and
  // the floor of CHAT_MAX_OUTPUT_TOKENS.
  CHAT_MAX_READING_OUTPUT_TOKENS: boundedInt(4_096, 1_024, 32_768),
  // How long the answer's text may stop growing while its answer call is still
  // open before the answer ends, incomplete: a model caught in a loop inside
  // the call (a broken escape, say) would otherwise write on to its output
  // limit. The wait starts at the call's first text, so a provider that sends
  // the input in one piece is never cut. Between pieces of text the measured
  // pauses were well under a second, and the longest, 2.4 seconds, came after
  // the text, while the call named its sources: hence 30 by default and at
  // least 10. At most 600, the longest time budget.
  CHAT_ANSWER_STALL_SECONDS: boundedInt(30, 10, 600),
  // Bytes read_file may return across one answer, line numbers included, so a
  // few long reads cannot carry an answer past CHAT_MAX_PROMPT_TOKENS: the
  // default is half the default prompt cap at three characters per token.
  // 24,000 to 1,000,000: at least one whole read (the per-call cap).
  CHAT_MAX_READ_BYTES: boundedInt(72_000, 24_000, 1_000_000),
});

const apiEnv = z.object({
  ...databaseEnv.shape,
  ...temporalEnv.shape,
  ...httpEnv.shape,
  ...sessionEnv.shape,
  ...githubLoginEnv.shape,
  ...githubAppEnv.shape,
  ...githubInstallEnv.shape,
  ...githubPlatformInstallationEnv.shape,
  ...guardrailEnv.shape,
  ...masterKeyEnv.shape,
});

/** Everything the worker reads except the Platform Key's provider-specific variables. */
const workerBaseEnv = z.object({
  ...databaseEnv.shape,
  ...temporalEnv.shape,
  ...githubAppEnv.shape,
  ...githubPlatformInstallationEnv.shape,
  ...repoCacheEnv.shape,
  ...guardrailEnv.shape,
  ...llmProviderEnv.shape,
  ...platformSpendEnv.shape,
  ...scheduledRefreshEnv.shape,
  ...masterKeyEnv.shape,
  ...generationEnv.shape,
});

/** A process's variables plus the Platform Key's, for each provider: the two schemas it may parse. */
interface PlatformKeySchemas<Base> {
  openrouter: z.ZodType<Base & z.infer<typeof openRouterPlatformEnv>>;
  bedrock: z.ZodType<Base & z.infer<typeof bedrockPlatformEnv>>;
}

const workerEnvs: PlatformKeySchemas<z.infer<typeof workerBaseEnv>> = {
  openrouter: workerBaseEnv.extend(openRouterPlatformEnv.shape),
  bedrock: workerBaseEnv.extend(bedrockPlatformEnv.shape),
};

/**
 * Everything the chat service reads except the Platform Key's provider-specific
 * variables: no OAuth App, install slug, Temporal or PORT.
 */
const chatBaseEnv = z.object({
  ...databaseEnv.shape,
  ...sessionEnv.shape,
  ...githubAppEnv.shape,
  ...repoCacheEnv.shape,
  ...llmProviderEnv.shape,
  ...platformSpendEnv.shape,
  ...masterKeyEnv.shape,
  ...chatHttpEnv.shape,
  ...chatGuardrailEnv.shape,
  ...chatAnswerEnv.shape,
});

const chatEnvs: PlatformKeySchemas<z.infer<typeof chatBaseEnv>> = {
  openrouter: chatBaseEnv.extend(openRouterPlatformEnv.shape),
  bedrock: chatBaseEnv.extend(bedrockPlatformEnv.shape),
};

const llmAdminEnv = z.object({
  ...databaseEnv.shape,
  ...masterKeyEnv.shape,
});

/**
 * The migrator's connection: the tables' owner (postgres), never app_user, which RLS
 * constrains and which owns nothing. drizzle.config.ts reads the same variable for
 * `drizzle-kit migrate`.
 */
const migrateEnv = z.object({ DATABASE_URL_MIGRATIONS: z.string().min(1) });

const platformKeyVariables = [
  ...new Set([
    ...Object.keys(openRouterPlatformEnv.shape),
    ...Object.keys(bedrockPlatformEnv.shape),
  ]),
];

/**
 * Every variable each process may read, for a deployment that gives each container an env file
 * of its own. The worker and the chat service list both providers' variables.
 */
export const PROCESS_VARIABLES: Readonly<
  Record<"migrate" | "api" | "worker" | "chat", readonly string[]>
> = {
  migrate: Object.keys(migrateEnv.shape),
  api: Object.keys(apiEnv.shape),
  worker: [...Object.keys(workerBaseEnv.shape), ...platformKeyVariables],
  chat: [...Object.keys(chatBaseEnv.shape), ...platformKeyVariables],
};

export interface AuthConfig {
  secret: string;
  baseUrl: string;
  github: { clientId: string; clientSecret: string };
}

export interface GithubAppConfig {
  appId: string;
  /** Decoded PEM. Never log this. */
  privateKey: string;
}

export interface RepoCacheConfig {
  /** Absolute. A relative REPO_CACHE_DIR resolves against REPO_ROOT, never the working directory. */
  rootDir: string;
  /** Size cap; after each new clone, least recently used checkouts go until it holds. */
  maxBytes: number;
  /**
   * A checkout used more recently than this is never evicted to make room. At
   * least 20 minutes, longer than a page activity or an answer reads its checkout.
   */
  minIdleMs: number;
  /** A checkout idle for longer than this is deleted by the idle sweeper. */
  maxIdleMs: number;
  /** How often each process's idle sweeper runs. */
  sweepIntervalMs: number;
}

export interface GuardrailConfig {
  maxRepoFiles: number;
  maxRepoSizeKb: number;
  maxGenerationsPerOrgPerDay: number;
  /** Public wikis one Organization may have Clavis's key generate in any 24 hours. */
  maxPublicWikisPerOrgPerDay: number;
}

export type LlmProvider = "openrouter" | "bedrock";

/** The Platform Key: which provider, which model, which key. Never log `apiKey`. */
export type PlatformLlmConfig =
  | { provider: "openrouter"; model: string; apiKey: string }
  | { provider: "bedrock"; model: string; apiKey: string; region: string };

/** The line the worker and the chat service log at start-up: where Clavis's key goes. Never the key. */
export function platformKeyLine(platform: PlatformLlmConfig): string {
  return platform.provider === "bedrock"
    ? `Clavis's key on Amazon Bedrock (${platform.region}, ${platform.model})`
    : `Clavis's key on OpenRouter (${platform.model})`;
}

/** What the Platform Key's model costs. */
export interface PlatformPrice {
  /** US dollars per million input tokens, which is micro-dollars per token. */
  inputUsdPerMtok: number;
  /** US dollars per million output tokens, which is micro-dollars per token. */
  outputUsdPerMtok: number;
}

/**
 * What Clavis's key may spend in any 24 hours, and the price it is counted at. Each amount is in
 * micro-dollars; 0 refuses all new work of its kind on Clavis's key.
 */
export interface PlatformSpendConfig {
  price: PlatformPrice;
  /** Public wikis, for the whole Platform. */
  publicWikisDailyCapMicros: number;
  /** Private wikis of one Organization with no key of its own. */
  orgPrivateWikisDailyBudgetMicros: number;
  /** Questions of one Organization, about public and private repositories alike. */
  orgQuestionsDailyBudgetMicros: number;
}

export interface LlmConfig {
  /**
   * Clavis's key: public repositories, and the private ones of an Organization with no LLM
   * Configuration. Its provider and model are part of their Generator Version.
   */
  platform: PlatformLlmConfig;
  platformSpend: PlatformSpendConfig;
  /** The 32 bytes MASTER_KEY decodes to. Never log this. */
  masterKey: Buffer;
}

export interface GenerationConfig {
  /** Pages per wiki, the overview and architecture pages included. */
  maxPages: number;
  /** Pages written at the same time within one Generation. */
  pageConcurrency: number;
  /** Model calls per page; the last one may not call tools, so it writes the page. */
  pageMaxSteps: number;
  /** Once a page's prompt passes this many tokens, the next call must write the page. */
  pageMaxPromptTokens: number;
}

/** What the API process (src/http/server.ts) reads. */
export interface ApiConfig {
  databaseUrl: string;
  temporalAddress: string;
  /** PORT, default 3001: the web-app takes 3000 and rewrites /api/* here. */
  port: number;
  /**
   * The origin browsers use: BETTER_AUTH_URL's origin, spelled as a browser's
   * Origin header spells it (lower case, no default port). CSRF checks against it.
   */
  publicOrigin: string;
  auth: AuthConfig;
  githubApp: GithubAppConfig;
  githubInstall: { slug: string };
  /**
   * The installation of the GitHub App on Clavis's own GitHub account that reads public GitHub
   * data for every Organization, or null.
   */
  githubPlatformInstallationId: string | null;
  guardrails: GuardrailConfig;
  /** The 32 bytes MASTER_KEY decodes to, the worker's key. Never log this. */
  masterKey: Buffer;
}

/** The worker's scheduled refresh (scheduledRefreshEnv). */
export interface ScheduledRefreshConfig {
  /** What scheduled public Generations may spend on Clavis's key in any 24 hours, in micro-dollars. */
  dailyCapMicros: number;
  /** How long after its last check a public repository is due again. */
  publicIntervalMs: number;
  /** How long after its last visibility check a public repository is checked again. */
  visibilityIntervalMs: number;
  /** Due repositories one tick takes. */
  itemsPerTick: number;
  /** Generations one tick runs at once. */
  concurrency: number;
}

/** What the Temporal worker process reads: no auth secrets, OAuth App, slug or PORT. */
export interface WorkerConfig {
  databaseUrl: string;
  temporalAddress: string;
  githubApp: GithubAppConfig;
  /** As ApiConfig.githubPlatformInstallationId: the scheduled refresh reads public metadata with it. */
  githubPlatformInstallationId: string | null;
  repoCache: RepoCacheConfig;
  guardrails: GuardrailConfig;
  llm: LlmConfig;
  generation: GenerationConfig;
  scheduledRefresh: ScheduledRefreshConfig;
}

/** Each answer's budgets (the chat service). */
export interface ChatLimits {
  /** Model calls per answer, at least 2; the last one must call the `answer` tool, which writes the answer. */
  maxSteps: number;
  /** Once an answer's prompt passes this many tokens, the next call must answer (a soft cap). */
  maxPromptTokens: number;
  /** Earlier messages of the session sent with a question, at least 0. */
  historyMessages: number;
  /** How long one answer may run: 10 seconds to 10 minutes. */
  answerTimeoutMs: number;
  /** How long an answer waits for its checkout before it answers from the wiki alone: 1 to 45 seconds. */
  checkoutWaitMs: number;
  /** Tokens the model call that must answer may write: 1,024 to 32,768. */
  maxOutputTokens: number;
  /**
   * Tokens every other model call may write, 1,024 to 32,768: a call that may read, or answer of
   * its own accord. The answerer sends no more than `maxOutputTokens`.
   */
  maxReadingOutputTokens: number;
  /** How long the answer's text may stop growing inside its open answer call: 10 seconds to 10 minutes. */
  answerStallMs: number;
  /** Bytes read_file may return across one answer, line numbers included: at least 24,000. */
  maxReadBytes: number;
}

/** What the chat service (src/chat/server.ts) reads: no OAuth App, install slug, Temporal or PORT. */
export interface ChatConfig {
  databaseUrl: string;
  /** CHAT_PORT, default 3002: the web-app takes 3000 and rewrites the chat routes here. */
  port: number;
  /** BETTER_AUTH_URL's origin, exactly as ApiConfig.publicOrigin. CSRF checks against it. */
  publicOrigin: string;
  /** The API's BETTER_AUTH_SECRET and BETTER_AUTH_URL, which createSessionReader needs. Never log the secret. */
  session: { secret: string; baseUrl: string };
  githubApp: GithubAppConfig;
  repoCache: RepoCacheConfig;
  /** Clavis's key, what it may spend, and MASTER_KEY (an Organization's own key). */
  llm: LlmConfig;
  guardrails: { maxChatQuestionsPerOrgPerDay: number };
  chat: ChatLimits;
}

const SECOND_MS = 1_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Not configurable: idle expiry is counted in days, so hourly sweeps are plenty. */
const SWEEP_INTERVAL_MS = 60 * MINUTE_MS;

function githubAppConfig(env: z.infer<typeof githubAppEnv>): GithubAppConfig {
  return { appId: env.GITHUB_APP_ID, privateKey: env.GITHUB_APP_PRIVATE_KEY_BASE64 };
}

function guardrailConfig(env: z.infer<typeof guardrailEnv>): GuardrailConfig {
  return {
    maxRepoFiles: env.GUARDRAIL_MAX_REPO_FILES,
    maxRepoSizeKb: env.GUARDRAIL_MAX_REPO_SIZE_KB,
    maxGenerationsPerOrgPerDay: env.GUARDRAIL_MAX_GENERATIONS_PER_ORG_PER_DAY,
    maxPublicWikisPerOrgPerDay: env.GUARDRAIL_MAX_PUBLIC_WIKIS_PER_ORG_PER_DAY,
  };
}

/** Dollars as whole micro-dollars. */
function micros(dollars: number): number {
  return Math.round(dollars * 1_000_000);
}

function platformSpendConfig(env: z.infer<typeof platformSpendEnv>): PlatformSpendConfig {
  return {
    price: {
      inputUsdPerMtok:
        env.PLATFORM_LLM_INPUT_USD_PER_MTOK ?? DEFAULT_PLATFORM_PRICE.inputUsdPerMtok,
      outputUsdPerMtok:
        env.PLATFORM_LLM_OUTPUT_USD_PER_MTOK ?? DEFAULT_PLATFORM_PRICE.outputUsdPerMtok,
    },
    publicWikisDailyCapMicros: micros(env.PLATFORM_PUBLIC_WIKIS_DAILY_CAP_USD),
    orgPrivateWikisDailyBudgetMicros: micros(env.GUARDRAIL_ORG_PRIVATE_WIKIS_DAILY_BUDGET_USD),
    orgQuestionsDailyBudgetMicros: micros(env.GUARDRAIL_ORG_QUESTIONS_DAILY_BUDGET_USD),
  };
}

/**
 * A Platform model set by PLATFORM_LLM_MODEL must come with both prices: the default prices are
 * the default model's, and any other model's would be a guess. One issue per missing price.
 */
function unpricedModelIssues(env: Record<string, string | undefined>): z.core.$ZodIssue[] {
  if (emptyStringToUndefined(env.PLATFORM_LLM_MODEL) === undefined) return [];
  return PLATFORM_PRICE_VARIABLES.filter(
    (name) => emptyStringToUndefined(env[name]) === undefined,
  ).map((name) => ({
    code: "custom",
    path: [name],
    input: undefined,
    message:
      `${name} is required: PLATFORM_LLM_MODEL is set, so PLATFORM_LLM_INPUT_USD_PER_MTOK ` +
      "and PLATFORM_LLM_OUTPUT_USD_PER_MTOK must give its price in US dollars per million tokens",
  }));
}

/**
 * Parses `env` with `schema`, adding `extra` to its issues, so one ZodError names every problem.
 */
function parseWithIssues<T>(
  schema: z.ZodType<T>,
  env: Record<string, string | undefined>,
  extra: z.core.$ZodIssue[],
): T {
  const result = schema.safeParse(env);
  if (result.success && extra.length === 0) return result.data;
  throw new z.ZodError([...(result.success ? [] : result.error.issues), ...extra]);
}

/** The worker's and the chat service's cache: one root, so both share every checkout. */
function repoCacheConfig(env: z.infer<typeof repoCacheEnv>): RepoCacheConfig {
  return {
    rootDir: resolve(REPO_ROOT, env.REPO_CACHE_DIR),
    maxBytes: env.REPO_CACHE_MAX_BYTES,
    minIdleMs: env.REPO_CACHE_MIN_IDLE_MINUTES * MINUTE_MS,
    maxIdleMs: env.REPO_CACHE_MAX_IDLE_DAYS * DAY_MS,
    sweepIntervalMs: SWEEP_INTERVAL_MS,
  };
}

/**
 * Parses the variables of a process that holds the Platform Key. The provider
 * decides which variables the key needs, so it is read first. An invalid
 * provider falls back to the OpenRouter schema, whose parse then reports it
 * (each process's base spreads llmProviderEnv) together with every other
 * problem, in one error. A model set without both its prices is refused here,
 * in the same error.
 */
function parseWithPlatformKey<Base>(
  schemas: PlatformKeySchemas<Base>,
  env: Record<string, string | undefined>,
): { parsed: Base; platform: PlatformLlmConfig } {
  const unpriced = unpricedModelIssues(env);
  const chosen = llmProviderEnv.safeParse(env);
  if (chosen.success && chosen.data.PLATFORM_LLM_PROVIDER === "bedrock") {
    const parsed = parseWithIssues(schemas.bedrock, env, unpriced);
    return {
      parsed,
      platform: {
        provider: "bedrock",
        model: parsed.PLATFORM_LLM_MODEL,
        apiKey: parsed.BEDROCK_API_KEY,
        region: parsed.BEDROCK_REGION,
      },
    };
  }
  const parsed = parseWithIssues(schemas.openrouter, env, unpriced);
  return {
    parsed,
    platform: {
      provider: "openrouter",
      model: parsed.PLATFORM_LLM_MODEL,
      apiKey: parsed.PLATFORM_LLM_API_KEY,
    },
  };
}

export function parseApiConfig(env: Record<string, string | undefined>): ApiConfig {
  const parsed = apiEnv.parse(env);
  return {
    databaseUrl: parsed.DATABASE_URL,
    temporalAddress: parsed.TEMPORAL_ADDRESS,
    port: parsed.PORT,
    publicOrigin: new URL(parsed.BETTER_AUTH_URL).origin,
    auth: {
      secret: parsed.BETTER_AUTH_SECRET,
      baseUrl: parsed.BETTER_AUTH_URL,
      github: {
        clientId: parsed.GITHUB_CLIENT_ID,
        clientSecret: parsed.GITHUB_CLIENT_SECRET,
      },
    },
    githubApp: githubAppConfig(parsed),
    githubInstall: { slug: parsed.GITHUB_APP_SLUG },
    githubPlatformInstallationId: parsed.GITHUB_APP_PLATFORM_INSTALLATION_ID,
    guardrails: guardrailConfig(parsed),
    masterKey: parsed.MASTER_KEY,
  };
}

export function parseWorkerConfig(env: Record<string, string | undefined>): WorkerConfig {
  const { parsed, platform } = parseWithPlatformKey(workerEnvs, env);
  return {
    databaseUrl: parsed.DATABASE_URL,
    temporalAddress: parsed.TEMPORAL_ADDRESS,
    githubApp: githubAppConfig(parsed),
    githubPlatformInstallationId: parsed.GITHUB_APP_PLATFORM_INSTALLATION_ID,
    repoCache: repoCacheConfig(parsed),
    guardrails: guardrailConfig(parsed),
    llm: { platform, platformSpend: platformSpendConfig(parsed), masterKey: parsed.MASTER_KEY },
    generation: {
      maxPages: parsed.GENERATION_MAX_PAGES,
      pageConcurrency: parsed.GENERATION_PAGE_CONCURRENCY,
      pageMaxSteps: parsed.GENERATION_PAGE_MAX_STEPS,
      pageMaxPromptTokens: parsed.GENERATION_PAGE_MAX_PROMPT_TOKENS,
    },
    scheduledRefresh: {
      dailyCapMicros: micros(parsed.PLATFORM_SCHEDULED_REFRESH_DAILY_CAP_USD),
      publicIntervalMs: parsed.SCHEDULED_REFRESH_PUBLIC_INTERVAL_HOURS * HOUR_MS,
      visibilityIntervalMs: parsed.SCHEDULED_REFRESH_VISIBILITY_INTERVAL_HOURS * HOUR_MS,
      itemsPerTick: parsed.SCHEDULED_REFRESH_ITEMS_PER_TICK,
      concurrency: parsed.SCHEDULED_REFRESH_CONCURRENCY,
    },
  };
}

export function parseChatConfig(env: Record<string, string | undefined>): ChatConfig {
  const { parsed, platform } = parseWithPlatformKey(chatEnvs, env);
  return {
    databaseUrl: parsed.DATABASE_URL,
    port: parsed.CHAT_PORT,
    publicOrigin: new URL(parsed.BETTER_AUTH_URL).origin,
    session: { secret: parsed.BETTER_AUTH_SECRET, baseUrl: parsed.BETTER_AUTH_URL },
    githubApp: githubAppConfig(parsed),
    repoCache: repoCacheConfig(parsed),
    llm: { platform, platformSpend: platformSpendConfig(parsed), masterKey: parsed.MASTER_KEY },
    guardrails: {
      maxChatQuestionsPerOrgPerDay: parsed.GUARDRAIL_MAX_CHAT_QUESTIONS_PER_ORG_PER_DAY,
    },
    chat: {
      maxSteps: parsed.CHAT_MAX_STEPS,
      maxPromptTokens: parsed.CHAT_MAX_PROMPT_TOKENS,
      historyMessages: parsed.CHAT_HISTORY_MESSAGES,
      answerTimeoutMs: parsed.CHAT_ANSWER_TIMEOUT_SECONDS * SECOND_MS,
      checkoutWaitMs: parsed.CHAT_CHECKOUT_WAIT_SECONDS * SECOND_MS,
      maxOutputTokens: parsed.CHAT_MAX_OUTPUT_TOKENS,
      maxReadingOutputTokens: parsed.CHAT_MAX_READING_OUTPUT_TOKENS,
      answerStallMs: parsed.CHAT_ANSWER_STALL_SECONDS * SECOND_MS,
      maxReadBytes: parsed.CHAT_MAX_READ_BYTES,
    },
  };
}

/** For scripts/set-org-llm-config.ts: just the database and the master key. */
export function parseLlmAdminConfig(env: Record<string, string | undefined>): {
  databaseUrl: string;
  masterKey: Buffer;
} {
  const parsed = llmAdminEnv.parse(env);
  return { databaseUrl: parsed.DATABASE_URL, masterKey: parsed.MASTER_KEY };
}

/** For scripts/migrate.ts, the container `migrate` service: the owner's connection only. */
export function parseMigrateConfig(env: Record<string, string | undefined>): {
  migrationsUrl: string;
} {
  return { migrationsUrl: migrateEnv.parse(env).DATABASE_URL_MIGRATIONS };
}
