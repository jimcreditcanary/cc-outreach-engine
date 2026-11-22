// Per-IP throttle for the public lead endpoints (migration 078). Shared by
// /api/leads and /api/leads/docs-intent. Applied only when a client IP is
// available. Fail-open: any DB error (incl. the table not yet migrated) returns
// false so a genuine request is never blocked.

import { serviceClient } from "../db/client";

const RATE_HOURLY = 8;
const RATE_DAILY = 25;

export function clientIp(req: Request, bodyIp: string | null): string | null {
  if (bodyIp) return bodyIp;
  const first = (req.headers.get("x-forwarded-for") ?? "").split(",")[0]?.trim();
  return first || null;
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
