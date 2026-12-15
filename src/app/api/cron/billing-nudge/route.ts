// GET /api/cron/billing-nudge — weekly notice-period + anniversary nudges to
// deal owners. CRON_SECRET-guarded.

import { serviceClient } from "@/lib/db/client";
import { runNoticeNudge } from "@/lib/billing/nudge";
import { requireSecret } from "@/lib/auth/requireSecret";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function GET(req: Request): Promise<Response> {
  const denied = requireSecret(req, "CRON_SECRET", { format: "json" });
  if (denied) return denied;
  const dryRun = new URL(req.url).searchParams.get("dry") === "1";
  const summary = await runNoticeNudge(serviceClient(), undefined, { dryRun });
  return Response.json({ ok: true, ...summary });
}
