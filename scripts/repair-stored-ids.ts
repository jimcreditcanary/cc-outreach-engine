// Repair veepveep's stored HubSpot ids after the clean re-sync.
// The bad cutover remap wrote SCRAMBLED new ids (newA) into veepveep's tables.
// The clean re-sync produced correct new ids (newB). This maps newA → newB by
// joining the saved scrambled map (old↔newA) with the fresh hs_clone_idmap
// (old↔newB) on the old id, then rewrites every stored-id column.
// Values that aren't a scrambled-new id (nulls, kept-old) are left untouched.
//
//   npx tsx scripts/repair-stored-ids.ts --dry-run
//   npx tsx scripts/repair-stored-ids.ts

import { config } from "dotenv";
config({ path: ".env.local", override: true });
import { readFileSync } from "fs";
import { serviceClient } from "../src/lib/db/client";

type Obj = "companies" | "contacts" | "deals";
const DRY = process.argv.includes("--dry-run");
const SCRAMBLED_PATH = "/private/tmp/claude-501/-Users-jamesfell/5f6fb879-ad40-4f7a-a899-7c4df6b89c4b/scratchpad/scrambled_idmap.json";
const db = serviceClient();

async function freshIdmap(obj: Obj): Promise<Map<string, string>> {
  const m = new Map<string, string>(); let from = 0; const page = 1000;
  for (;;) { const { data } = await db.from("hs_clone_idmap").select("old_id,new_id").eq("object_type", obj).range(from, from + page - 1); const rows = (data as { old_id: string; new_id: string }[] | null) ?? []; for (const r of rows) m.set(r.old_id, r.new_id); if (rows.length < page) break; from += page; }
  return m;
}

/** newA → newB for an object, via old as the join key. */
async function buildNewAtoNewB(): Promise<Record<Obj, Map<string, string>>> {
  const scrambled = JSON.parse(readFileSync(SCRAMBLED_PATH, "utf8")) as Record<Obj, [string, string][]>;
  const out = {} as Record<Obj, Map<string, string>>;
  for (const obj of ["companies", "contacts", "deals"] as Obj[]) {
    const fresh = await freshIdmap(obj);
    const map = new Map<string, string>();
    for (const [oldId, newA] of scrambled[obj]) { const newB = fresh.get(oldId); if (newB) map.set(newA, newB); }
    out[obj] = map;
    console.log(`  ${obj}: scrambled ${scrambled[obj].length} · fresh ${fresh.size} · newA→newB ${map.size}`);
  }
  return out;
}

async function remapCol(table: string, col: string, m: Map<string, string>, pk = false): Promise<void> {
  const { data, error } = await db.from(table).select(pk ? col : `id, ${col}`).not(col, "is", null);
  if (error) { console.log(`  ${table}.${col}: ERR ${error.message}`); return; }
  const rows = (data as unknown as Record<string, string>[] | null) ?? [];
  let fixed = 0, left = 0;
  for (const r of rows) {
    const v = r[col]; if (v == null) continue;
    const nb = m.get(v);
    if (nb && nb !== v) { if (!DRY) { if (pk) await db.from(table).update({ [col]: nb }).eq(col, v); else await db.from(table).update({ [col]: nb }).eq("id", r.id); } fixed++; }
    else left++;
  }
  console.log(`  ${table}.${col}: fixed ${fixed} · left ${left}`);
}

async function main(): Promise<void> {
  console.log(DRY ? "DRY RUN\n" : "REPAIRING stored ids\n");
  const m = await buildNewAtoNewB();
  console.log();
  // deals
  await remapCol("deal_appraisals", "hs_deal_id", m.deals);
  await remapCol("onboarding_cases", "hubspot_deal_id", m.deals);
  await remapCol("billing_accounts", "hubspot_deal_id", m.deals);
  await remapCol("meetings", "hs_deal_id", m.deals);
  await remapCol("deal_line_items", "hubspot_deal_id", m.deals);
  // companies
  await remapCol("onboarding_cases", "hubspot_company_id", m.companies);
  await remapCol("billing_accounts", "hubspot_company_id", m.companies);
  await remapCol("meetings", "hs_company_id", m.companies);
  await remapCol("crm_customer_flags", "hubspot_company_id", m.companies, true);
  // contacts
  await remapCol("hs_sends", "hs_contact_id", m.contacts);
  await remapCol("inbound_followups", "hs_contact_id", m.contacts);
  await remapCol("outreach_dispositions", "hs_contact_id", m.contacts);
  await remapCol("onboarding_stakeholders", "hubspot_contact_id", m.contacts);
  await remapCol("lead_call_invites", "hs_contact_id", m.contacts);
  await remapCol("meetings", "hs_contact_id", m.contacts);
  await remapCol("intent_signals", "hs_contact_id", m.contacts, true);
  console.log("\nDone.");
  process.exit(0);
}
main().catch((e) => { console.error("FATAL", (e as Error)?.message ?? e); process.exit(1); });
