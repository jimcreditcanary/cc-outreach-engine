import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkBearerSecret,
  checkLeadKey,
  requirePostmarkSecret,
  requireSecret,
  secretsMatch,
} from "./requireSecret";

afterEach(() => {
  vi.unstubAllEnvs();
});

function bearer(token: string, url = "http://localhost/api/cron/daily"): Request {
  return new Request(url, { headers: { authorization: `Bearer ${token}` } });
}

describe("secretsMatch", () => {
  it("matches equal strings and rejects different lengths without throwing", () => {
    expect(secretsMatch("cron-secret", "cron-secret")).toBe(true);
    expect(secretsMatch("cron-secret", "cron-secre")).toBe(false);
    expect(secretsMatch("a", "cron-secret-value")).toBe(false);
  });
});

describe("requireSecret", () => {
  it("fails closed with 500 when the env var is unset outside development", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CRON_SECRET", "");
    const denied = requireSecret(new Request("http://localhost/api/cron/daily"), "CRON_SECRET");
    expect(denied?.status).toBe(500);
    expect(denied?.text()).resolves.toBe("not configured");
  });

  it("allows the request in development when the env var is unset", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("CRON_SECRET", "");
    expect(requireSecret(new Request("http://localhost/api/cron/daily"), "CRON_SECRET")).toBeNull();
  });

  it("accepts the bearer header with a timing-safe compare and ignores the query string", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CRON_SECRET", "s3cret");
    expect(requireSecret(bearer("s3cret"), "CRON_SECRET")).toBeNull();
    expect(requireSecret(bearer("nope"), "CRON_SECRET")?.status).toBe(401);

    const viaQuery = new Request("http://localhost/api/cron/daily?token=s3cret");
    expect(requireSecret(viaQuery, "CRON_SECRET")?.status).toBe(401);
    expect(checkBearerSecret(viaQuery, "CRON_SECRET")).toEqual({
      ok: false,
      status: 401,
      reason: "unauthorized",
    });
  });

  it("returns JSON for callers that already speak JSON", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CRON_SECRET", "s3cret");
    const denied = requireSecret(bearer("nope"), "CRON_SECRET", { format: "json" });
    expect(denied?.status).toBe(401);
    await expect(denied?.json()).resolves.toEqual({ ok: false, error: "unauthorized" });
  });
});

describe("requirePostmarkSecret", () => {
  it("accepts HTTP Basic auth and rejects the query-string token", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("POSTMARK_INBOUND_WEBHOOK_SECRET", "hook-secret");
    const basic = Buffer.from("postmark:hook-secret").toString("base64");
    const ok = new Request("http://localhost/api/postmark/inbound?token=hook-secret", {
      headers: { authorization: `Basic ${basic}` },
    });
    expect(requirePostmarkSecret(ok)).toBeNull();

    const queryOnly = new Request("http://localhost/api/postmark/inbound?token=hook-secret");
    const denied = requirePostmarkSecret(queryOnly);
    expect(denied?.status).toBe(401);
    await expect(denied?.text()).resolves.toBe("unauthorized");
  });

  it("fails closed when the Postmark secret is unset outside development", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("POSTMARK_INBOUND_WEBHOOK_SECRET", "");
    const denied = requirePostmarkSecret(new Request("http://localhost/api/postmark/webhook"));
    expect(denied?.status).toBe(500);
    await expect(denied?.text()).resolves.toBe("not configured");
  });
});

describe("checkLeadKey", () => {
  it("fails closed when LEAD_API_KEY is unset outside development", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("LEAD_API_KEY", "");
    expect(checkLeadKey(new Request("http://localhost/api/leads"), null)).toEqual({
      ok: false,
      status: 500,
      reason: "not configured",
    });
  });

  it("accepts bearer, X-API-Key or the body key, and ignores a query token", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("LEAD_API_KEY", "public-key");
    expect(checkLeadKey(bearer("public-key", "http://localhost/api/leads"), null).ok).toBe(true);
    expect(checkLeadKey(new Request("http://localhost/api/leads", {
      headers: { "x-api-key": "public-key" },
    }), null).ok).toBe(true);
    expect(checkLeadKey(new Request("http://localhost/api/leads"), "public-key").ok).toBe(true);
    expect(checkLeadKey(new Request("http://localhost/api/leads?token=public-key"), null)).toEqual({
      ok: false,
      status: 401,
      reason: "unauthorized",
    });
  });
});
