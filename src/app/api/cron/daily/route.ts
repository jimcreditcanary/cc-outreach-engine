// Daily scheduled job (build brief §11). Refreshes regulatory/market signals
// so the morning surface and generation have fresh triggers. Guarded by
// CRON_SECRET (Vercel Cron sends it as a Bearer token).
//
// Drafting + the send drip stay operator-triggered (approval queue, §14) —
// add them as separate crons once warmed.

import { serviceClient } from "@/lib/db/client";
import { refreshSignals } from "@/lib/signals/refresh";
import { requireSecret } from "@/lib/auth/requireSecret";


export async function GET(req: Request) {
  const denied = requireSecret(req, "CRON_SECRET");
  if (denied) return denied;
  const db = serviceClient();
  const { inserted, log } = await refreshSignals(db);
  // Press signals are sector-level (used by the generator to pick angles).
  // Org-specific alerts come from enrichment runs (fresh blog posts), not
  // from press scanning — regulatory press names topics, not target firms.
  return Response.json({ ok: true, signals: { inserted, log } });
}
