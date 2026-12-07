// Core site crawl → content_assets, shared by the CLI (scripts/crawl.ts) and the
// daily cron (/api/cron/content-refresh). Reads every sitemap the site lists in
// robots.txt (or one given sitemap), fetches each page, extracts
// title/description/body, classifies type + sector/module from the URL, and
// upserts into content_assets (keyed by url).
//
// Pages are crawled stalest first (never-crawled, then oldest crawled_at), so a
// run that hits its time budget is picked up by the next run where it left off
// instead of re-crawling the same first pages every day.

import type { serviceClient } from "@/lib/db/client";
import { discoverSiteUrls, fetchSitemap, type SitemapEntry } from "./sitemap";
import { extract } from "./extract";
import { classify } from "./classify";

type DB = ReturnType<typeof serviceClient>;

export const DEFAULT_SITEMAP = "https://www.creditcanary.co.uk/sitemap.xml";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Order entries never-crawled first, then by oldest crawled_at. If the lookup
 *  fails, keep the sitemap order (the crawl still works, just less fairly). */
async function stalestFirst(db: DB, entries: SitemapEntry[]): Promise<SitemapEntry[]> {
  const { data, error } = await db.from("content_assets").select("url, crawled_at").limit(5000);
  if (error || !data) return entries;
  const crawledAt = new Map<string, string>();
  for (const r of data as { url: string; crawled_at: string | null }[]) {
    if (r.url && r.crawled_at) crawledAt.set(r.url, r.crawled_at);
  }
  return entries
    .map((e, i) => ({ e, i, at: crawledAt.get(e.url) ?? "" }))
    .sort((a, b) => (a.at === b.at ? a.i - b.i : a.at < b.at ? -1 : 1))
    .map((x) => x.e);
}

export interface CrawlResult { total: number; ok: number; failed: number; stopped: boolean }

/** Crawl the site into content_assets.
 *  @param sitemapUrl     one sitemap to crawl; null (default) = every sitemap in robots.txt
 *  @param opts.sleepMs   politeness delay between fetches (default 200)
 *  @param opts.limit     cap the number of URLs processed (default: all)
 *  @param opts.deadlineMs wall-clock budget; stop early (serverless time limit)
 *  @param opts.log       optional progress logger (the CLI passes console.warn) */
export async function crawlToContentAssets(
  db: DB,
  sitemapUrl: string | null = null,
  opts: { sleepMs?: number; limit?: number; deadlineMs?: number; log?: (m: string) => void } = {},
): Promise<CrawlResult> {
  const { sleepMs = 200, limit, deadlineMs, log } = opts;
  const started = Date.now();
  let entries: SitemapEntry[];
  if (sitemapUrl) {
    entries = await fetchSitemap(sitemapUrl);
  } else {
    const found = await discoverSiteUrls();
    entries = found.entries;
    for (const f of found.failed) log?.(`  sitemap FAIL ${f.url}: ${f.error}`);
    log?.(`Sitemaps read: ${found.sitemaps.length}`);
  }
  entries = await stalestFirst(db, entries);
  const slice = limit ? entries.slice(0, limit) : entries;
  log?.(`Sitemap: ${entries.length} URLs${limit ? ` (processing ${slice.length})` : ""}`);

  let ok = 0, failed = 0, stopped = false;
  for (const { url, lastmod } of slice) {
    if (deadlineMs && Date.now() - started > deadlineMs) { stopped = true; break; }
    try {
      const res = await fetch(url);
      if (!res.ok) { log?.(`  ${res.status} ${url}`); failed++; continue; }
      const { title, description, body_text } = extract(await res.text());
      const { type, tags_sector, tags_module } = classify(url);
      const { error } = await db.from("content_assets").upsert(
        {
          url,
          title: title ?? null,
          type,
          tags_sector,
          tags_module,
          description: description ?? null,
          body_text: body_text ?? null,
          published_at: lastmod ?? null,
          crawled_at: new Date().toISOString(),
        },
        { onConflict: "url" },
      );
      if (error) throw error;
      ok++;
    } catch (e) {
      log?.(`  FAIL ${url}: ${(e as Error).message}`);
      failed++;
    }
    await sleep(sleepMs);
  }
  return { total: slice.length, ok, failed, stopped };
}
