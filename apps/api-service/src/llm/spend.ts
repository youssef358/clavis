import { and, eq, gt, isNull, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { PlatformPrice } from "../config.js";
import { withOrgContext, type Db } from "../db/client.js";
import { chatMessages, wikiRevisions } from "../db/schema.js";
import type { TokenUsage } from "./usage.js";

/**
 * What Clavis's key has spent, read from the token usage Clavis already records on Wiki Revisions
 * and answers: no table holds money. Each sum adds the window's input and output tokens in the
 * database and prices the totals once (costMicros), in whole micro-dollars.
 *
 * A window is the 24 hours before `now`, and only its lower bound is applied, as countRecentRuns
 * does: `created_at` comes from the database clock, and an upper bound at the caller's `now`
 * would let a little clock skew hide a row that was just written. A revision counts at its
 * creation time whatever its status, so a Generation still running counts page by page as
 * recordUsage adds to it.
 */

/** Every limit on Clavis's key counts spend over a rolling window this long. */
export const SPEND_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Millionths of a micro-dollar in one micro-dollar. */
const MILLIONTHS = 1_000_000n;

/**
 * A price in US dollars per million tokens, which is micro-dollars per token, as whole millionths
 * of a micro-dollar per token: exact for any price given to six decimal places, and rounded up for
 * one given to more, so spend is never undercounted.
 *
 * A six-decimal price times a million is a whole number give or take a floating-point error
 * (0.07 gives 70000.00000000001), which rounding up would turn into one more. So the nearest whole
 * number is kept when it is the price exactly, which dividing it back by a million tells, and the
 * product is rounded up otherwise.
 */
function millionthsPerToken(usdPerMtok: number): bigint {
  const scaled = usdPerMtok * 1_000_000;
  const nearest = Math.round(scaled);
  return BigInt(nearest / 1_000_000 === usdPerMtok ? nearest : Math.ceil(scaled));
}

/** A token count as a whole number, as recordUsage stores it. */
function tokens(count: number): bigint {
  if (!Number.isFinite(count)) throw new Error(`invalid token count: ${count}`);
  return BigInt(Math.max(0, Math.round(count)));
}

/**
 * What `usage` costs at `price`, in micro-dollars, rounded up to a whole one so spend is never
 * undercounted. Computed in integers, so no floating-point error ever rounds a whole amount up.
 */
export function costMicros(
  usage: Pick<TokenUsage, "inputTokens" | "outputTokens">,
  price: PlatformPrice,
): number {
  const millionths =
    tokens(usage.inputTokens) * millionthsPerToken(price.inputUsdPerMtok) +
    tokens(usage.outputTokens) * millionthsPerToken(price.outputUsdPerMtok);
  return Number((millionths + MILLIONTHS - 1n) / MILLIONTHS);
}

/** `count` from the usage column `usage`, summed; a missing or null usage counts 0. */
function summed(usage: AnyPgColumn, count: "inputTokens" | "outputTokens"): SQL<number> {
  return sql<number>`coalesce(sum((${usage} ->> ${count}::text)::numeric), 0)`.mapWith(Number);
}

/** The input and output tokens of a usage column, summed over the rows a query selects. */
function totals(usage: AnyPgColumn) {
  return { inputTokens: summed(usage, "inputTokens"), outputTokens: summed(usage, "outputTokens") };
}

/**
 * Rows paid for by Clavis's key. A literal, not a parameter: a generic plan, which a prepared
 * statement switches to after a few runs, can then still prove this predicate implies the partial
 * indexes', which hold those rows alone.
 */
function onClavisKey(keySource: AnyPgColumn): SQL {
  return sql`${keySource} = 'platform'`;
}

/** Only answers, as a literal for the same reason as onClavisKey. */
const IS_ANSWER: SQL = sql`${chatMessages.role} = 'assistant'`;

function windowStart(now: Date): Date {
  return new Date(now.getTime() - SPEND_WINDOW_MS);
}

/**
 * Which daily cap pays for a public revision on Clavis's key: the one members' adds and Refreshes
 * share, or the scheduled refresh's own.
 */
export type PublicBudget = "members" | "schedule";

/** A public revision's budget, as a literal for the same reason as onClavisKey. */
function paidFrom(budget: PublicBudget): SQL {
  return budget === "schedule"
    ? sql`${wikiRevisions.scheduleBudget}`
    : sql`NOT ${wikiRevisions.scheduleBudget}`;
}

/**
 * What public wikis paid from `budget` cost Clavis's key in the 24 hours before `now`, for the
 * whole Platform: every such public revision created in the window, whatever its status. Read in
 * the platform context, where no Organization's revision is visible
 * (wiki_revisions_public_created_idx).
 */
export async function publicWikiSpentMicros(
  db: Db,
  price: PlatformPrice,
  budget: PublicBudget,
  now: Date = new Date(),
): Promise<number> {
  const [row] = await withOrgContext(db, null, (tx) =>
    tx
      .select(totals(wikiRevisions.tokenUsage))
      .from(wikiRevisions)
      .where(
        and(
          isNull(wikiRevisions.orgId),
          gt(wikiRevisions.createdAt, windowStart(now)),
          paidFrom(budget),
        ),
      ),
  );
  return costMicros(row ?? { inputTokens: 0, outputTokens: 0 }, price);
}

/**
 * What the Organization's private wikis cost Clavis's key in the 24 hours before `now`: its
 * revisions created in the window whose key_source is "platform", whatever their status. Read in
 * its own context (wiki_revisions_org_platform_created_idx).
 */
export async function orgPrivateWikiSpentMicros(
  db: Db,
  orgId: string,
  price: PlatformPrice,
  now: Date = new Date(),
): Promise<number> {
  const [row] = await withOrgContext(db, orgId, (tx) =>
    tx
      .select(totals(wikiRevisions.tokenUsage))
      .from(wikiRevisions)
      .where(
        and(
          eq(wikiRevisions.orgId, orgId),
          onClavisKey(wikiRevisions.keySource),
          gt(wikiRevisions.createdAt, windowStart(now)),
        ),
      ),
  );
  return costMicros(row ?? { inputTokens: 0, outputTokens: 0 }, price);
}

/**
 * What the Organization's questions cost Clavis's key in the 24 hours before `now`: its answers
 * stored in the window whose key_source is "platform", about public and private repositories
 * alike. A question calls no model, so only answers count. Read in its own context
 * (chat_messages_org_platform_answers_idx).
 */
export async function orgQuestionSpentMicros(
  db: Db,
  orgId: string,
  price: PlatformPrice,
  now: Date = new Date(),
): Promise<number> {
  const [row] = await withOrgContext(db, orgId, (tx) =>
    tx
      .select(totals(chatMessages.tokenUsage))
      .from(chatMessages)
      .where(
        and(
          eq(chatMessages.orgId, orgId),
          IS_ANSWER,
          onClavisKey(chatMessages.keySource),
          gt(chatMessages.createdAt, windowStart(now)),
        ),
      ),
  );
  return costMicros(row ?? { inputTokens: 0, outputTokens: 0 }, price);
}
