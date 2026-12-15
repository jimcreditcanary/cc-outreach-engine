// Send drip cron — drains approved drafts in small batches throughout the
// UK sending window. Each call honours the warm-up ramp + daily cap +
// suppressions + bounce/complaint auto-pause. Guarded by CRON_SECRET.

import { serviceClient } from "@/lib/db/client";
import { runSendBatch } from "@/lib/send/runBatch";
import { requireSecret } from "@/lib/auth/requireSecret";

export const maxDuration = 60;


export async function GET(req: Request) {
  const denied = requireSecret(req, "CRON_SECRET");
  if (denied) return denied;
  const batch = Number(new URL(req.url).searchParams.get("batch") ?? process.env.CRON_SEND_BATCH ?? 10);
  const res = await runSendBatch(serviceClient(), { batch });
  return Response.json(res);
}
