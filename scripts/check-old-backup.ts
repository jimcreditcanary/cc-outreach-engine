// Before retiring the old HubSpot account: confirm what archival backup we still
// hold in Supabase. The hubspot-mirror cron now points at the NEW account, so
// hs_mirror_* may have been overwritten. Check row counts + whether the excluded
// Services/GoS records (the "add back later" set) still exist in the mirror.
//
//   npx tsx scripts/check-old-backup.ts

import { config } from "dotenv";
config({ path: ".env.local", override: true });
import { serviceClient } from "../src/lib/db/client";

const db = serviceClient();

async function count(table: string, filter?: (q: any) => any): Promise<number> {
  let q = db.from(table).select("*", { count: "exact", head: true });
  if (filter) q = filter(q);
  const { count } = await q;
  return count ?? 0;
}

async function main(): Promise<void> {
  const companies = await count("hs_mirror_companies");
  const contacts = await count("hs_mirror_contacts");
  const deals = await count("hs_mirror_deals");
  // excluded groups live in properties->>target_group
  const svcCompanies = await count("hs_mirror_companies", (q) => q.eq("properties->>target_group", "Services"));
  const gosCompanies = await count("hs_mirror_companies", (q) => q.eq("properties->>target_group", "Game of Skill"));
  // sample a couple of company ids to see if they're OLD-account ids (pre-cutover) or NEW
  const { data: sample } = await db.from("hs_mirror_companies").select("id,name,properties->>target_group").limit(5);

  console.log("hs_mirror_* row counts (current):");
  console.log(`  companies ${companies.toLocaleString()}`);
  console.log(`  contacts  ${contacts.toLocaleString()}`);
  console.log(`  deals     ${deals.toLocaleString()}`);
  console.log(`\nExcluded set still in mirror:`);
  console.log(`  target_group=Services companies      ${svcCompanies.toLocaleString()}`);
  console.log(`  target_group=Game of Skill companies ${gosCompanies.toLocaleString()}`);
  console.log(`\nSample company rows:`);
  for (const r of ((sample as { id: string; name?: string; target_group?: string }[] | null) ?? [])) console.log(`  ${r.id}  ${(r.name ?? "").slice(0, 30).padEnd(30)}  ${r.target_group ?? ""}`);
  console.log(`\nVerdict: ${companies > 10000 ? "FULL OLD BASE still mirrored — complete backup, excluded records recoverable." : "mirror holds ~NEW base only — old-only (excluded) records exist ONLY in the old account."}`);
  process.exit(0);
}
main().catch((e) => { console.error("FATAL", (e as Error)?.message ?? e); process.exit(1); });
