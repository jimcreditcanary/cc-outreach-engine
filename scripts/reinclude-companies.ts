// Re-include specific companies into the NEW HubSpot account that were dropped
// by the Services/GoS exclusion but are actually customers. Recreates the company
// (+ its contacts) in new, records the id map, and restores the crm_customer_flag.
// Idempotent: anything already mapped is reused, not duplicated.
//
//   npx tsx scripts/reinclude-companies.ts --ids 450625656049,451930591422
//   npx tsx scripts/reinclude-companies.ts --ids <id> --no-contacts

import { config } from "dotenv";
config({ path: ".env.local", override: true });
import { serviceClient } from "../src/lib/db/client";

const NEW = process.env.HUBSPOT_TOKEN_NEW ?? "";
const API = "https://api.hubapi.com";
const DROP = new Set(["hubspot_owner_id", "hubspot_team_id", "hs_all_owner_ids", "hs_all_team_ids", "hs_user_ids_of_all_owners", "hs_all_accessible_team_ids", "hubspot_owner_assigneddate", "associatedcompanyid"]);
const db = serviceClient();

async function hs(method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> | null; text: string }> {
  const res = await fetch(`${API}${path}`, { method, headers: { Authorization: `Bearer ${NEW}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text(); let json: Record<string, unknown> | null = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
  return { status: res.status, json, text };
}

async function writableProps(obj: string): Promise<Set<string>> {
  const r = await hs("GET", `/crm/v3/properties/${obj}`);
  const results = (r.json?.results as { name: string; calculated?: boolean; modificationMetadata?: { readOnlyValue?: boolean } }[] | undefined) ?? [];
  const set = new Set<string>();
  for (const p of results) { if (p.calculated || p.modificationMetadata?.readOnlyValue || DROP.has(p.name)) continue; set.add(p.name); }
  return set;
}
function payload(props: Record<string, string | null>, writable: Set<string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(props)) { if (v == null || v === "" || !writable.has(k)) continue; out[k] = String(v); }
  return out;
}
async function createOne(obj: string, props: Record<string, string>): Promise<string | null> {
  const p = { ...props };
  for (let i = 0; i < 8; i++) {
    const r = await hs("POST", `/crm/v3/objects/${obj}`, { properties: p });
    if (r.status === 201 && r.json?.id) return String(r.json.id);
    if (r.status !== 400) return null;
    const bad = new Set<string>();
    for (const m of r.text.matchAll(/"name":"([a-z0-9_]+)"/gi)) bad.add(m[1]!);
    const names = [...bad].filter((n) => n in p); if (!names.length) return null;
    for (const n of names) delete p[n];
  }
  return null;
}
async function mapped(obj: "companies" | "contacts", oldId: string): Promise<string | null> {
  const { data } = await db.from("hs_clone_idmap").select("new_id").eq("object_type", obj).eq("old_id", oldId).maybeSingle();
  return (data as { new_id: string } | null)?.new_id ?? null;
}
async function saveMap(obj: "companies" | "contacts", oldId: string, newId: string): Promise<void> {
  await db.from("hs_clone_idmap").upsert({ object_type: obj, old_id: oldId, new_id: newId, synced_at: new Date().toISOString() }, { onConflict: "object_type,old_id" });
}

async function main(): Promise<void> {
  const idsArg = (() => { const i = process.argv.indexOf("--ids"); return i >= 0 ? (process.argv[i + 1] ?? "") : ""; })();
  const withContacts = !process.argv.includes("--no-contacts");
  const ids = idsArg.split(",").map((s) => s.trim()).filter(Boolean);
  if (!NEW) throw new Error("HUBSPOT_TOKEN_NEW not set");
  if (!ids.length) throw new Error("pass --ids <comma-separated old company ids>");

  const coWritable = await writableProps("companies");
  const ctWritable = withContacts ? await writableProps("contacts") : new Set<string>();

  for (const oldCo of ids) {
    const { data: co } = await db.from("hs_mirror_companies").select("name,properties").eq("id", oldCo).maybeSingle();
    if (!co) { console.log(`✗ ${oldCo}: not in snapshot`); continue; }
    let newCo = await mapped("companies", oldCo);
    if (!newCo) {
      newCo = await createOne("companies", { ...payload((co as { properties: Record<string, string | null> }).properties, coWritable), legacy_hubspot_id: oldCo });
      if (!newCo) { console.log(`✗ ${oldCo}: company create failed`); continue; }
      await saveMap("companies", oldCo, newCo);
    }
    console.log(`✓ ${(co as { name?: string }).name ?? oldCo}  old ${oldCo} → new ${newCo}`);

    // restore the customer flag on the NEW company id
    await db.from("crm_customer_flags").upsert({ hubspot_company_id: newCo, is_customer: true }, { onConflict: "hubspot_company_id" });

    if (withContacts) {
      const { data: cts } = await db.from("hs_mirror_contacts").select("id,properties").eq("company_id", oldCo);
      let made = 0;
      for (const ct of ((cts as { id: string; properties: Record<string, string | null> }[] | null) ?? [])) {
        let newCt = await mapped("contacts", ct.id);
        if (!newCt) { newCt = await createOne("contacts", { ...payload(ct.properties, ctWritable), legacy_hubspot_id: ct.id }); if (!newCt) continue; await saveMap("contacts", ct.id, newCt); }
        // associate contact → company (HUBSPOT_DEFINED default type 1)
        await hs("POST", `/crm/v4/associations/contacts/companies/batch/create`, { inputs: [{ from: { id: newCt }, to: { id: newCo }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 1 }] }] });
        made++;
      }
      console.log(`    contacts re-included: ${made}`);
    }
  }
  console.log("\nDone.");
  process.exit(0);
}
main().catch((e) => { console.error("FATAL", (e as Error)?.message ?? e); process.exit(1); });
