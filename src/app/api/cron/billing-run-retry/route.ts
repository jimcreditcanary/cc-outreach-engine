// GET /api/cron/billing-run-retry — 12h-later retry of the monthly run. Same
// idempotent run; only picks up accounts with no invoice yet for the period.
// CRON_SECRET-guarded.

import { serviceClient } from "@/lib/db/client";
import { runBilling } from "@/lib/billing/invoiceRun";
import { requireSecret } from "@/lib/auth/requireSecret";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(req: Request): Promise<Response> {
  const denied = requireSecret(req, "CRON_SECRET", { format: "json" });
  if (denied) return denied;
  const dryRun = new URL(req.url).searchParams.get("dry") === "1";
  const summary = await runBilling(serviceClient(), undefined, { dryRun });
  return Response.json({ ok: true, retry: true, ...summary });
}
