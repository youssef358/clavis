// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/healthz/route";

describe("GET /healthz", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("answers a plain, uncached ok", async () => {
    const response = GET();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("never calls api-service, so a down API leaves the web container healthy", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    GET();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
