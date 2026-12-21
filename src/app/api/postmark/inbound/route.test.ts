import { afterEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /api/postmark/inbound auth", () => {
  it("rejects the query-string token Postmark used to send", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("POSTMARK_INBOUND_WEBHOOK_SECRET", "hook-secret");
    const res = await POST(new Request("http://localhost/api/postmark/inbound?token=hook-secret", {
      method: "POST",
      body: "{}",
    }));
    expect(res.status).toBe(401);
  });

  it("accepts HTTP Basic auth and then parses the body", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("POSTMARK_INBOUND_WEBHOOK_SECRET", "hook-secret");
    const basic = Buffer.from("postmark:hook-secret").toString("base64");
    const res = await POST(new Request("http://localhost/api/postmark/inbound", {
      method: "POST",
      headers: { authorization: `Basic ${basic}` },
      body: "not-json",
    }));
    expect(res.status).toBe(400);
  });
});
