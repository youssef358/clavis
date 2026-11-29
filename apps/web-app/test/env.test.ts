// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_API_INTERNAL_URL,
  DEFAULT_CHAT_INTERNAL_URL,
  parseApiInternalUrl,
  parseChatInternalUrl,
} from "@/lib/api-url";
import { parseServerEnv } from "@/lib/env";

describe("API_INTERNAL_URL", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("defaults to api-service's development port, 3001", () => {
    expect(DEFAULT_API_INTERNAL_URL).toBe("http://localhost:3001");
    expect(parseServerEnv({}).apiInternalUrl).toBe("http://localhost:3001");
  });

  it("treats an empty value as unset, like api-service's variables", () => {
    expect(parseServerEnv({ API_INTERNAL_URL: "" }).apiInternalUrl).toBe("http://localhost:3001");
  });

  it("takes an explicit URL", () => {
    expect(parseServerEnv({ API_INTERNAL_URL: "http://api:3001" }).apiInternalUrl).toBe(
      "http://api:3001",
    );
  });

  it("drops trailing slashes, so callers can append /api/...", () => {
    expect(parseApiInternalUrl("http://api:3001/")).toBe("http://api:3001");
    expect(parseApiInternalUrl("https://api.example.com//")).toBe("https://api.example.com");
  });

  it.each(["not a url", "localhost:3001", "ftp://api:21", "file:///etc/passwd"])(
    "rejects %j",
    (value) => {
      expect(() => parseApiInternalUrl(value)).toThrow(/API_INTERNAL_URL/);
    },
  );

  it("parses process.env once, when the module is first imported", async () => {
    vi.stubEnv("API_INTERNAL_URL", "http://api.internal:4000/");
    vi.resetModules();
    const { serverEnv } = await import("@/lib/env");
    expect(serverEnv).toEqual({
      apiInternalUrl: "http://api.internal:4000",
      legalContactEmail: null,
    });
  });
});

describe("CHAT_INTERNAL_URL", () => {
  it("defaults to the chat service's development port, 3002", () => {
    expect(DEFAULT_CHAT_INTERNAL_URL).toBe("http://localhost:3002");
    expect(parseChatInternalUrl(undefined)).toBe("http://localhost:3002");
  });

  it("treats an empty value as unset, like api-service's variables", () => {
    expect(parseChatInternalUrl("")).toBe("http://localhost:3002");
  });

  it("takes an explicit URL and drops trailing slashes, so the rewrite can append /api/...", () => {
    expect(parseChatInternalUrl("http://chat:3002")).toBe("http://chat:3002");
    expect(parseChatInternalUrl("http://127.0.0.1:3902/")).toBe("http://127.0.0.1:3902");
    expect(parseChatInternalUrl("https://chat.example.com//")).toBe("https://chat.example.com");
  });

  it.each(["not a url", "localhost:3002", "ftp://chat:21", "file:///etc/passwd"])(
    "rejects %j",
    (value) => {
      expect(() => parseChatInternalUrl(value)).toThrow(/CHAT_INTERNAL_URL/);
    },
  );

  it("is no setting of the server: no Server Component calls the chat service", () => {
    expect(parseServerEnv({ CHAT_INTERNAL_URL: "http://chat:3002" })).toEqual({
      apiInternalUrl: "http://localhost:3001",
      legalContactEmail: null,
    });
  });
});

describe("LEGAL_CONTACT_EMAIL", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each([undefined, "", "   "])("is no address when unset or empty (%j)", (value) => {
    expect(parseServerEnv({ LEGAL_CONTACT_EMAIL: value }).legalContactEmail).toBeNull();
  });

  it("takes an address, without the spaces around it", () => {
    expect(
      parseServerEnv({ LEGAL_CONTACT_EMAIL: " privacy@clavis.example " }).legalContactEmail,
    ).toBe("privacy@clavis.example");
  });

  it.each([
    "privacy",
    "privacy@",
    "@clavis.example",
    "privacy@clavis",
    "privacy@<the domain>",
    "a b@c.d",
  ])("rejects %j, naming the variable", (value) => {
    expect(() => parseServerEnv({ LEGAL_CONTACT_EMAIL: value })).toThrow(/LEGAL_CONTACT_EMAIL/);
  });

  it("is read from process.env when the server starts, not fixed at build", async () => {
    vi.stubEnv("LEGAL_CONTACT_EMAIL", "privacy@clavis.example");
    vi.resetModules();
    const { serverEnv } = await import("@/lib/env");
    expect(serverEnv.legalContactEmail).toBe("privacy@clavis.example");
  });
});
