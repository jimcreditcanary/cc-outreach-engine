// Daily content-map refresh. Re-crawls every creditcanary.co.uk sitemap into
// content_assets so the in-app /content page (and the AI drafter's citable-page
// set) stays current as the site changes. Guarded by CRON_SECRET (Vercel Cron
// sends a Bearer token). The per-page who/when guidance (audience_fit/send_timing)
// is a separate, resumable Claude pass — run `npm run content-guidance` for new
// pages; the crawl here keeps titles/descriptions/structure fresh daily.

import { serviceClient } from "@/lib/db/client";
import { crawlToContentAssets } from "@/lib/crawl/run";
import { requireSecret } from "@/lib/auth/requireSecret";

export const dynamic = "force-dynamic";
export const maxDuration = 300; // crawling the full sitemap takes a while


export async function GET(req: Request) {
  const denied = requireSecret(req, "CRON_SECRET");
  if (denied) return denied;
  try {
    // Leave headroom under maxDuration so we always return cleanly; if the crawl
    // doesn't finish, the next day's run picks up where it left off (upsert).
    const res = await crawlToContentAssets(serviceClient(), null, { deadlineMs: 270_000 });
    return Response.json({ ok: true, crawled: res.ok, failed: res.failed, total: res.total, stopped: res.stopped });
  } catch (e) {
    return Response.json({ ok: false, error: (e as Error)?.message ?? String(e) }, { status: 500 });
  }
}
