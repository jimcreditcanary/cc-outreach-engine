// Pick a few new-account deals (ones with line items + a company association)
// and print the GROUND TRUTH from the new HubSpot account, so we can open the
// veepveep /hot/[id] pages and confirm they match.
//
//   npx tsx scripts/pick-spotcheck-deals.ts

import { config } from "dotenv";
config({ path: ".env.local", override: true });
import { serviceClient } from "../src/lib/db/client";

const NEW = process.env.HUBSPOT_TOKEN_NEW ?? process.env.HUBSPOT_TOKEN ?? "";
const API = "https://api.hubapi.com";
const db = serviceClient();

async function hs(path: string): Promise<Record<string, unknown> | null> {
  const r = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${NEW}` } });
  if (!r.ok) return null;
  return (await r.json()) as Record<string, unknown>;
}

async function dealsWithItems(): Promise<{ id: string; items: number; amount: number }[]> {
  const agg = new Map<string, { items: number; amount: number }>();
  let last: string | null = null;
  for (;;) {
    let q = db.from("deal_line_items").select("id,hubspot_deal_id,amount").order("id", { ascending: true }).limit(1000);
    if (last) q = q.gt("id", last);
    const { data } = await q;
    const rows = (data as { id: string; hubspot_deal_id: string; amount: number | null }[] | null) ?? [];
    if (!rows.length) break;
    for (const r of rows) { last = r.id; const a = agg.get(r.hubspot_deal_id) ?? { items: 0, amount: 0 }; a.items++; a.amount += Number(r.amount ?? 0); agg.set(r.hubspot_deal_id, a); }
    if (rows.length < 1000) break;
  }
  return [...agg.entries()].map(([id, v]) => ({ id, ...v })).sort((a, b) => b.amount - a.amount);
}

async function main(): Promise<void> {
  const ranked = await dealsWithItems();
  // take a spread: top 2, a middle one, and 2 smaller — 5 total
  const picks = [ranked[0], ranked[1], ranked[Math.floor(ranked.length / 2)], ranked[ranked.length - 3], ranked[ranked.length - 1]].filter(Boolean) as { id: string; items: number; amount: number }[];
  for (const p of picks) {
    const d = await hs(`/crm/v3/objects/deals/${p.id}?properties=dealname,amount,dealstage,pipeline`);
    const assoc = await hs(`/crm/v3/objects/deals/${p.id}/associations/companies`);
    const companyId = (((assoc?.results as { toObjectId?: string; id?: string }[] | undefined) ?? [])[0] ?? {}) as { toObjectId?: string; id?: string };
    const cid = companyId.toObjectId ?? companyId.id ?? null;
    const co = cid ? await hs(`/crm/v3/objects/companies/${cid}?properties=name`) : null;
    const props = (d?.properties ?? {}) as Record<string, string>;
    const coName = ((co?.properties ?? {}) as Record<string, string>).name ?? "(no company)";
    console.log(`\n/hot/${p.id}`);
    console.log(`  deal:    ${props.dealname ?? "(no name)"}`);
    console.log(`  company: ${coName}  [${cid ?? "—"}]`);
    console.log(`  items:   ${p.items} line items · local amount sum £${Math.round(p.amount).toLocaleString()}`);
    console.log(`  url:     https://www.veepveep.co.uk/hot/${p.id}`);
  }
  process.exit(0);
}
main().catch((e) => { console.error("FATAL", (e as Error)?.message ?? e); process.exit(1); });
