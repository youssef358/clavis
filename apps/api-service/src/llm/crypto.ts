import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Sealing for secrets stored in the database — today an Organization's LLM API key.
 *
 * Format: `v1.<iv>.<tag>.<ciphertext>`, each segment base64url, AES-256-GCM under the
 * MASTER_KEY with a fresh random 12-byte IV per seal. GCM authenticates as well as
 * encrypts, so a wrong master key or a single altered byte makes `openSecret` throw
 * instead of returning garbage that would be sent to a provider as a key. The `v1`
 * prefix leaves room to rotate the scheme without guessing which rows use which.
 */
const VERSION = "v1";
const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

function assertMasterKey(masterKey: Buffer): void {
  if (masterKey.length !== KEY_BYTES) {
    throw new Error(`The master key must be ${KEY_BYTES} bytes, got ${masterKey.length}.`);
  }
}

/**
 * Buffer.from(s, "base64url") silently skips characters outside the alphabet, so a
 * mangled segment would decode to *something*. Requiring the canonical round trip
 * makes "every segment decodes" an actual check.
 */
function decodeSegment(segment: string, name: string): Buffer {
  const bytes = Buffer.from(segment, "base64url");
  if (bytes.toString("base64url") !== segment) {
    throw new Error(`Sealed secret is malformed: its ${name} is not base64url.`);
  }
  return bytes;
}

export function sealSecret(plaintext: string, masterKey: Buffer): string {
  assertMasterKey(masterKey);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, masterKey, iv, { authTagLength: TAG_BYTES });
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv, tag, ciphertext].map((part) => part.toString("base64url")).join(".");
}

export function openSecret(sealed: string, masterKey: Buffer): string {
  assertMasterKey(masterKey);
  const segments = sealed.split(".");
  if (segments.length !== 4 || segments[0] !== VERSION) {
    throw new Error(`Sealed secret is not in the ${VERSION} format.`);
  }
  const [, ivText, tagText, ciphertextText] = segments as [string, string, string, string];
  const iv = decodeSegment(ivText, "IV");
  const tag = decodeSegment(tagText, "auth tag");
  const ciphertext = decodeSegment(ciphertextText, "ciphertext");
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new Error("Sealed secret is malformed: wrong IV or auth tag length.");
  }

  const decipher = createDecipheriv(ALGORITHM, masterKey, iv, { authTagLength: TAG_BYTES });
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch (error) {
    // GCM's "unable to authenticate data": the MASTER_KEY changed or the row was altered.
    throw new Error("Sealed secret failed authentication: wrong master key or tampered data.", {
      cause: error,
    });
  }
}
