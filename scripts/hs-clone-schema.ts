// HubSpot schema cloner: copies the OLD account's CUSTOM property groups,
// custom properties (with enum options) and deal pipelines into the NEW account.
//
//   npx tsx scripts/hs-clone-schema.ts            # DRY RUN (reads old, writes nothing)
//   npx tsx scripts/hs-clone-schema.ts --apply    # writes to the new account
//
// Reads use HUBSPOT_TOKEN (old account); writes use HUBSPOT_TOKEN_NEW (new
// account private-app token, CRM schemas + objects scopes). Idempotent: existing
// groups/properties/pipelines are skipped (409). Standard HubSpot props/groups
// are never touched — only custom (hubspotDefined=false), and calculated /
// read-only / cross-object reference props are skipped (can't be API-created).

import { config } from "dotenv";
config({ path: ".env.local", override: true });

const OLD = process.env.HUBSPOT_TOKEN ?? "";
const NEW = process.env.HUBSPOT_TOKEN_NEW ?? "";
const APPLY = process.argv.includes("--apply");
const OBJECTS = ["companies", "contacts", "deals", "tasks"] as const;

interface HsOpt { label: string; value: string; displayOrder?: number; hidden?: boolean }
interface HsProp {
  name: string; label: string; type: string; fieldType: string; groupName: string;
  description?: string; hubspotDefined?: boolean; calculated?: boolean;
  modificationMetadata?: { readOnlyValue?: boolean }; options?: HsOpt[]; referencedObjectType?: string;
}
interface HsGroup { name: string; label: string; displayOrder?: number; hubspotDefined?: boolean }
interface HsStage { label: string; displayOrder?: number; metadata?: Record<string, string> }
interface HsPipeline { label: string; displayOrder?: number; stages: HsStage[] }

async function hs(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> | null; text: string }> {
  const res = await fetch(`https://api.hubapi.com${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
  return { status: res.status, json, text };
}

async function cloneObject(obj: string): Promise<void> {
  const propsRes = await hs(OLD, "GET", `/crm/v3/properties/${obj}`);
  const groupsRes = await hs(OLD, "GET", `/crm/v3/properties/${obj}/groups`);
  const props = (propsRes.json?.results as HsProp[] | undefined) ?? [];
  const groups = (groupsRes.json?.results as HsGroup[] | undefined) ?? [];
  const customGroups = groups.filter((g) => !g.hubspotDefined);
  const creatable = props.filter((p) => !p.hubspotDefined && !p.calculated && !p.modificationMetadata?.readOnlyValue && !p.referencedObjectType);
  const skipped = props.filter((p) => !p.hubspotDefined && (p.calculated || p.modificationMetadata?.readOnlyValue || p.referencedObjectType));

  console.log(`\n═══ ${obj.toUpperCase()} ═══  custom groups ${customGroups.length} · props to clone ${creatable.length} · skipping ${skipped.length} (calculated/read-only/ref)`);

  if (!APPLY) {
    for (const g of customGroups) console.log(`  [group] ${g.name}  "${g.label}"`);
    for (const p of creatable) console.log(`  [prop]  ${p.name.padEnd(42)} ${p.type}/${p.fieldType}${p.options?.length ? `  (${p.options.length} opts)` : ""}`);
    return;
  }

  for (const g of customGroups) {
    const r = await hs(NEW, "POST", `/crm/v3/properties/${obj}/groups`, { name: g.name, label: g.label, displayOrder: g.displayOrder });
    console.log(`  group ${g.name}: ${r.status === 201 ? "created" : r.status === 409 ? "exists" : `ERR ${r.status} ${r.text.slice(0, 120)}`}`);
  }
  let created = 0, exists = 0, failed = 0;
  for (const p of creatable) {
    const payload: Record<string, unknown> = { name: p.name, label: p.label, type: p.type, fieldType: p.fieldType, groupName: p.groupName, description: p.description ?? "" };
    // HubSpot rejects enum options with blank values on create — drop them.
    const opts = (p.options ?? []).filter((o) => String(o.value ?? "").trim() !== "");
    if (opts.length) payload.options = opts.map((o, i) => ({ label: o.label, value: o.value, displayOrder: o.displayOrder ?? i, hidden: !!o.hidden }));
    const r = await hs(NEW, "POST", `/crm/v3/properties/${obj}`, payload);
    if (r.status === 201) created++;
    else if (r.status === 409) exists++;
    else { failed++; console.log(`  ✗ ${p.name}: ${r.status} ${r.text.slice(0, 160)}`); }
  }
  console.log(`  props → created ${created} · existed ${exists} · failed ${failed}`);
}

async function clonePipelines(): Promise<void> {
  const r = await hs(OLD, "GET", `/crm/v3/pipelines/deals`);
  const pipes = (r.json?.results as HsPipeline[] | undefined) ?? [];
  console.log(`\n═══ DEAL PIPELINES ═══ (${pipes.length})`);
  for (const p of pipes) {
    console.log(`  ${p.label} — ${p.stages.length} stages: ${p.stages.map((s) => s.label).join(" → ")}`);
    if (APPLY) {
      const payload = {
        label: p.label, displayOrder: p.displayOrder ?? 0,
        stages: p.stages.map((s, i) => ({
          label: s.label, displayOrder: s.displayOrder ?? i,
          metadata: { isClosed: String(s.metadata?.isClosed ?? "false"), probability: String(s.metadata?.probability ?? "0.5") },
        })),
      };
      const cr = await hs(NEW, "POST", `/crm/v3/pipelines/deals`, payload);
      const already = cr.status === 400 && /already exists/i.test(cr.text);
      console.log(`    → ${cr.status === 201 ? "created" : already ? "exists" : `ERR ${cr.status} ${cr.text.slice(0, 160)}`}`);
    }
  }
}

async function main(): Promise<void> {
  if (!OLD) throw new Error("HUBSPOT_TOKEN (old account) not set");
  if (APPLY && !NEW) throw new Error("--apply needs HUBSPOT_TOKEN_NEW (new-account private-app token)");
  console.log(APPLY
    ? "APPLYING schema clone → NEW account (idempotent; existing items skipped)"
    : "DRY RUN — reading OLD account only, nothing written. Re-run with --apply + HUBSPOT_TOKEN_NEW to execute.");
  for (const obj of OBJECTS) await cloneObject(obj);
  await clonePipelines();
  console.log("\nDone.");
}
main().then(() => process.exit(0)).catch((e) => { console.error("ERR", (e as Error)?.message ?? e); process.exit(1); });
