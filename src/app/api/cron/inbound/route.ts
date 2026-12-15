// Inbound follow-up drafting job. Processes pending inbound_followups
// (download / enquiry / abandonment) into personalised, event-aware drafts in
// the review queue. Runs frequently so warm inbound gets a prompt follow-up.
// Guarded by CRON_SECRET (Vercel Cron sends a Bearer token).

import { serviceClient } from "@/lib/db/client";
import { runInboundFollowups } from "@/lib/mailer/inbound";
import { requireSecret } from "@/lib/auth/requireSecret";

export const dynamic = "force-dynamic";
export const maxDuration = 300;


export async function GET(req: Request) {
  const denied = requireSecret(req, "CRON_SECRET");
  if (denied) return denied;
  const res = await runInboundFollowups(serviceClient(), { limit: 15 });
  return Response.json({ ok: true, ...res });
}
