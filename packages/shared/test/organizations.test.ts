import { describe, expect, it } from "vitest";
import {
  confirmsName,
  githubLogin,
  ORGANIZATION_NAME_MAX_LENGTH,
  organizationInput,
  organizationName,
} from "../src/organizations.js";

describe("organizationName", () => {
  it("trims, and takes 1 to 100 code units", () => {
    expect(organizationName.parse("  Acme  ")).toBe("Acme");
    expect(organizationName.parse("x".repeat(ORGANIZATION_NAME_MAX_LENGTH))).toHaveLength(100);
    expect(organizationName.safeParse("x".repeat(ORGANIZATION_NAME_MAX_LENGTH + 1)).success).toBe(
      false,
    );
    expect(organizationName.safeParse("   ").success).toBe(false);
  });

  it("refuses a control character, and takes any other text", () => {
    for (const name of ["a\nb", "a\tb", "nul\u0000", "bell\u0007"]) {
      expect(organizationName.safeParse(name).success, JSON.stringify(name)).toBe(false);
    }
    expect(organizationName.parse("Café 😀 日本")).toBe("Café 😀 日本");
    expect(organizationInput.safeParse({ name: "a\nb" }).success).toBe(false);
  });
});

describe("githubLogin", () => {
  it("takes what GitHub allows, trimmed", () => {
    for (const login of ["a", "ada", "a-b", "a-b-c", "A1-b2", "x".repeat(39)]) {
      expect(githubLogin.safeParse(login).success, login).toBe(true);
    }
    expect(githubLogin.parse("  ada  ")).toBe("ada");
  });

  it("refuses hyphens at either end or doubled, 40 characters, and anything else", () => {
    for (const login of ["", "-a", "a-", "a--b", "x".repeat(40), "a b", "a_b", "é"]) {
      expect(githubLogin.safeParse(login).success, login).toBe(false);
    }
  });
});

describe("confirmsName", () => {
  it("compares the typed name and the Organization's, both trimmed", () => {
    expect(confirmsName("  Acme ", "Acme")).toBe(true);
    expect(confirmsName("Acme", " Acme  ")).toBe(true);
    expect(confirmsName("acme", "Acme")).toBe(false);
    expect(confirmsName("Acme Inc", "Acme")).toBe(false);
  });

  it("never confirms with no name typed", () => {
    expect(confirmsName(undefined, "Acme")).toBe(false);
    expect(confirmsName(null, "Acme")).toBe(false);
    expect(confirmsName("", "Acme")).toBe(false);
  });
});
