import { afterEach, describe, expect, it, vi } from "vitest";
import { clientIp } from "./ipThrottle";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("clientIp", () => {
  it("uses the platform IP and ignores a client_ip supplied in the body", () => {
    vi.stubEnv("LEAD_S2S_SECRET", "edge-secret");
    const req = new Request("http://localhost/api/leads", {
      headers: {
        "x-vercel-forwarded-for": "203.0.113.5, 198.51.100.1",
        "x-forwarded-for": "1.1.1.1",
      },
    });
    expect(clientIp(req, "198.51.100.9")).toBe("203.0.113.5");
  });

  it("trusts body client_ip only for a caller that presents the separate edge secret", () => {
    vi.stubEnv("LEAD_S2S_SECRET", "edge-secret");
    const req = new Request("http://localhost/api/leads", {
      headers: {
        "x-vercel-forwarded-for": "203.0.113.5",
        "x-cc-edge-secret": "edge-secret",
      },
    });
    expect(clientIp(req, "198.51.100.9")).toBe("198.51.100.9");
  });

  it("does not trust body client_ip when the edge secret is unset, even if a header is sent", () => {
    vi.stubEnv("LEAD_S2S_SECRET", "");
    const req = new Request("http://localhost/api/leads", {
      headers: {
        "x-real-ip": "203.0.113.8",
        "x-forwarded-for": "1.1.1.1",
        "x-cc-edge-secret": "anything",
      },
    });
    expect(clientIp(req, "198.51.100.9")).toBe("203.0.113.8");
  });

  it("ignores a spoofable x-forwarded-for when no platform IP is present", () => {
    const req = new Request("http://localhost/api/leads", {
      headers: { "x-forwarded-for": "1.1.1.1" },
    });
    expect(clientIp(req, null)).toBeNull();
  });

  it("rejects a body value that is not an IP address", () => {
    vi.stubEnv("LEAD_S2S_SECRET", "edge-secret");
    const req = new Request("http://localhost/api/leads", {
      headers: {
        "x-real-ip": "203.0.113.8",
        "x-cc-edge-secret": "edge-secret",
      },
    });
    expect(clientIp(req, "not an ip")).toBe("203.0.113.8");
    expect(clientIp(req, "2001:db8::1")).toBe("2001:db8::1");
  });
});
