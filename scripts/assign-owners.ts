// Assign HubSpot owners on the NEW-account records (the clone skipped owners).
// Policy (Jim): records owned by old Jim (86510668) -> new Jim (103743908);
// records owned by the other, un-invited owners -> left unassigned.
// Pass --all to instead assign EVERY kept record to Jim regardless of old owner.
//
//   npx tsx scripts/assign-owners.ts --dry-run
//   npx tsx scripts/assign-owners.ts
//   npx tsx scripts/assign-owners.ts --all

import { config } from "dotenv";
config({ path: ".env.local", override: true });
import { serviceClient } from "../src/lib/db/client";

const NEW = process.env.HUBSPOT_TOKEN_NEW ?? "";
const JIM_NEW = "103743908";
const OWNER_MAP: Record<string, string> = { "86510668": JIM_NEW };
const DRY = process.argv.includes("--dry-run");
const ALL = process.argv.includes("--all");
const db = serviceClient();
type Obj = "companies" | "contacts" | "deals";

async function hs(path: string, body: unknown): Promise<number> {
  const r = await fetch(`https://api.hubapi.com${path}`, { method: "POST", headers: { Authorization: `Bearer ${NEW}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return r.status;
}

async function idmap(obj: Obj): Promise<Map<string, string>> {
  const m = new Map<string, string>(); let f = 0;
  for (;;) { const { data } = await db.from("hs_clone_idmap").select("old_id,new_id").eq("object_type", obj).range(f, f + 999); const rows = (data as { old_id: string; new_id: string }[] | null) ?? []; for (const r of rows) m.set(r.old_id, r.new_id); if (rows.length < 1000) break; f += 1000; }
  return m;
}

async function assign(obj: Obj): Promise<void> {
  const map = await idmap(obj);
  const updates: { id: string; properties: { hubspot_owner_id: string } }[] = [];
  let lastId: string | null = null;
  for (;;) {
    let q = db.from(`hs_mirror_${obj}`).select("id,properties").order("id", { ascending: true }).limit(1000);
    if (lastId) q = q.gt("id", lastId);
    const { data } = await q; const rows = (data as { id: string; properties: Record<string, string | null> }[] | null) ?? [];
    if (!rows.length) break;
    for (const r of rows) {
      lastId = r.id;
      const newId = map.get(r.id); if (!newId) continue;             // not kept/synced
      const target = ALL ? JIM_NEW : OWNER_MAP[String(r.properties.hubspot_owner_id ?? "")];
      if (target) updates.push({ id: newId, properties: { hubspot_owner_id: target } });
    }
    if (rows.length < 1000) break;
  }
  let done = 0, failed = 0;
  if (!DRY) {
    for (let i = 0; i < updates.length; i += 100) {
      const s = await hs(`/crm/v3/objects/${obj}/batch/update`, { inputs: updates.slice(i, i + 100) });
      if (s === 200) done += Math.min(100, updates.length - i); else failed += Math.min(100, updates.length - i);
    }
  }
  console.log(`  ${obj.padEnd(10)} to-assign ${updates.length}${DRY ? "" : ` · updated ${done} · failed ${failed}`}`);
}

async function main(): Promise<void> {
  if (!NEW) throw new Error("HUBSPOT_TOKEN_NEW not set");
  console.log(`${DRY ? "DRY RUN · " : ""}${ALL ? "ALL kept records → Jim" : "old-Jim records → Jim, rest unassigned"}\n`);
  for (const obj of ["companies", "contacts", "deals"] as Obj[]) await assign(obj);
  console.log("\nDone.");
  process.exit(0);
}
main().catch((e) => { console.error("FATAL", (e as Error)?.message ?? e); process.exit(1); });
