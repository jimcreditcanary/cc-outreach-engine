// Site crawler → content_assets.
//
//   npm run crawl              (every sitemap listed in creditcanary.co.uk/robots.txt)
//   npm run crawl -- <sitemapUrl>
//
// Reads the sitemap, fetches each page, extracts title/description/body,
// classifies type + module/sector tags from the URL, and upserts into
// content_assets (keyed by url). The crawl loop lives in src/lib/crawl/run.ts,
// shared with the daily cron (/api/cron/content-refresh).

import { config } from "dotenv";
import { serviceClient } from "../src/lib/db/client";
import { crawlToContentAssets } from "../src/lib/crawl/run";

config({ path: ".env.local" });

async function main() {
  const sitemapUrl = process.argv[2] ?? null;
  const res = await crawlToContentAssets(serviceClient(), sitemapUrl, { log: (m) => console.warn(m) });
  console.log(`Crawled ${res.ok} assets (${res.failed} skipped/failed)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
