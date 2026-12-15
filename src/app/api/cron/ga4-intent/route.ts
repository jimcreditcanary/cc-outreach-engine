// GA4 high-intent ingestion (hourly). Pulls site visits by cc_cid and raises
// high-intent HubSpot tasks for engaged contacts. Guarded by CRON_SECRET.

import { serviceClient } from "@/lib/db/client";
import { runGa4Intent } from "@/lib/mailer/intent";
import { requireSecret } from "@/lib/auth/requireSecret";

export const dynamic = "force-dynamic";
export const maxDuration = 300;


export async function GET(req: Request) {
  const denied = requireSecret(req, "CRON_SECRET");
  if (denied) return denied;
  const res = await runGa4Intent(serviceClient(), {});
  return Response.json({ ok: true, ...res });
}
