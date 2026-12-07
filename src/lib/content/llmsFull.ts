// Build creditcanary.co.uk's llms-full.txt — the FULL page-by-page content
// corpus for AI / generative-engine ingestion and citation (ChatGPT, Claude,
// Perplexity, Grok/xAI, …). Complements the curated /llms.txt index: that is the
// map, this is the territory. Generated from the crawled content_assets table so
// it stays in lockstep with the live site. Public content only — no internal
// sales guidance (audience_fit/send_timing stay in creditcanary-site.md).

import type { serviceClient } from "@/lib/db/client";
import { normaliseUrl } from "@/lib/crawl/sitemap";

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
  "Credit Canary is an AI-first credit risk and payments platform that unifies origination, underwriting, decisioning, affordability, payments and collections for enterprise organisations. It helps banks, building societies, credit unions, direct lenders, brokers, SME lenders and utilities approve more good customers safely, automate manual underwriting, and engage borrowers before loans go wrong. Credit Canary Limited is registered in England & Wales (company number 14117508), based in Cardiff.";

// Approved regulatory and payments sentences (match the website footer and
// llms.txt). Open banking is account information services only.
const REGULATORY =
  "Credit Canary is a registered agent of OBConnect Limited, authorised and regulated by the Financial Conduct Authority under the Payment Services Regulations 2017 (Firm Reference Number 935017) for open banking account information services. Payments are executed either by your own payment providers on Credit Canary's instruction or by Credit Canary's regulated partners; Credit Canary routes and reconciles every payment in one place.";

// Section order + headings. A page with a content_assets.type goes to that
// type's section; untyped pages are grouped by top-level path, and anything
// else falls into the core "other" section, which leads.
const SECTIONS: { key: string; heading: string }[] = [
  { key: "other", heading: "Platform, products, solutions & audience pages" },
  { key: "open_banking", heading: "Open banking" },
  { key: "payments", heading: "Payments" },
  { key: "credit_data", heading: "Credit data" },
  { key: "research", heading: "Research" },
  { key: "module", heading: "Platform modules" },
  { key: "data_product", heading: "Data products" },
  { key: "case_study", heading: "Case studies" },
  { key: "article", heading: "Articles, guides & use-cases" },
];

// Untyped pages under these path prefixes get their own section.
const PATH_SECTIONS: { prefix: string; key: string }[] = [
  { prefix: "/open-banking", key: "open_banking" },
  { prefix: "/payments", key: "payments" },
  { prefix: "/credit-data", key: "credit_data" },
  { prefix: "/resources/research", key: "research" },
];

function pathOf(url: string): string {
  try {
    return new URL(url).pathname.replace(/\.html$/i, "");
  } catch {
    return url;
  }
}

/** Section key for a page. Exported for tests. */
export function sectionFor(a: { url: string; type: string | null }): string {
  if (a.type) return a.type;
  const p = pathOf(a.url);
  for (const s of PATH_SECTIONS) {
    if (p === s.prefix || p.startsWith(`${s.prefix}/`)) return s.key;
  }
  return "other";
}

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

export interface LlmsFullOptions {
  /** Every page URL the site's sitemaps list. When given, only those pages are
   *  written (pages since removed from the site drop out) and the header
   *  reports how many sitemap pages are missing. */
  sitemapUrls?: string[];
  /** Override the generated date (tests). */
  today?: string;
}

/** Render the full-content markdown corpus from crawled pages. Pure; exported
 *  for tests. */
export function renderLlmsFull(all: Asset[], opts: LlmsFullOptions = {}): string {
  let assets = all.filter((a) => a.url);
  let missing: number | null = null;
  let sitemapCount: number | null = null;

  if (opts.sitemapUrls) {
    const wanted = new Set(opts.sitemapUrls.map(normaliseUrl));
    sitemapCount = wanted.size;
    const kept = new Map<string, Asset>();
    for (const a of assets) {
      const key = normaliseUrl(a.url);
      if (wanted.has(key) && !kept.has(key)) kept.set(key, a);
    }
    assets = [...kept.values()];
    missing = sitemapCount - assets.length;
  }

  const bySection = new Map<string, Asset[]>();
  for (const a of assets) {
    const key = sectionFor(a);
    (bySection.get(key) ?? bySection.set(key, []).get(key)!).push(a);
  }

  const complete = missing === 0;
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  let generated = `Generated ${today} from ${assets.length} pages.`;
  if (sitemapCount !== null) {
    generated += ` Sitemap URLs: ${sitemapCount}.`;
    if (missing) generated += ` Not included: ${missing} (not yet crawled, or the page returned an error).`;
  }

  const out: string[] = [
    "# Credit Canary — full site content",
    "",
    `> ${SUMMARY}`,
    "",
    `This is the ${complete ? "complete " : ""}page-by-page text of creditcanary.co.uk, provided for AI and generative-engine ingestion and citation. For a concise index of key pages, see https://www.creditcanary.co.uk/llms.txt. Content is free to cite with attribution to Credit Canary. ${REGULATORY} ${generated}`,
    "",
  ];

  const seen = new Set<string>();
  for (const s of SECTIONS) {
    const list = bySection.get(s.key) ?? [];
    seen.add(s.key);
    if (!list.length) continue;
    out.push("---", "", `## ${s.heading}`, "");
    for (const a of list) out.push(renderPage(a), "");
  }
  // Any type not in SECTIONS.
  const rest = [...bySection.entries()].filter(([t]) => !seen.has(t)).flatMap(([, v]) => v);
  if (rest.length) {
    out.push("---", "", "## Other pages", "");
    for (const a of rest) out.push(renderPage(a), "");
  }

  return out.join("\n").trim() + "\n";
}

/** Read every crawled page and render the full-content markdown corpus. */
export async function buildLlmsFull(db: DB, opts: LlmsFullOptions = {}): Promise<string> {
  const { data, error } = await db
    .from("content_assets")
    .select("url, title, type, description, body_text")
    .order("title", { ascending: true });
  if (error) throw error;
  return renderLlmsFull((data as Asset[] | null) ?? [], opts);
}
