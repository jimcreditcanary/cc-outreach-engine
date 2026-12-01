// Nightly OLD → NEW HubSpot clone (incremental). Runs after the hubspot-mirror
// snapshot so it pushes the freshest OLD data into the NEW account, keeping it
// warm + current ahead of the account cutover. Only syncs records changed since
// the last successful run (plus any not yet mapped), so it stays inside the
// 300s budget. The one-time full seed is scripts/hs-clone-records.ts.
// Guarded by CRON_SECRET. Emails an ops alert on any failure.

import { serviceClient } from "@/lib/db/client";
import { runHubspotClone, type CloneResult } from "@/lib/mirror/clone";
import { sendMirrorAlert } from "@/lib/mirror/alert";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

function authorized(req: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return true;
  if (req.headers.get("authorization") === `Bearer ${secret}`) return true;
  return new URL(req.url).searchParams.get("token") === secret;
}

export async function GET(req: Request) {
  if (!authorized(req)) return new Response("unauthorized", { status: 401 });
  if (!process.env.HUBSPOT_TOKEN_NEW) {
    // Not configured yet (pre-migration) — no-op rather than alarm.
    return Response.json({ ok: true, skipped: "HUBSPOT_TOKEN_NEW not set" });
  }

  let res: CloneResult;
  try {
    res = await runHubspotClone(serviceClient(), { mode: "incremental" });
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e);
    await sendMirrorAlert("⚠️ HubSpot clone failed — fatal error", [
      "The nightly OLD → NEW HubSpot clone threw before finishing.", "", msg, "",
      "Check hs_clone_runs in Supabase and the Vercel cron logs.",
    ]);
    return Response.json({ ok: false, fatal: msg }, { status: 500 });
  }

  if (!res.ok) {
    const failed = res.objects.filter((o) => !o.ok);
    await sendMirrorAlert(`⚠️ HubSpot clone failed — ${failed.map((o) => o.object_type).join(", ")}`, [
      "The nightly OLD → NEW HubSpot clone did not fully succeed:", "",
      ...failed.map((o) => `• ${o.object_type}: ${o.error ?? `${o.failed} record(s) failed`}`), "",
      "Check hs_clone_runs in Supabase and the Vercel cron logs.",
    ]);
  }

  return Response.json(res, { status: res.ok ? 200 : 500 });
}
