// Extract clean text + metadata from a fetched HTML page.

import { parse } from "node-html-parser";

export interface Extracted {
  title?: string;
  description?: string;
  body_text?: string;
}

/** Collapse whitespace and trim. */
function tidy(s: string | undefined): string | undefined {
  if (!s) return undefined;
  const t = s.replace(/\s+/g, " ").trim();
  return t === "" ? undefined : t;
}

/** Belt and braces: drop any doctype or tag text that survived parsing (for
 *  example from a malformed page where no <body> is found). Entities such as
 *  &lt; are already decoded to text by this point, so only real-looking tags
 *  are matched. */
function stripMarkup(s: string): string {
  return s
    .replace(/<!DOCTYPE[^>]*>/gi, " ")
    .replace(/<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/gi, " ");
}

export function extract(html: string): Extracted {
  // `pre` is left out of blockTextElements so code samples are parsed as
  // elements and only their text is kept (by default node-html-parser keeps a
  // <pre> body as raw HTML, which leaked markup into llms-full.txt).
  const root = parse(html, {
    comment: false,
    blockTextElements: { script: true, noscript: true, style: true },
  });

  const title =
    tidy(root.querySelector("meta[property='og:title']")?.getAttribute("content")) ??
    tidy(root.querySelector("title")?.text) ??
    tidy(root.querySelector("h1")?.text);

  const description =
    tidy(root.querySelector("meta[name='description']")?.getAttribute("content")) ??
    tidy(root.querySelector("meta[property='og:description']")?.getAttribute("content"));

  // Strip non-content elements before pulling text.
  for (const sel of ["head", "script", "style", "nav", "footer", "header", "noscript", "svg", "template"]) {
    root.querySelectorAll(sel).forEach((el) => el.remove());
  }
  // Prefer <main> / <article> if present, else the body.
  const main =
    root.querySelector("main") ?? root.querySelector("article") ?? root.querySelector("body") ?? root;
  const body_text = tidy(stripMarkup(main.text));

  return { title, description, body_text };
}
