import { describe, it, expect, vi, afterEach } from "vitest";
import { discoverSiteUrls, normaliseUrl, parseRobotsSitemaps, parseSitemapIndex } from "../sitemap";

const urlset = (...locs: string[]) =>
  `<?xml version="1.0"?><urlset>${locs.map((l) => `<url><loc>${l}</loc><lastmod>2026-10-31</lastmod></url>`).join("")}</urlset>`;

describe("sitemap helpers", () => {
  it("reads Sitemap lines from robots.txt", () => {
    const robots = "User-agent: *\nAllow: /\nSitemap: https://x.test/sitemap.xml\nsitemap:https://x.test/sitemap-payments.xml\n";
    expect(parseRobotsSitemaps(robots)).toEqual(["https://x.test/sitemap.xml", "https://x.test/sitemap-payments.xml"]);
  });

  it("reads child sitemaps from a sitemap index", () => {
    const xml = "<sitemapindex><sitemap><loc>https://x.test/a.xml</loc></sitemap><sitemap><loc>https://x.test/b.xml</loc></sitemap></sitemapindex>";
    expect(parseSitemapIndex(xml)).toEqual(["https://x.test/a.xml", "https://x.test/b.xml"]);
    expect(parseSitemapIndex(urlset("https://x.test/p"))).toEqual([]);
  });

  it("normalises trailing slashes and fragments, keeping the home page as /", () => {
    expect(normaliseUrl("https://WWW.x.test/payments/")).toBe("https://www.x.test/payments");
    expect(normaliseUrl("https://www.x.test/payments#top")).toBe("https://www.x.test/payments");
    expect(normaliseUrl("https://www.x.test/")).toBe("https://www.x.test/");
    expect(normaliseUrl("https://www.x.test")).toBe("https://www.x.test/");
  });
});

describe("discoverSiteUrls", () => {
  afterEach(() => vi.unstubAllGlobals());

  function stubFetch(pages: Record<string, string>) {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const body = pages[url];
      return body === undefined
        ? new Response("not found", { status: 404 })
        : new Response(body, { status: 200 });
    }));
  }

  it("reads every sitemap in robots.txt, follows indexes and de-duplicates", async () => {
    stubFetch({
      "https://x.test/robots.txt": "Sitemap: https://x.test/sitemap.xml\nSitemap: https://x.test/index.xml\nSitemap: https://x.test/gone.xml",
      "https://x.test/sitemap.xml": urlset("https://x.test/", "https://x.test/about"),
      "https://x.test/index.xml": "<sitemapindex><sitemap><loc>https://x.test/sitemap-payments.xml</loc></sitemap></sitemapindex>",
      "https://x.test/sitemap-payments.xml": urlset("https://x.test/payments", "https://x.test/about/"),
    });
    const res = await discoverSiteUrls("https://x.test");
    expect(res.entries.map((e) => e.url).sort()).toEqual(["https://x.test/", "https://x.test/about", "https://x.test/payments"]);
    expect(res.sitemaps).toEqual(["https://x.test/sitemap.xml", "https://x.test/index.xml", "https://x.test/sitemap-payments.xml"]);
    expect(res.failed.map((f) => f.url)).toEqual(["https://x.test/gone.xml"]);
  });

  it("falls back to /sitemap.xml when robots.txt lists none", async () => {
    stubFetch({ "https://x.test/sitemap.xml": urlset("https://x.test/a") });
    const res = await discoverSiteUrls("https://x.test");
    expect(res.entries.map((e) => e.url)).toEqual(["https://x.test/a"]);
  });

  it("throws when no sitemap can be read", async () => {
    stubFetch({});
    await expect(discoverSiteUrls("https://x.test")).rejects.toThrow(/no sitemap/);
  });
});
