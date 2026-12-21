import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET /api/deals/enterprise-digest auth", () => {
  it("rejects a query-string token", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DEALS_API_KEY", "deals-key");
    const res = await GET(new Request("http://localhost/api/deals/enterprise-digest?token=deals-key&notes=1"));
    expect(res.status).toBe(401);
    await expect(res.text()).resolves.toBe("unauthorized");
  });

  it("fails closed when the key is unset outside development", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DEALS_API_KEY", "");
    const res = await GET(new Request("http://localhost/api/deals/enterprise-digest"));
    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({ error: "not configured" });
  });
});
