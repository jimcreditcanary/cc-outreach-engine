// Daily content-map refresh. Re-crawls the creditcanary.co.uk sitemap into
// content_assets so the in-app /content page (and the AI drafter's citable-page
// set) stays current as the site changes. Guarded by CRON_SECRET (Vercel Cron
// Bearer, or ?token=). The per-page who/when guidance (audience_fit/send_timing)
// is a separate, resumable Claude pass — run `npm run content-guidance` for new
// pages; the crawl here keeps titles/descriptions/structure fresh daily.

import { serviceClient } from "@/lib/db/client";
import { crawlToContentAssets, DEFAULT_SITEMAP } from "@/lib/crawl/run";

export const dynamic = "force-dynamic";
export const maxDuration = 300; // crawling the full sitemap takes a while

function authorized(req: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return true;
  if (req.headers.get("authorization") === `Bearer ${secret}`) return true;
  return new URL(req.url).searchParams.get("token") === secret;
}

export async function GET(req: Request) {
  if (!authorized(req)) return new Response("unauthorized", { status: 401 });
  try {
    // Leave headroom under maxDuration so we always return cleanly; if the crawl
    // doesn't finish, the next day's run picks up where it left off (upsert).
    const res = await crawlToContentAssets(serviceClient(), DEFAULT_SITEMAP, { deadlineMs: 270_000 });
    return Response.json({ ok: true, crawled: res.ok, failed: res.failed, total: res.total, stopped: res.stopped });
  } catch (e) {
    return Response.json({ ok: false, error: (e as Error)?.message ?? String(e) }, { status: 500 });
  }
}
