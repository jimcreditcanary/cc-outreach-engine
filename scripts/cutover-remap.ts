// Cutover id remap via the service client (PostgREST) — same logic as
// docs/cutover-remap.sql, but run from here because the Supabase SQL editor
// mishandled the explicit transaction. Idempotent: already-remapped rows (col is
// a new_id) are skipped, so it's safe to re-run. Backups already exist as
// *_pre_cutover from the SQL run.
//
//   npx tsx scripts/cutover-remap.ts --dry-run
//   npx tsx scripts/cutover-remap.ts

import { config } from "dotenv";
config({ path: ".env.local", override: true });
import { serviceClient } from "../src/lib/db/client";

type Obj = "companies" | "contacts" | "deals";
const DRY = process.argv.includes("--dry-run");
const db = serviceClient();

async function loadMaps(): Promise<Record<Obj, { old2new: Map<string, string>; news: Set<string> }>> {
  const out = { companies: { old2new: new Map(), news: new Set() }, contacts: { old2new: new Map(), news: new Set() }, deals: { old2new: new Map(), news: new Set() } } as Record<Obj, { old2new: Map<string, string>; news: Set<string> }>;
  for (const obj of ["companies", "contacts", "deals"] as Obj[]) {
    let from = 0; const page = 1000;
    for (;;) {
      const { data } = await db.from("hs_clone_idmap").select("old_id,new_id").eq("object_type", obj).range(from, from + page - 1);
      const rows = (data as { old_id: string; new_id: string }[] | null) ?? [];
      for (const r of rows) { out[obj].old2new.set(r.old_id, r.new_id); out[obj].news.add(r.new_id); }
      if (rows.length < page) break; from += page;
    }
  }
  return out;
}

/** Remap a text id column. unmapped: 'null' | 'keep' (NOT NULL cols). */
async function remap(table: string, col: string, obj: Obj, maps: Record<Obj, { old2new: Map<string, string>; news: Set<string> }>, unmapped: "null" | "keep"): Promise<void> {
  const { old2new, news } = maps[obj];
  const { data, error } = await db.from(table).select(`id, ${col}`).not(col, "is", null);
  if (error) { console.log(`  ${table}.${col}: SELECT ERR ${error.message}`); return; }
  const rows = (data as unknown as Record<string, string>[] | null) ?? [];
  let remapped = 0, nulled = 0, kept = 0, already = 0;
  for (const r of rows) {
    const v = r[col];
    if (v == null) continue;
    if (news.has(v)) { already++; continue; }       // already a new id
    const nv = old2new.get(v);
    if (nv) { if (!DRY) await db.from(table).update({ [col]: nv }).eq("id", r.id); remapped++; }
    else if (unmapped === "null") { if (!DRY) await db.from(table).update({ [col]: null }).eq("id", r.id); nulled++; }
    else kept++;
  }
  console.log(`  ${table}.${col} (${obj}): remapped ${remapped} · nulled ${nulled} · kept-old ${kept} · already-new ${already}`);
}

/** Re-key a PK-keyed text id column (crm_customer_flags). */
async function rekeyPk(table: string, pk: string, obj: Obj, maps: Record<Obj, { old2new: Map<string, string>; news: Set<string> }>): Promise<void> {
  const { old2new, news } = maps[obj];
  const { data } = await db.from(table).select("*");
  const rows = (data as Record<string, unknown>[] | null) ?? [];
  let remapped = 0, dropped = 0, already = 0;
  for (const r of rows) {
    const v = String(r[pk]);
    if (news.has(v)) { already++; continue; }
    const nv = old2new.get(v);
    if (nv) { if (!DRY) await db.from(table).update({ [pk]: nv }).eq(pk, v); remapped++; }
    else { if (!DRY) await db.from(table).delete().eq(pk, v); dropped++; }
  }
  console.log(`  ${table}.${pk} (${obj}, re-key): remapped ${remapped} · dropped-unmapped ${dropped} · already-new ${already}`);
}

async function main(): Promise<void> {
  console.log(DRY ? "DRY RUN — no writes\n" : "REMAPPING (service client)\n");
  const maps = await loadMaps();
  console.log(`idmap: companies ${maps.companies.old2new.size} · contacts ${maps.contacts.old2new.size} · deals ${maps.deals.old2new.size}\n`);

  // Deals (all mapped)
  await remap("deal_appraisals", "hs_deal_id", "deals", maps, "keep");
  await remap("onboarding_cases", "hubspot_deal_id", "deals", maps, "null");
  await remap("billing_accounts", "hubspot_deal_id", "deals", maps, "null");
  await remap("meetings", "hs_deal_id", "deals", maps, "null");
  // Companies
  await remap("onboarding_cases", "hubspot_company_id", "companies", maps, "null");
  await remap("billing_accounts", "hubspot_company_id", "companies", maps, "null");
  await remap("meetings", "hs_company_id", "companies", maps, "null");
  await rekeyPk("crm_customer_flags", "hubspot_company_id", "companies", maps);
  // Contacts (nullable → null; NOT NULL → keep old; intent_signals empty)
  await remap("lead_call_invites", "hs_contact_id", "contacts", maps, "null");
  await remap("meetings", "hs_contact_id", "contacts", maps, "null");
  await remap("hs_sends", "hs_contact_id", "contacts", maps, "keep");
  await remap("inbound_followups", "hs_contact_id", "contacts", maps, "keep");
  await remap("outreach_dispositions", "hs_contact_id", "contacts", maps, "keep");
  await remap("onboarding_stakeholders", "hubspot_contact_id", "contacts", maps, "keep");
  await rekeyPk("intent_signals", "hs_contact_id", "contacts", maps);

  // Owners → Jim (103743908), else unassigned
  if (!DRY) {
    await db.from("user_settings").update({ hubspot_owner_id: "103743908" }).eq("hubspot_owner_id", "86510668");
    await db.from("user_settings").update({ hubspot_owner_id: null }).not("hubspot_owner_id", "is", null).neq("hubspot_owner_id", "103743908");
  }
  console.log("\n  user_settings owners → 103743908 / unassigned");
  console.log("\nDone.");
  process.exit(0);
}
main().catch((e) => { console.error("FATAL", (e as Error)?.message ?? e); process.exit(1); });
