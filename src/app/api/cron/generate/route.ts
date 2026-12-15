// Daily generate cron — drops a fresh batch of drafts into the queue every
// morning so Jim has something to review with coffee. Guarded by
// CRON_SECRET (Vercel Cron sends it as a Bearer token).

import { serviceClient } from "@/lib/db/client";
import { runGenerateBatch } from "@/lib/generate/runBatch";
import { requireSecret } from "@/lib/auth/requireSecret";

export const maxDuration = 60;


export async function GET(req: Request) {
  const denied = requireSecret(req, "CRON_SECRET");
  if (denied) return denied;
  const limit = Number(new URL(req.url).searchParams.get("limit") ?? process.env.CRON_GENERATE_BATCH ?? 10);
  const res = await runGenerateBatch(serviceClient(), limit);
  return Response.json({ ok: true, ...res });
}
