// Serves the current llms-full.txt (full AI-ingestion content corpus) built live
// from content_assets. Public — it's public site content. The credit-canary-
// website GitHub Action fetches this, writes it to llms-full.txt and commits it,
// so the published file stays in lockstep with the crawl. (The /content refresh
// cron keeps content_assets itself current.)

import { serviceClient } from "@/lib/db/client";
import { buildLlmsFull } from "@/lib/content/llmsFull";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET() {
  try {
    const md = await buildLlmsFull(serviceClient());
    return new Response(md, {
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=3600" },
    });
  } catch (e) {
    return new Response(`error: ${(e as Error)?.message ?? String(e)}`, { status: 500 });
  }
}
