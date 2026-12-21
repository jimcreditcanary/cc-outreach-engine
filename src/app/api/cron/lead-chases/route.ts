// Daily lead-invite chase job. Sends the 48h / 7-day follow-ups to invited leads
// who haven't booked a call or opted for sandbox. No-op until LEAD_INVITE_ENABLED
// is "true". Guarded by CRON_SECRET (Vercel Cron sends a Bearer token).

import { serviceClient } from "@/lib/db/client";
import { runLeadChases } from "@/lib/leads/chase";
import { requireSecret } from "@/lib/auth/requireSecret";

export const dynamic = "force-dynamic";
export const maxDuration = 120;


export async function GET(req: Request) {
  const denied = requireSecret(req, "CRON_SECRET");
  if (denied) return denied;
  const res = await runLeadChases(serviceClient());
  return Response.json({ ok: true, ...res });
}
