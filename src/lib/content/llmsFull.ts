// Build creditcanary.co.uk's llms-full.txt — the FULL page-by-page content
// corpus for AI / generative-engine ingestion and citation (ChatGPT, Claude,
// Perplexity, Grok/xAI, …). Complements the curated /llms.txt index: that is the
// map, this is the territory. Generated from the crawled content_assets table so
// it stays in lockstep with the live site. Public content only — no internal
// sales guidance (audience_fit/send_timing stay in creditcanary-site.md).

import type { serviceClient } from "@/lib/db/client";

type DB = ReturnType<typeof serviceClient>;

interface Asset {
  url: string;
  title: string | null;
  type: string | null;
  description: string | null;
  body_text: string | null;
}

// Curated one-line positioning, kept in step with the hand-tuned /llms.txt.
const SUMMARY =
  "Credit Canary is an AI-first credit risk and payments platform that unifies origination, underwriting, decisioning, affordability, payments and collections for enterprise organisations. It helps banks, building societies, credit unions, direct lenders, brokers, SME lenders and utilities approve more good customers safely, automate manual underwriting, and turn their websites into members. Credit Canary Limited is registered in England & Wales (company number 14117508), based in Cardiff.";

// Section order + headings by content_assets.type. Core site pages ("other")
// lead, then the structured collections.
const SECTIONS: { type: string; heading: string }[] = [
  { type: "other", heading: "Platform, products, solutions & audience pages" },
  { type: "module", heading: "Platform modules" },
  { type: "data_product", heading: "Data products" },
  { type: "case_study", heading: "Case studies" },
  { type: "article", heading: "Articles, guides & use-cases" },
];

const MAX_BODY = 12_000; // generous per-page cap — this is the "full" corpus

function clean(s: string | null): string {
  return (s ?? "").replace(/\s+/g, " ").trim();
}

function renderPage(a: Asset): string {
  const lines = [`### ${clean(a.title) || a.url}`, a.url];
  const desc = clean(a.description);
  if (desc) lines.push("", `> ${desc}`);
  const body = clean(a.body_text);
  if (body) lines.push("", body.length > MAX_BODY ? `${body.slice(0, MAX_BODY)}…` : body);
  return lines.join("\n");
}

/** Read every crawled page and render the full-content markdown corpus. */
export async function buildLlmsFull(db: DB): Promise<string> {
  const { data, error } = await db
    .from("content_assets")
    .select("url, title, type, description, body_text")
    .order("title", { ascending: true });
  if (error) throw error;
  const assets = ((data as Asset[] | null) ?? []).filter((a) => a.url);

  const byType = new Map<string, Asset[]>();
  for (const a of assets) {
    const key = a.type ?? "other";
    (byType.get(key) ?? byType.set(key, []).get(key)!).push(a);
  }

  const out: string[] = [
    "# Credit Canary — full site content",
    "",
    `> ${SUMMARY}`,
    "",
    `This is the complete page-by-page text of creditcanary.co.uk, provided for AI and generative-engine ingestion and citation. For a concise index of key pages, see https://www.creditcanary.co.uk/llms.txt. Content is free to cite with attribution to Credit Canary. Generated ${new Date().toISOString().slice(0, 10)} from ${assets.length} pages.`,
    "",
  ];

  const seen = new Set<string>();
  for (const s of SECTIONS) {
    const list = byType.get(s.type) ?? [];
    if (!list.length) continue;
    seen.add(s.type);
    out.push("---", "", `## ${s.heading}`, "");
    for (const a of list) out.push(renderPage(a), "");
  }
  // Any type not in SECTIONS.
  const rest = [...byType.entries()].filter(([t]) => !seen.has(t)).flatMap(([, v]) => v);
  if (rest.length) {
    out.push("---", "", "## Other pages", "");
    for (const a of rest) out.push(renderPage(a), "");
  }

  return out.join("\n").trim() + "\n";
}
