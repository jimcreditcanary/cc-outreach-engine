// Rebuild hs_clone_idmap by matching OLD records to NEW records on stable natural
// keys (contacts=email, companies=domain|name, deals=dealname|amount|closedate|
// createdate). The original map was scrambled by a batch-create ordering bug, so
// old↔new pairings are wrong. This re-derives the correct pairing.
//
// Saves the current (scrambled) map to scratch JSON first, so the downstream
// stored-id repair can reverse scrambled→old→correct.
//
//   npx tsx scripts/rebuild-idmap.ts --dry-run
//   npx tsx scripts/rebuild-idmap.ts

import { config } from "dotenv";
config({ path: ".env.local", override: true });
import { writeFileSync } from "fs";
import { serviceClient } from "../src/lib/db/client";

const NEW = process.env.HUBSPOT_TOKEN_NEW ?? "";
const DRY = process.argv.includes("--dry-run");
const SCRAMBLED_PATH = "/private/tmp/claude-501/-Users-jamesfell/5f6fb879-ad40-4f7a-a899-7c4df6b89c4b/scratchpad/scrambled_idmap.json";
const db = serviceClient();
type Obj = "companies" | "contacts" | "deals";

async function g(path: string): Promise<Record<string, unknown>> {
  const r = await fetch(`https://api.hubapi.com${path}`, { headers: { Authorization: `Bearer ${NEW}` } });
  return r.json().catch(() => ({}));
}

/** Page every record of an object from the NEW account, newest api, with props. */
async function allNew(obj: string, props: string[]): Promise<{ id: string; properties: Record<string, string | null> }[]> {
  const out: { id: string; properties: Record<string, string | null> }[] = [];
  let after: string | undefined;
  const qp = props.map((p) => `properties=${encodeURIComponent(p)}`).join("&");
  for (;;) {
    const j = await g(`/crm/v3/objects/${obj}?limit=100&archived=false&${qp}${after ? `&after=${after}` : ""}`);
    const results = (j.results as { id: string; properties: Record<string, string | null> }[] | undefined) ?? [];
    out.push(...results);
    after = (j.paging as { next?: { after?: string } } | undefined)?.next?.after;
    if (!after) break;
  }
  return out;
}

const norm = (s: string | null | undefined) => (s ?? "").toString().trim().toLowerCase();
const contactKey = (p: Record<string, string | null>) => norm(p.email);
const companyKey = (p: Record<string, string | null>) => norm(p.domain) || norm(p.name);
const dealKey = (p: Record<string, string | null>) => [norm(p.dealname), norm(p.amount), norm(p.closedate), norm(p.createdate)].join("|");

async function loadIdmapOldIds(obj: Obj): Promise<string[]> {
  const out: string[] = []; let from = 0; const page = 1000;
  for (;;) {
    const { data } = await db.from("hs_clone_idmap").select("old_id,new_id").eq("object_type", obj).range(from, from + page - 1);
    const rows = (data as { old_id: string; new_id: string }[] | null) ?? [];
    out.push(...rows.map((r) => r.old_id));
    if (rows.length < page) break; from += page;
  }
  return out;
}

async function* mirror(obj: Obj): AsyncGenerator<{ id: string; properties: Record<string, string | null> }> {
  const table = `hs_mirror_${obj}`; let lastId: string | null = null; const page = 1000;
  for (;;) {
    let q = db.from(table).select("id,properties").order("id", { ascending: true }).limit(page);
    if (lastId) q = q.gt("id", lastId);
    const { data } = await q; const rows = (data as { id: string; properties: Record<string, string | null> }[] | null) ?? [];
    for (const r of rows) { yield r; lastId = r.id; }
    if (rows.length < page) break;
  }
}

async function rebuild(obj: Obj, props: string[], keyFn: (p: Record<string, string | null>) => string): Promise<void> {
  const newRecs = await allNew(obj, props);
  const byKey = new Map<string, string>(); const dupKeys = new Set<string>();
  for (const r of newRecs) { const k = keyFn(r.properties); if (!k) continue; if (byKey.has(k)) dupKeys.add(k); byKey.set(k, r.id); }

  const keptOld = new Set(await loadIdmapOldIds(obj));
  let matched = 0, nokey = 0, nomatch = 0, ambiguous = 0, changed = 0;
  const corrected: { old_id: string; new_id: string }[] = [];
  const currentByOld = new Map<string, string>();
  { let from = 0; const page = 1000; for (;;) { const { data } = await db.from("hs_clone_idmap").select("old_id,new_id").eq("object_type", obj).range(from, from + page - 1); const rows = (data as { old_id: string; new_id: string }[] | null) ?? []; for (const r of rows) currentByOld.set(r.old_id, r.new_id); if (rows.length < page) break; from += page; } }

  for await (const rec of mirror(obj)) {
    if (!keptOld.has(rec.id)) continue;
    const k = keyFn(rec.properties);
    if (!k) { nokey++; continue; }
    if (dupKeys.has(k)) { ambiguous++; continue; }
    const newId = byKey.get(k);
    if (!newId) { nomatch++; continue; }
    matched++;
    if (currentByOld.get(rec.id) !== newId) changed++;
    corrected.push({ old_id: rec.id, new_id: newId });
  }

  console.log(`  ${obj.padEnd(10)} new ${newRecs.length} · matched ${matched} · changed ${changed} · no-key ${nokey} · no-match ${nomatch} · ambiguous ${ambiguous}`);
  if (DRY) return;
  for (let i = 0; i < corrected.length; i += 500) {
    const chunk = corrected.slice(i, i + 500).map((c) => ({ object_type: obj, old_id: c.old_id, new_id: c.new_id, synced_at: new Date().toISOString() }));
    const { error } = await db.from("hs_clone_idmap").upsert(chunk, { onConflict: "object_type,old_id" });
    if (error) throw new Error(`upsert ${obj}: ${error.message}`);
  }
}

async function main(): Promise<void> {
  if (!NEW) throw new Error("HUBSPOT_TOKEN_NEW not set");
  // 1. save the scrambled map
  const scrambled: Record<Obj, [string, string][]> = { companies: [], contacts: [], deals: [] };
  for (const obj of ["companies", "contacts", "deals"] as Obj[]) {
    let from = 0; const page = 1000;
    for (;;) { const { data } = await db.from("hs_clone_idmap").select("old_id,new_id").eq("object_type", obj).range(from, from + page - 1); const rows = (data as { old_id: string; new_id: string }[] | null) ?? []; for (const r of rows) scrambled[obj].push([r.old_id, r.new_id]); if (rows.length < page) break; from += page; }
  }
  writeFileSync(SCRAMBLED_PATH, JSON.stringify(scrambled));
  console.log(`saved scrambled map: companies ${scrambled.companies.length} · contacts ${scrambled.contacts.length} · deals ${scrambled.deals.length}\n${DRY ? "DRY RUN\n" : ""}`);

  await rebuild("contacts", ["email"], contactKey);
  await rebuild("companies", ["domain", "name"], companyKey);
  await rebuild("deals", ["dealname", "amount", "closedate", "createdate"], dealKey);
  console.log("\nDone.");
  process.exit(0);
}
main().catch((e) => { console.error("FATAL", (e as Error)?.message ?? e); process.exit(1); });
