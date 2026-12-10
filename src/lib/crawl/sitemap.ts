// Fetch and parse sitemaps into URLs + lastmod dates.
//
// The site publishes several sitemaps (sitemap.xml plus section sitemaps such as
// sitemap-payments.xml), all listed as `Sitemap:` lines in robots.txt.
// discoverSiteUrls() reads robots.txt so new section sitemaps are picked up
// without a code change, and also follows <sitemapindex> files.

export interface SitemapEntry {
  url: string;
  lastmod?: string;
}

export const SITE_ROOT = "https://www.creditcanary.co.uk";

export function parseSitemap(xml: string): SitemapEntry[] {
  const entries: SitemapEntry[] = [];
  const blocks = xml.match(/<url>[\s\S]*?<\/url>/g) ?? [];
  for (const block of blocks) {
    const loc = block.match(/<loc>([^<]+)<\/loc>/)?.[1]?.trim();
    if (!loc) continue;
    const lastmod = block.match(/<lastmod>([^<]+)<\/lastmod>/)?.[1]?.trim();
    entries.push({ url: loc, lastmod });
  }
  return entries;
}

/** Child sitemap URLs from a <sitemapindex> document (empty for a plain urlset). */
export function parseSitemapIndex(xml: string): string[] {
  const blocks = xml.match(/<sitemap>[\s\S]*?<\/sitemap>/g) ?? [];
  return blocks
    .map((b) => b.match(/<loc>([^<]+)<\/loc>/)?.[1]?.trim())
    .filter((u): u is string => !!u);
}

/** `Sitemap:` URLs listed in a robots.txt body. */
export function parseRobotsSitemaps(robots: string): string[] {
  const out: string[] = [];
  for (const line of robots.split(/\r?\n/)) {
    const m = /^\s*sitemap\s*:\s*(\S+)/i.exec(line);
    if (m?.[1]) out.push(m[1]);
  }
  return out;
}

/** Comparison key for a page URL: no fragment, no trailing slash (the home
 *  page stays "/"), lowercase host. Stored URLs are left exactly as the sitemap
 *  gives them; this is only for de-duplicating and comparing. */
export function normaliseUrl(raw: string): string {
  try {
    const u = new URL(raw.trim());
    u.hash = "";
    let path = u.pathname.replace(/\/+$/, "");
    if (path === "") path = "/";
    return `${u.protocol}//${u.host.toLowerCase()}${path}${u.search}`;
  } catch {
    return raw.trim().replace(/#.*$/, "").replace(/\/+$/, "") || "/";
  }
}

export async function fetchSitemap(sitemapUrl: string): Promise<SitemapEntry[]> {
  const res = await fetch(sitemapUrl);
  if (!res.ok) throw new Error(`sitemap fetch ${res.status} for ${sitemapUrl}`);
  return parseSitemap(await res.text());
}

export interface DiscoveredUrls {
  /** Sitemap files read successfully. */
  sitemaps: string[];
  /** Sitemap files that could not be read, with the reason. */
  failed: { url: string; error: string }[];
  /** Unique page URLs across every sitemap (first spelling kept, newest lastmod). */
  entries: SitemapEntry[];
}

/** Every page URL the site publishes: sitemaps from robots.txt (falling back to
 *  /sitemap.xml), following sitemap indexes, de-duplicated by normaliseUrl.
 *  Throws only if no sitemap at all could be read. */
export async function discoverSiteUrls(root: string = SITE_ROOT): Promise<DiscoveredUrls> {
  let queue: string[] = [];
  try {
    const res = await fetch(`${root}/robots.txt`);
    if (res.ok) queue = parseRobotsSitemaps(await res.text());
  } catch {
    /* fall back below */
  }
  if (queue.length === 0) queue = [`${root}/sitemap.xml`];

  const visited = new Set<string>();
  const sitemaps: string[] = [];
  const failed: { url: string; error: string }[] = [];
  const byKey = new Map<string, SitemapEntry>();

  while (queue.length) {
    const sm = queue.shift()!;
    if (visited.has(sm) || visited.size >= 50) continue;
    visited.add(sm);
    try {
      const res = await fetch(sm);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const xml = await res.text();
      const children = parseSitemapIndex(xml);
      if (children.length) {
        queue.push(...children);
      } else {
        for (const e of parseSitemap(xml)) {
          const key = normaliseUrl(e.url);
          const prev = byKey.get(key);
          if (!prev) byKey.set(key, e);
          else if (e.lastmod && (!prev.lastmod || e.lastmod > prev.lastmod)) byKey.set(key, { ...prev, lastmod: e.lastmod });
        }
      }
      sitemaps.push(sm);
    } catch (e) {
      failed.push({ url: sm, error: (e as Error).message });
    }
  }

  if (sitemaps.length === 0) {
    throw new Error(`no sitemap could be read: ${failed.map((f) => `${f.url} (${f.error})`).join("; ")}`);
  }
  return { sitemaps, failed, entries: [...byKey.values()] };
}
