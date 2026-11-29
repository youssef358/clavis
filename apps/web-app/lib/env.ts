import "server-only";
import { parseApiInternalUrl } from "./api-url";

export interface ServerEnv {
  /** API_INTERNAL_URL: api-service as this server reaches it, without a trailing slash. */
  apiInternalUrl: string;
  /**
   * LEGAL_CONTACT_EMAIL: where the privacy policy and the terms send questions and deletion
   * requests; null when unset, and the pages then say no address is published yet.
   */
  legalContactEmail: string | null;
}

/** One address: no spaces or angle brackets, an "@", and a dot in the domain. */
const EMAIL_ADDRESS = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

/**
 * LEGAL_CONTACT_EMAIL as the pages show it: null when unset or blank, the address without the
 * spaces around it, or an error naming the variable for anything that is not one address.
 */
export function parseLegalContactEmail(value: string | undefined): string | null {
  const address = value?.trim() ?? "";
  if (address === "") return null;
  if (!EMAIL_ADDRESS.test(address)) {
    throw new Error(`LEGAL_CONTACT_EMAIL must be one email address, got ${JSON.stringify(value)}.`);
  }
  return address;
}

/**
 * The web-app's server-side settings, read when the server starts (never fixed by `next build`).
 * It reads its own variables and never api-service's: Next loads `.env*` files from apps/web-app
 * only (apps/web-app/.env.example lists them), and each has a default that fits local
 * development.
 */
export function parseServerEnv(env: Readonly<Record<string, string | undefined>>): ServerEnv {
  return {
    apiInternalUrl: parseApiInternalUrl(env.API_INTERNAL_URL),
    legalContactEmail: parseLegalContactEmail(env.LEGAL_CONTACT_EMAIL),
  };
}

/** Parsed once, when a server module first imports it: a bad value fails the first request. */
export const serverEnv: ServerEnv = parseServerEnv(process.env);
