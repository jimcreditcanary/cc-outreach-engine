// Seed deal_line_items from the OLD HubSpot account's line items, for every deal
// in the snapshot. Run while the old token still has access (getDealLineItems
// reads via HUBSPOT_TOKEN). Idempotent per deal: clears + re-inserts, so it's
// safe to re-run. After this, the deal page reads line items locally and they're
// editable — independent of HubSpot tier.
//
//   npx tsx scripts/seed-deal-line-items.ts --dry-run   # counts only
//   npx tsx scripts/seed-deal-line-items.ts             # seed

import { config } from "dotenv";
config({ path: ".env.local", override: true });
import { serviceClient } from "../src/lib/db/client";
import { getDealLineItems } from "../src/lib/hubspot/repo";

async function main(): Promise<void> {
  const dry = process.argv.includes("--dry-run");
  const db = serviceClient();
  console.log(dry ? "DRY RUN — reading line items, writing nothing\n" : "Seeding deal_line_items from old HubSpot\n");

  let lastId: string | null = null;
  const page = 1000;
  let deals = 0, withItems = 0, totalItems = 0, failed = 0;

  for (;;) {
    let q = db.from("hs_mirror_deals").select("id").order("id", { ascending: true }).limit(page);
    if (lastId) q = q.gt("id", lastId);
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    const rows = (data as { id: string }[] | null) ?? [];
    if (!rows.length) break;

    for (const r of rows) {
      lastId = r.id; deals++;
      const items = await getDealLineItems(r.id);
      if (!items.length) continue;
      withItems++; totalItems += items.length;
      if (dry) continue;
      await db.from("deal_line_items").delete().eq("hubspot_deal_id", r.id);
      const insRows = items.map((li, i) => ({
        hubspot_deal_id: r.id, name: li.name, sku: li.sku, quantity: li.quantity,
        price: li.price, amount: li.amount, term: li.term, sort_order: i,
      }));
      const { error: insErr } = await db.from("deal_line_items").insert(insRows);
      if (insErr) { failed++; console.log(`  ✗ ${r.id}: ${insErr.message}`); }
    }
    if (rows.length < page) break;
  }

  console.log(`\n${dry ? "DRY: " : ""}deals scanned ${deals} · with line items ${withItems} · line items ${totalItems}${failed ? ` · failed ${failed}` : ""}`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("FATAL", (e as Error)?.message ?? e); process.exit(1); });
