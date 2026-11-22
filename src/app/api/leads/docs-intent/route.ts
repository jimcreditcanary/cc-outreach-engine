// POST /api/leads/docs-intent — start the developer-docs double opt-in. Called
// by the creditcanary.co.uk /developers form (after its Turnstile + work-email
// gates). Stores a PENDING request and emails the book-or-docs choice. No CRM
// lead is written here — that only happens when they complete the docs path.
// Same auth model as /api/leads (LEAD_API_KEY + origin allow-list + honeypot).

import { serviceClient } from "@/lib/db/client";
import { clientIp, ipRateLimited } from "@/lib/leads/ipThrottle";
import { createPendingRequest, sendLeadChoiceEmail } from "@/lib/leads/pendingRequest";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const DEFAULT_ORIGINS = ["https://creditcanary.co.uk", "https://www.creditcanary.co.uk"];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function allowedOrigins(): string[] {
  return [...DEFAULT_ORIGINS, ...(process.env.LEAD_ALLOWED_ORIGINS?.split(/\s+/).filter(Boolean) ?? [])];
}
function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") ?? "";
  const allow = allowedOrigins().includes(origin) ? origin : DEFAULT_ORIGINS[0]!;
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key",
    "Access-Control-Max-Age": "86400", Vary: "Origin",
  };
}
function json(req: Request, body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...corsHeaders(req) } });
}
function authorized(req: Request, bodyKey: string | null): boolean {
  const expected = process.env.LEAD_API_KEY;
  if (!expected) return true;
  const bearer = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  return bearer === expected || req.headers.get("x-api-key") === expected || bodyKey === expected;
}

export async function OPTIONS(req: Request): Promise<Response> {
  return new Response(null, { status: 204, headers: corsHeaders(req) });
}

export async function POST(req: Request): Promise<Response> {
  let body: Record<string, unknown> = {};
  const ctype = req.headers.get("content-type") ?? "";
  try {
    if (ctype.includes("application/json")) body = (await req.json()) as Record<string, unknown>;
    else { const form = await req.formData(); for (const [k, v] of form.entries()) body[k] = typeof v === "string" ? v : ""; }
  } catch {
    return json(req, { ok: false, error: "Invalid request body." }, 400);
  }
  const str = (k: string): string | null => {
    const v = body[k];
    return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
  };

  if (!authorized(req, str("key"))) return json(req, { ok: false, error: "Unauthorized." }, 401);
  if (str("website") || str("_gotcha")) return json(req, { ok: true });   // honeypot

  const ip = clientIp(req, str("client_ip"));
  if (ip && (await ipRateLimited(ip, "developer-docs"))) {
    return json(req, { ok: false, error: "Too many requests. Please try again shortly." }, 429);
  }

  const email = (str("email") ?? "").toLowerCase();
  if (!EMAIL_RE.test(email)) return json(req, { ok: false, error: "A valid email is required." }, 400);

  try {
    const db = serviceClient();
    const token = await createPendingRequest(db, { email, company: str("company"), clientIp: ip });
    await sendLeadChoiceEmail(db, { email, company: str("company"), token });
  } catch (e) {
    return json(req, { ok: false, error: (e as Error)?.message ?? "Could not start your request." }, 500);
  }
  return json(req, { ok: true });
}
