import { describe, it, expect } from "vitest";
import { extract } from "../extract";

describe("extract", () => {
  it("keeps the text of code samples, not their markup", () => {
    const html = `<!DOCTYPE html><html><head><title>T</title></head><body><main><p>Intro</p><pre><code><span class="k">"product"</span>: <span class="s">"call_validate"</span></code></pre></main></body></html>`;
    const { body_text } = extract(html);
    expect(body_text).toContain('"product"');
    expect(body_text).toContain('"call_validate"');
    expect(body_text).not.toMatch(/<span|<code|<!DOCTYPE/i);
  });

  it("never returns a doctype or tags in the body, even without a body element", () => {
    const html = `<!DOCTYPE html><title>Page | Credit Canary</title><div>Hello <b>world</b></div>`;
    const { body_text } = extract(html);
    expect(body_text).not.toMatch(/<!DOCTYPE|<b>|<div/i);
    expect(body_text).toContain("Hello");
  });
});
