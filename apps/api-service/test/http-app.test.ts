import { format } from "node:util";
import { DrizzleQueryError } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/http/app.js";

const SEALED = "v1.iv-segment.tag-segment.ciphertext-segment";

/** A failed query as drizzle throws it: its message quotes the parameters. */
function failedQuery(reason: unknown) {
  return new DrizzleQueryError(
    'insert into "org_llm_configs" values ($1)',
    [SEALED],
    reason as Error,
  );
}

/** createApp's app with one extra route that throws `error`. */
function throwing(error: unknown) {
  const app = createApp({ auth: null, db: null });
  app.get("/boom", () => {
    throw error;
  });
  return app;
}

function logged(errors: { mock: { calls: unknown[][] } }) {
  return errors.mock.calls.map((args) => format(...args)).join("\n");
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("http app", () => {
  it("serves a health check", async () => {
    const app = createApp({ auth: null, db: null });
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("404s an unknown route", async () => {
    const app = createApp({ auth: null, db: null });
    const res = await app.request("/nope");
    expect(res.status).toBe(404);
  });
});

describe("a thrown error", () => {
  it("logs a failed query's reason only, wherever it sits in the cause chain", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const wrapped = new Error("could not save", { cause: failedQuery(new Error("deadlock")) });
    const res = await throwing(wrapped).request("/boom");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal_error" });
    expect(logged(errors)).toBe("GET /boom: a database query failed: deadlock");
  });

  it("names every address a refused connection tried", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const refused = new AggregateError([
      new Error("connect ECONNREFUSED ::1:5432"),
      new Error("connect ECONNREFUSED 127.0.0.1:5432"),
    ]);
    const res = await throwing(failedQuery(refused)).request("/boom");
    expect(res.status).toBe(500);
    expect(logged(errors)).toBe(
      "GET /boom: a database query failed: connect ECONNREFUSED ::1:5432; " +
        "connect ECONNREFUSED 127.0.0.1:5432",
    );
  });

  it("is a plain 500 otherwise, logged without the error's own fields", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const error = Object.assign(new Error("something broke"), { apiKey: "sk-or-v1-secret" });
    const res = await throwing(error).request("/boom");
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("Internal Server Error");
    const text = logged(errors);
    expect(text).toContain("GET /boom failed:");
    expect(text).toContain("something broke");
    expect(text).not.toContain("sk-or-v1-secret");
  });
});
