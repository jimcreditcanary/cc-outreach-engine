// Find customers that got dropped by the Services/GoS exclusion.
// A customer-flag row whose hubspot_company_id is NOT a current new_id in the
// idmap is a company that never made it to the new account (excluded) and still
// carries its OLD id. We resolve the name from the old snapshot.
//
//   npx tsx scripts/find-dropped-customers.ts

import { config } from "dotenv";
config({ path: ".env.local", override: true });
import { serviceClient } from "../src/lib/db/client";

const db = serviceClient();

async function allFlags(): Promise<{ id: string }[]> {
  const out: { id: string }[] = [];
  let last: string | null = null;
  for (;;) {
    let q = db.from("crm_customer_flags").select("hubspot_company_id,is_customer").order("hubspot_company_id", { ascending: true }).limit(1000);
    if (last) q = q.gt("hubspot_company_id", last);
    const { data } = await q;
    const rows = (data as { hubspot_company_id: string; is_customer: boolean }[] | null) ?? [];
    if (!rows.length) break;
    for (const r of rows) { last = r.hubspot_company_id; if (r.is_customer) out.push({ id: r.hubspot_company_id }); }
    if (rows.length < 1000) break;
  }
  return out;
}

async function companyIdSets(): Promise<{ newIds: Set<string>; oldIds: Set<string> }> {
  const newIds = new Set<string>(); const oldIds = new Set<string>(); let f = 0;
  for (;;) {
    const { data } = await db.from("hs_clone_idmap").select("old_id,new_id").eq("object_type", "companies").range(f, f + 999);
    const rows = (data as { old_id: string; new_id: string }[] | null) ?? [];
    for (const r of rows) { newIds.add(r.new_id); oldIds.add(r.old_id); }
    if (rows.length < 1000) break; f += 1000;
  }
  return { newIds, oldIds };
}

async function nameOf(oldId: string): Promise<string | null> {
  const { data } = await db.from("hs_mirror_companies").select("name").eq("id", oldId).maybeSingle();
  return (data as { name?: string } | null)?.name ?? null;
}

async function main(): Promise<void> {
  const [flags, { newIds, oldIds }] = await Promise.all([allFlags(), companyIdSets()]);
  const dropped: { id: string; name: string | null; inSnapshot: boolean }[] = [];
  for (const f of flags) {
    if (newIds.has(f.id)) continue;            // kept customer, correctly mapped
    // not a current new id → excluded/dropped (still holds old id)
    const name = await nameOf(f.id);
    dropped.push({ id: f.id, name, inSnapshot: name != null || oldIds.has(f.id) });
  }
  console.log(`flagged customers: ${flags.length} · kept: ${flags.length - dropped.length} · dropped: ${dropped.length}\n`);
  for (const d of dropped) console.log(`  ${d.id}  ${d.name ?? "(name not in snapshot)"}`);
  if (dropped.length) console.log(`\nRe-include:\n  npx tsx scripts/reinclude-companies.ts --ids ${dropped.map((d) => d.id).join(",")}`);
  process.exit(0);
}
main().catch((e) => { console.error("FATAL", (e as Error)?.message ?? e); process.exit(1); });
