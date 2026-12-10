// Serves the current llms-full.txt (full AI-ingestion content corpus) built live
// from content_assets. Public — it's public site content. The credit-canary-
// website GitHub Action fetches this, writes it to llms-full.txt and commits it,
// so the published file stays in lockstep with the crawl. (The /content refresh
// cron keeps content_assets itself current.)

import { serviceClient } from "@/lib/db/client";
import { buildLlmsFull } from "@/lib/content/llmsFull";
import { discoverSiteUrls } from "@/lib/crawl/sitemap";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET() {
  try {
    // Limit the output to pages the site's sitemaps list, and report coverage.
    // If the sitemaps can't be read, fall back to every crawled page.
    let sitemapUrls: string[] | undefined;
    try {
      const urls = (await discoverSiteUrls()).entries.map((e) => e.url);
      sitemapUrls = urls.length ? urls : undefined;
    } catch {
      sitemapUrls = undefined;
    }
    const md = await buildLlmsFull(serviceClient(), { sitemapUrls });
    return new Response(md, {
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=3600" },
    });
  } catch (e) {
    return new Response(`error: ${(e as Error)?.message ?? String(e)}`, { status: 500 });
  }
}
