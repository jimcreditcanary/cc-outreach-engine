// Shared-secret checks for cron routes, Postmark webhooks and the lead API.
//
// Fail closed outside local development: a missing env var is a 500
// "not configured", not an open endpoint. Development (`next dev`) still
// allows the request so local work does not need every secret set.
//
// Comparison is timing-safe. The secret is read only from a header.
// Query-string tokens are ignored because they land in access logs.

import { createHash, timingSafeEqual } from "node:crypto";

export type SecretResult =
  | { ok: true }
  | { ok: false; status: 401 | 500; reason: "unauthorized" | "not configured" };

/** SHA-256 both sides so timingSafeEqual always sees equal-length buffers. */
export function secretsMatch(presented: string, expected: string): boolean {
  const a = createHash("sha256").update(presented, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

function configuredSecret(envName: string): string | undefined {
  const value = process.env[envName];
  return value ? value : undefined;
}

function missingSecret(): SecretResult {
  if (process.env.NODE_ENV === "development") return { ok: true };
  return { ok: false, status: 500, reason: "not configured" };
}

export function bearerToken(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (!auth) return null;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  const token = match?.[1]?.trim();
  return token ? token : null;
}

export function checkBearerSecret(req: Request, envName: string): SecretResult {
  const expected = configuredSecret(envName);
  if (!expected) return missingSecret();
  const presented = bearerToken(req);
  if (presented !== null && secretsMatch(presented, expected)) return { ok: true };
  return { ok: false, status: 401, reason: "unauthorized" };
}

/** Null when the request may proceed. Text body by default; JSON for API routes. */
export function requireSecret(
  req: Request,
  envName: string,
  opts?: { format?: "text" | "json" },
): Response | null {
  const result = checkBearerSecret(req, envName);
  if (result.ok) return null;
  if (opts?.format === "json") {
    return Response.json({ ok: false, error: result.reason }, { status: result.status });
  }
  return new Response(result.reason, { status: result.status });
}

/**
 * Postmark HTTP Basic auth. Configure the webhook with a username of
 * "postmark" and the password set to POSTMARK_INBOUND_WEBHOOK_SECRET.
 * The username is not checked. The URL must not carry the secret.
 */
export function requirePostmarkSecret(req: Request): Response | null {
  const expected = configuredSecret("POSTMARK_INBOUND_WEBHOOK_SECRET");
  if (!expected) {
    const missing = missingSecret();
    if (missing.ok) return null;
    return new Response(missing.reason, { status: missing.status });
  }
  const header = req.headers.get("authorization")?.trim() ?? "";
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header);
  const decoded = match ? Buffer.from(match[1]!, "base64").toString("utf8") : "";
  const colon = decoded.indexOf(":");
  const password = colon >= 0 ? decoded.slice(colon + 1) : "";
  if (password && secretsMatch(password, expected)) return null;
  return new Response("unauthorized", { status: 401 });
}

/**
 * LEAD_API_KEY. The marketing site is static, so the key is visible in
 * browser JS; it is still required outside development. Accepted as
 * Authorization: Bearer, X-API-Key, or the JSON/form `key` field.
 * A query-string token is not accepted.
 */
export function checkLeadKey(req: Request, bodyKey: string | null): SecretResult {
  const expected = configuredSecret("LEAD_API_KEY");
  if (!expected) return missingSecret();
  const bearer = bearerToken(req);
  const header = req.headers.get("x-api-key");
  let ok = false;
  if (bearer !== null) ok = secretsMatch(bearer, expected) || ok;
  if (header) ok = secretsMatch(header, expected) || ok;
  if (bodyKey) ok = secretsMatch(bodyKey, expected) || ok;
  return ok ? { ok: true } : { ok: false, status: 401, reason: "unauthorized" };
}

/** True when the caller presents LEAD_S2S_SECRET, a key that is not the public lead key. */
export function edgeCallerTrusted(req: Request): boolean {
  const expected = configuredSecret("LEAD_S2S_SECRET");
  if (!expected) return false;
  const presented = req.headers.get("x-cc-edge-secret");
  if (!presented) return false;
  return secretsMatch(presented, expected);
}
