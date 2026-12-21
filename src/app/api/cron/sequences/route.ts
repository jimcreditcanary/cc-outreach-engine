// Hourly sequences engine tick — advances every active sequence-contact,
// creates due actions, queues AI drafts for email steps. Guarded by
// CRON_SECRET, same shape as the other crons.

import { serviceClient } from "@/lib/db/client";
import { advanceAllSequences } from "@/lib/sequences/engine";
import { requireSecret } from "@/lib/auth/requireSecret";

// Engine generates one AI draft per due email step — give it runway.
export const maxDuration = 60;


export async function GET(req: Request) {
  const denied = requireSecret(req, "CRON_SECRET");
  if (denied) return denied;
  const res = await advanceAllSequences(serviceClient());
  return Response.json({ ok: true, ...res });
}
