import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { openSecret, sealSecret } from "../src/llm/crypto.js";

const KEY = randomBytes(32);
const SECRET = "sk-or-v1-0123456789abcdef";

/** Flips one bit in the ciphertext segment and re-encodes it canonically. */
function tamper(sealed: string): string {
  const [version, iv, tag, ciphertext] = sealed.split(".") as [string, string, string, string];
  const bytes = Buffer.from(ciphertext, "base64url");
  bytes[0] = bytes[0]! ^ 0x01;
  return [version, iv, tag, bytes.toString("base64url")].join(".");
}

describe("sealSecret / openSecret", () => {
  it("round-trips a secret in the v1 format", () => {
    const sealed = sealSecret(SECRET, KEY);
    expect(sealed).toMatch(/^v1\.[\w-]+\.[\w-]+\.[\w-]+$/);
    expect(sealed).not.toContain(SECRET);
    expect(openSecret(sealed, KEY)).toBe(SECRET);
  });

  it("never seals the same plaintext twice the same way (random IV)", () => {
    const first = sealSecret(SECRET, KEY);
    const second = sealSecret(SECRET, KEY);
    expect(first).not.toBe(second);
    expect(openSecret(second, KEY)).toBe(SECRET);
  });

  it("refuses to open with a different master key", () => {
    const sealed = sealSecret(SECRET, KEY);
    expect(() => openSecret(sealed, randomBytes(32))).toThrow(/failed authentication/);
  });

  it("refuses a sealed secret with a flipped ciphertext bit", () => {
    expect(() => openSecret(tamper(sealSecret(SECRET, KEY)), KEY)).toThrow(/failed authentication/);
  });

  it("refuses an unknown version prefix and malformed segments", () => {
    const sealed = sealSecret(SECRET, KEY);
    expect(() => openSecret(sealed.replace(/^v1\./, "v2."), KEY)).toThrow(/v1 format/);
    expect(() => openSecret("v1.only-three.parts", KEY)).toThrow(/v1 format/);
    const [version, iv, tag, ciphertext] = sealed.split(".");
    expect(() => openSecret([version, iv, tag, `${ciphertext}!`].join("."), KEY)).toThrow(
      /not base64url/,
    );
  });

  it("refuses a master key that is not 32 bytes", () => {
    expect(() => sealSecret(SECRET, randomBytes(16))).toThrow(/32 bytes/);
  });
});
