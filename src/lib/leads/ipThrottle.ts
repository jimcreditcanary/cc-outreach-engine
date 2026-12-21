// Per-IP throttle for the public lead endpoints (migration 078). Shared by
// /api/leads and /api/leads/docs-intent. Applied only when a client IP is
// available. Fail-open: any DB error (incl. the table not yet migrated) returns
// false so a genuine request is never blocked.
//
// The platform IP is x-vercel-forwarded-for, then x-real-ip. x-forwarded-for
// is not used: a client can set it. body client_ip is trusted only when the
// caller also sends X-CC-Edge-Secret matching LEAD_S2S_SECRET. LEAD_API_KEY
// is public (it ships in the marketing site) and is not that credential.

import { edgeCallerTrusted } from "../auth/requireSecret";
import { serviceClient } from "../db/client";

const RATE_HOURLY = 8;
const RATE_DAILY = 25;

function plausibleIp(value: string): boolean {
  if (value.length > 64 || /\s/.test(value)) return false;
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(value)) {
    return value.split(".").every((part) => Number(part) <= 255);
  }
  return /^[0-9a-f:]+$/i.test(value) && value.includes(":");
}

function platformIp(req: Request): string | null {
  const vercel = req.headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim() ?? "";
  if (vercel && plausibleIp(vercel)) return vercel;
  const real = req.headers.get("x-real-ip")?.trim() ?? "";
  if (real && plausibleIp(real)) return real;
  return null;
}

export function clientIp(req: Request, bodyIp: string | null): string | null {
  if (bodyIp && plausibleIp(bodyIp) && edgeCallerTrusted(req)) return bodyIp;
  return platformIp(req);
}

/** True when the IP is over its hourly/daily cap and should be rejected.
 *  Records the hit otherwise. */
export async function ipRateLimited(ip: string, source: string | null): Promise<boolean> {
  try {
    const db = serviceClient();
    const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
    const { data, error } = await db
      .from("lead_ip_hits").select("created_at").eq("ip", ip).gte("created_at", dayAgo);
    if (error) return false;
    const rows = (data ?? []) as { created_at: string }[];
    if (rows.length >= RATE_DAILY) return true;
    const hourAgo = Date.now() - 3_600_000;
    if (rows.filter((r) => new Date(r.created_at).getTime() >= hourAgo).length >= RATE_HOURLY) return true;
    await db.from("lead_ip_hits").insert({ ip, source });
    return false;
  } catch {
    return false;
  }
}
