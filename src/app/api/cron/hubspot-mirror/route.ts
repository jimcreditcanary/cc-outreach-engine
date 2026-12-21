// Daily HubSpot → Supabase mirror (disaster-recovery snapshot). Pages the full
// CRM into the hs_mirror_* tables so a broken HubSpot connection can't leave
// veepveep without its data. Guarded by CRON_SECRET (Vercel Cron sends a Bearer
// token). On any object failure (or a fatal error) it emails an ops alert so
// a silently broken sync doesn't go unnoticed. See src/lib/mirror/hubspot.ts.

import { serviceClient } from "@/lib/db/client";
import { runHubspotMirror, type MirrorResult } from "@/lib/mirror/hubspot";
import { sendMirrorAlert } from "@/lib/mirror/alert";
import { requireSecret } from "@/lib/auth/requireSecret";

export const dynamic = "force-dynamic";
export const maxDuration = 300; // full-base pagination takes a while


export async function GET(req: Request) {
  const denied = requireSecret(req, "CRON_SECRET");
  if (denied) return denied;

  let res: MirrorResult;
  try {
    res = await runHubspotMirror(serviceClient());
  } catch (e) {
    // Fatal — the job threw before finishing (e.g. HubSpot/DB unreachable).
    const msg = (e as Error)?.message ?? String(e);
    await sendMirrorAlert("⚠️ HubSpot mirror failed — fatal error", [
      "The nightly HubSpot → Supabase mirror threw before finishing.", "", msg, "",
      "Check hs_mirror_runs in Supabase and the Vercel cron logs.",
    ]);
    return Response.json({ ok: false, fatal: msg }, { status: 500 });
  }

  if (!res.ok) {
    const failed = res.objects.filter((o) => !o.ok);
    await sendMirrorAlert(`⚠️ HubSpot mirror failed — ${failed.map((o) => o.object_type).join(", ")}`, [
      "The nightly HubSpot → Supabase mirror did not fully succeed:", "",
      ...failed.map((o) => `• ${o.object_type}: ${o.error ?? "unknown error"}`), "",
      "Check hs_mirror_runs in Supabase and the Vercel cron logs.",
    ]);
  }

  return Response.json(res, { status: res.ok ? 200 : 500 });
}
