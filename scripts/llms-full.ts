// Generate llms-full.txt (the full AI-ingestion content corpus) from
// content_assets and write it to disk. Defaults to the credit-canary-website
// repo so it ships with the site.
//
//   npm run crawl                 # refresh content_assets first
//   npm run llms-full             # → ~/credit-canary-website/llms-full.txt
//   npm run llms-full -- <path>   # custom output path

import { config } from "dotenv";
config({ path: ".env.local", override: true });
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

async function main() {
  const { serviceClient } = await import("../src/lib/db/client");
  const { buildLlmsFull } = await import("../src/lib/content/llmsFull");
  const out = process.argv[2] ?? join(homedir(), "credit-canary-website", "llms-full.txt");
  const md = await buildLlmsFull(serviceClient());
  writeFileSync(out, md, "utf8");
  console.log(`✓ Wrote ${out} — ${md.length.toLocaleString()} chars, ${md.split("\n").length.toLocaleString()} lines.`);
}

main().catch((e) => { console.error("✗", e?.message ?? e); process.exit(1); });
