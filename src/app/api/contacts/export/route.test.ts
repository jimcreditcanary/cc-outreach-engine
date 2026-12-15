import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

const harness = vi.hoisted(() => {
  const sentryCapture = vi.fn();
  const state = {
    pages: [] as { data: unknown[] | null; error: { message: string } | null }[],
    probeError: null as { message: string } | null,
  };
  function query() {
    const q: Record<string, unknown> = {};
    const self = () => q;
    q.select = self;
    q.order = self;
    q.range = self;
    q.or = self;
    q.eq = self;
    q.limit = () => Promise.resolve({ data: [], error: state.probeError });
    q.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) => {
      const next = state.pages.shift() ?? { data: [], error: null };
      return Promise.resolve(next).then(resolve, reject);
    };
    return q;
  }
  return { sentryCapture, state, query };
});

vi.mock("@/lib/db/client", () => ({
  serviceClient: () => ({ from: () => harness.query() }),
}));
vi.mock("@/lib/auth/owner", () => ({
  resolveOwnerFilter: async () => null,
}));
vi.mock("@/lib/contacts/search", () => ({
  contactSearchOr: async () => null,
}));
vi.mock("@sentry/nextjs", () => ({
  captureException: harness.sentryCapture,
}));

import { GET } from "./route";

function req(): NextRequest {
  return { nextUrl: new URL("http://localhost/api/contacts/export") } as unknown as NextRequest;
}

function row(overrides: Record<string, unknown> = {}) {
  return {
    full_name: "Jane Smith",
    email: "jane@lender.co.uk",
    job_title: "CFO",
    email_status: "valid",
    status: "new",
    lead_source: "website",
    created_at: "2026-01-02T00:00:00.000Z",
    organisation: { name: "Lender Ltd" },
    ...overrides,
  };
}

describe("GET /api/contacts/export", () => {
  beforeEach(() => {
    harness.state.pages = [];
    harness.state.probeError = null;
    harness.sentryCapture.mockReset();
  });

  it("prefixes a quote when a cell starts with a spreadsheet formula", async () => {
    harness.state.pages = [{
      data: [row({ full_name: "=cmd", organisation: { name: "+1" }, job_title: "-sum", email: "@evil" })],
      error: null,
    }];

    const res = await GET(req());
    expect(res.status).toBe(200);
    const text = await res.text();
    const dataLine = text.replace(/^\uFEFF/, "").split("\r\n")[1];
    expect(dataLine?.startsWith("'=cmd,'+1,'-sum,'@evil,")).toBe(true);
  });

  it("returns 500 and reports to Sentry when a page fails, instead of a partial CSV", async () => {
    harness.state.pages = [
      { data: Array.from({ length: 1000 }, (_, i) => row({ full_name: `Person ${i}` })), error: null },
      { data: null, error: { message: "connection reset" } },
    ];

    const res = await GET(req());
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toContain("application/json");
    await expect(res.json()).resolves.toEqual({ ok: false, error: "Export failed." });
    expect(harness.sentryCapture).toHaveBeenCalledOnce();
    const reported = harness.sentryCapture.mock.calls[0]?.[0] as { message?: string };
    expect(reported.message).toBe("connection reset");
  });
});
