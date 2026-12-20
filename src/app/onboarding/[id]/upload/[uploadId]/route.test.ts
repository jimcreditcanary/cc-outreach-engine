import { beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  currentUser: vi.fn(),
  downloadUpload: vi.fn(),
}));

vi.mock("@/lib/auth/server", () => ({
  currentUser: harness.currentUser,
}));
vi.mock("@/lib/db/client", () => ({
  serviceClient: () => ({}),
}));
vi.mock("@/lib/onboarding/uploads", () => ({
  downloadUpload: harness.downloadUpload,
}));

import { GET } from "./route";

const SAFE_INLINE_TYPES = [
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

function req(query = ""): Request {
  return new Request(`http://localhost/onboarding/case-1/upload/up-1${query}`);
}

function params() {
  return { params: Promise.resolve({ id: "case-1", uploadId: "up-1" }) };
}

function file(overrides: { contentType?: string | null; filename?: string | null } = {}) {
  return {
    bytes: Buffer.from("file-bytes"),
    contentType: "application/pdf",
    kind: "infosec",
    filename: "policy.pdf",
    ...overrides,
  };
}

function expectSecurityHeaders(res: Response) {
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
}

describe("GET /onboarding/[id]/upload/[uploadId]", () => {
  beforeEach(() => {
    harness.currentUser.mockReset();
    harness.downloadUpload.mockReset();
    harness.currentUser.mockResolvedValue({ id: "staff-1" });
    harness.downloadUpload.mockResolvedValue(file());
  });

  it("returns 401 when the caller is not signed in", async () => {
    harness.currentUser.mockResolvedValue(null);
    const res = await GET(req(), params());
    expect(res.status).toBe(401);
    expect(harness.downloadUpload).not.toHaveBeenCalled();
  });

  it("returns 404 when the upload is missing", async () => {
    harness.downloadUpload.mockResolvedValue(null);
    const res = await GET(req(), params());
    expect(res.status).toBe(404);
  });

  it.each(SAFE_INLINE_TYPES)("serves %s inline when ?inline=1", async (contentType) => {
    harness.downloadUpload.mockResolvedValue(file({ contentType, filename: "preview.bin" }));
    const res = await GET(req("?inline=1"), params());
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(contentType);
    expect(res.headers.get("content-disposition")).toMatch(/^inline;/);
    expectSecurityHeaders(res);
    await expect(res.text()).resolves.toBe("file-bytes");
  });

  it("normalizes inline MIME types by lowercasing and dropping parameters", async () => {
    harness.downloadUpload.mockResolvedValue(file({ contentType: "Application/PDF; charset=binary" }));
    const res = await GET(req("?inline=1"), params());
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-disposition")).toMatch(/^inline;/);
    expectSecurityHeaders(res);
  });

  it.each(["text/html", "image/svg+xml", "application/javascript", "text/plain"])(
    "forces attachment and application/octet-stream for disallowed type %s even with ?inline=1",
    async (contentType) => {
      harness.downloadUpload.mockResolvedValue(file({ contentType, filename: "notes.html" }));
      const res = await GET(req("?inline=1"), params());
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/octet-stream");
      expect(res.headers.get("content-disposition")).toMatch(/^attachment;/);
      expectSecurityHeaders(res);
    },
  );

  it("forces attachment and application/octet-stream when ?inline=1 is not set", async () => {
    harness.downloadUpload.mockResolvedValue(file({ contentType: "application/pdf" }));
    const res = await GET(req(), params());
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment;/);
    expectSecurityHeaders(res);
  });

  it("always sets nosniff and a sandboxing CSP on successful upload responses", async () => {
    const inline = await GET(req("?inline=1"), params());
    expectSecurityHeaders(inline);

    harness.downloadUpload.mockResolvedValue(file({ contentType: "text/html", filename: "page.html" }));
    const blocked = await GET(req("?inline=1"), params());
    expectSecurityHeaders(blocked);

    const download = await GET(req(), params());
    expectSecurityHeaders(download);
  });

  it("preserves safe filename handling in Content-Disposition", async () => {
    harness.downloadUpload.mockResolvedValue(file({ filename: 'a/b"c.pdf' }));
    const res = await GET(req(), params());
    const disposition = res.headers.get("content-disposition") ?? "";
    expect(disposition).toContain('filename="a_bc.pdf"');
    expect(disposition).toContain("filename*=UTF-8''");
    expect(disposition).not.toContain("/");
  });
});
