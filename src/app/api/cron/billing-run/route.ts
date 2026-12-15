// GET /api/cron/billing-run — the monthly invoice run (Vercel Cron `0 6 1 * *`,
// with a retry run 12h later). Idempotent per (account, period): the retry only
// picks up accounts that have no invoice yet. CRON_SECRET-guarded. `?period=
// YYYY-MM-01` overrides the period (for backfills).

import { serviceClient } from "@/lib/db/client";
import { runBilling } from "@/lib/billing/invoiceRun";
import { requireSecret } from "@/lib/auth/requireSecret";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(req: Request): Promise<Response> {
  const denied = requireSecret(req, "CRON_SECRET", { format: "json" });
  if (denied) return denied;
  const url = new URL(req.url);
  const period = url.searchParams.get("period") ?? undefined;
  const dryRun = url.searchParams.get("dry") === "1";
  const summary = await runBilling(serviceClient(), period ?? undefined, { dryRun });
  return Response.json({ ok: true, ...summary });
}
