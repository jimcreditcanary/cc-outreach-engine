import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/client", () => ({ serviceClient: () => ({}) }));
vi.mock("@/lib/signals/refresh", () => ({
  refreshSignals: async () => ({ inserted: 0, log: [] }),
}));

import { GET } from "./route";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET /api/cron/daily auth", () => {
  it("rejects a matching query-string token and accepts the bearer header", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CRON_SECRET", "s3cret");

    const query = await GET(new Request("http://localhost/api/cron/daily?token=s3cret"));
    expect(query.status).toBe(401);

    const bearer = await GET(new Request("http://localhost/api/cron/daily", {
      headers: { authorization: "Bearer s3cret" },
    }));
    expect(bearer.status).toBe(200);
  });

  it("fails closed when CRON_SECRET is unset outside development", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CRON_SECRET", "");
    const res = await GET(new Request("http://localhost/api/cron/daily"));
    expect(res.status).toBe(500);
    await expect(res.text()).resolves.toBe("not configured");
  });
});
