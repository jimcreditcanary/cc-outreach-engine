import { describe, it, expect } from "vitest";
import { renderLlmsFull, sectionFor } from "../llmsFull";

const page = (url: string, type: string | null = null, title = url) => ({ url, title, type, description: null, body_text: `Body of ${url}` });
const R = "https://www.creditcanary.co.uk";

describe("sectionFor", () => {
  it("groups untyped pages by path", () => {
    expect(sectionFor(page(`${R}/open-banking/guide/ais-vs-pis`))).toBe("open_banking");
    expect(sectionFor(page(`${R}/open-banking`))).toBe("open_banking");
    expect(sectionFor(page(`${R}/payments/faster-payments.html`))).toBe("payments");
    expect(sectionFor(page(`${R}/credit-data`))).toBe("credit_data");
    expect(sectionFor(page(`${R}/resources/research/state-of-uk-credit-union-digital-2026`))).toBe("research");
    expect(sectionFor(page(`${R}/payments-old`))).toBe("other");
    expect(sectionFor(page(`${R}/about`))).toBe("other");
  });

  it("keeps a page's own type", () => {
    expect(sectionFor(page(`${R}/platform/decide`, "module"))).toBe("module");
  });
});

describe("renderLlmsFull", () => {
  const assets = [page(`${R}/about`), page(`${R}/payments`), page(`${R}/removed-page`), page(`${R}/platform/decide`, "module")];

  it("writes only sitemap pages and says complete when none are missing", () => {
    const md = renderLlmsFull(assets, { sitemapUrls: [`${R}/about/`, `${R}/payments`, `${R}/platform/decide`], today: "2026-12-07" });
    expect(md).toContain("This is the complete page-by-page text");
    expect(md).toContain("Generated 2026-12-07 from 3 pages. Sitemap URLs: 3.");
    expect(md).not.toContain("removed-page");
    expect(md).toContain("## Payments");
    expect(md).toContain("Firm Reference Number 935017");
    expect(md).toContain("engage borrowers before loans go wrong");
    expect(md).not.toContain("turn their websites into members");
  });

  it("reports missing pages and does not claim completeness", () => {
    const md = renderLlmsFull(assets, { sitemapUrls: [`${R}/about`, `${R}/credit-data`], today: "2026-12-07" });
    expect(md).toContain("This is the page-by-page text");
    expect(md).toContain("Sitemap URLs: 2. Not included: 1 (not yet crawled, or the page returned an error).");
  });

  it("without sitemap URLs writes every crawled page", () => {
    const md = renderLlmsFull(assets, { today: "2026-12-07" });
    expect(md).toContain("Generated 2026-12-07 from 4 pages.");
    expect(md).not.toContain("Sitemap URLs");
  });
});
