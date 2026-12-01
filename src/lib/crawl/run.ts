// Core site crawl → content_assets, shared by the CLI (scripts/crawl.ts) and the
// daily cron (/api/cron/content-refresh). Reads the sitemap, fetches each page,
// extracts title/description/body, classifies type + sector/module from the URL,
// and upserts into content_assets (keyed by url).

import type { serviceClient } from "@/lib/db/client";
import { fetchSitemap } from "./sitemap";
import { extract } from "./extract";
import { classify } from "./classify";

type DB = ReturnType<typeof serviceClient>;

export const DEFAULT_SITEMAP = "https://www.creditcanary.co.uk/sitemap.xml";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface CrawlResult { total: number; ok: number; failed: number; stopped: boolean }

/** Crawl the sitemap into content_assets.
 *  @param opts.sleepMs   politeness delay between fetches (default 200)
 *  @param opts.limit     cap the number of URLs processed (default: all)
 *  @param opts.deadlineMs wall-clock budget; stop early (serverless time limit)
 *  @param opts.log       optional progress logger (the CLI passes console.warn) */
export async function crawlToContentAssets(
  db: DB,
  sitemapUrl: string = DEFAULT_SITEMAP,
  opts: { sleepMs?: number; limit?: number; deadlineMs?: number; log?: (m: string) => void } = {},
): Promise<CrawlResult> {
  const { sleepMs = 200, limit, deadlineMs, log } = opts;
  const started = Date.now();
  const entries = await fetchSitemap(sitemapUrl);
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
