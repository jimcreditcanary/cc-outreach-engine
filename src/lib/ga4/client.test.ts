import { describe, expect, it } from "vitest";
import { parseServiceAccount } from "./client";

const key = {
  type: "service_account",
  client_email: "ga4-reader@example-project.iam.gserviceaccount.com",
  private_key: "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\nSECRETMATERIAL\n-----END PRIVATE KEY-----\n",
  token_uri: "https://oauth2.googleapis.com/token",
};
const json = JSON.stringify(key);
const b64 = Buffer.from(json).toString("base64");

describe("parseServiceAccount", () => {
  it("accepts raw JSON", () => {
    const sa = parseServiceAccount(json);
    expect(sa.client_email).toBe(key.client_email);
    expect(sa.private_key).toBe(key.private_key);
    expect(sa.token_uri).toBe(key.token_uri);
  });

  it("accepts base64(JSON), the recommended Vercel format", () => {
    expect(parseServiceAccount(b64).client_email).toBe(key.client_email);
  });

  it("unescapes a private_key whose newlines were double-escaped by .env parsing", () => {
    const escaped = JSON.stringify({ ...key, private_key: key.private_key.replace(/\n/g, "\\n") });
    expect(parseServiceAccount(escaped).private_key).toBe(key.private_key);
  });

  it("tolerates the common paste mistakes: quotes, line-wrapped base64, BOM, whitespace", () => {
    expect(parseServiceAccount(`"${b64}"`).client_email).toBe(key.client_email);
    expect(parseServiceAccount(`'${b64}'`).client_email).toBe(key.client_email);
    expect(parseServiceAccount(`"${json}"`).client_email).toBe(key.client_email);
    expect(parseServiceAccount(`\n  ${b64}\n`).client_email).toBe(key.client_email);
    expect(parseServiceAccount(b64.replace(/(.{76})/g, "$1\n")).client_email).toBe(key.client_email);
    expect(parseServiceAccount(`\uFEFF${json}`).client_email).toBe(key.client_email);
    expect(parseServiceAccount(Buffer.from(`\uFEFF${json}`).toString("base64")).client_email).toBe(key.client_email);
  });

  it("rejects a value that is neither JSON nor base64, describing the shape without the content", () => {
    const value = "ga4-reader@example-project.iam.gserviceaccount.com:hunter2!";
    const err = catchErr(() => parseServiceAccount(value, "GOOGLE_APPLICATION_CREDENTIALS_JSON"));
    expect(err).toMatch(/aren't valid JSON/);
    expect(err).toMatch(/neither JSON .* nor base64/);
    expect(err).toMatch(/raw 59 chars, starts with a letter, ends with a symbol/);
    expect(err).not.toContain("hunter2");
    expect(err).not.toContain("example-project");
  });

  it("rejects truncated base64 with a parse position, never the decoded text", () => {
    const truncated = b64.slice(0, Math.floor(b64.length / 2));
    const err = catchErr(() => parseServiceAccount(truncated, "GOOGLE_APPLICATION_CREDENTIALS_JSON"));
    expect(err).toMatch(/GOOGLE_APPLICATION_CREDENTIALS_JSON did not parse/);
    expect(err).toMatch(/treated as base64 → \d+ decoded chars starting with '\{'/);
    expect(err).not.toContain("service_account");
    expect(err).not.toContain("gserviceaccount");
  });

  it("rejects base64 of something that is not JSON", () => {
    const err = catchErr(() => parseServiceAccount(Buffer.from("/Users/jim/key.json").toString("base64")));
    expect(err).toMatch(/did not parse/);
    expect(err).toMatch(/decoded chars starting with a symbol/);
    expect(err).not.toContain("/Users");
  });

  it("rejects JSON that is not a service-account key", () => {
    expect(catchErr(() => parseServiceAccount(JSON.stringify({ type: "authorized_user", client_id: "x" })))).toMatch(
      /not a service-account key: missing client_email, private_key \(type=authorized_user, keys=2\)/,
    );
    expect(catchErr(() => parseServiceAccount("[]"))).toMatch(/not a JSON object/);
    expect(catchErr(() => parseServiceAccount("null"))).toMatch(/aren.t valid JSON/);
  });

  it("never echoes the private key in any error", () => {
    const broken = JSON.stringify({ ...key, client_email: 42 });
    const err = catchErr(() => parseServiceAccount(broken));
    expect(err).toMatch(/missing client_email/);
    expect(err).not.toContain("SECRETMATERIAL");
  });
});

function catchErr(fn: () => unknown): string {
  try { fn(); } catch (e) { return e instanceof Error ? e.message : String(e); }
  throw new Error("expected a throw");
}
