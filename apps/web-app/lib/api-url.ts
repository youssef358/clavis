import { z } from "zod";

/** api-service in development (its PORT default): the web-app itself takes 3000. */
export const DEFAULT_API_INTERNAL_URL = "http://localhost:3001";

/** The chat service in development (its CHAT_PORT default). */
export const DEFAULT_CHAT_INTERNAL_URL = "http://localhost:3002";

/**
 * An internal service's base URL, read from the variable `name`: http(s) only, an empty value
 * meaning the default (like api-service's variables), and no trailing slash, so callers append
 * `/api/...`.
 */
function internalUrl(name: string, fallback: string) {
  return z.preprocess(
    (value) => (value === "" ? undefined : value),
    z
      .url({ protocol: /^https?$/, error: `${name} must be an http(s) URL` })
      .default(fallback)
      .transform((url) => url.replace(/\/+$/, "")),
  );
}

const apiInternalUrl = internalUrl("API_INTERNAL_URL", DEFAULT_API_INTERNAL_URL);
const chatInternalUrl = internalUrl("CHAT_INTERNAL_URL", DEFAULT_CHAT_INTERNAL_URL);

/**
 * Where the web-app's server reaches api-service: the target of the `/api/*`
 * rewrite and of Server Component fetches.
 *
 * Kept apart from env.ts because next.config.ts needs it too, and next.config.ts
 * runs in plain Node, where importing "server-only" throws.
 */
export function parseApiInternalUrl(value: string | undefined): string {
  return apiInternalUrl.parse(value);
}

/**
 * Where Next's rewrite proxy reaches the chat service: the target of the chat rewrite, which
 * next.config.ts fixes at `next build`. Nothing reads it at run time: no Server Component calls
 * the chat service, so browsers reach it only through the rewrite.
 */
export function parseChatInternalUrl(value: string | undefined): string {
  return chatInternalUrl.parse(value);
}
