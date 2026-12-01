// Old → new HubSpot account clone engine.
//
// Reads the nightly OLD-account snapshot (hs_mirror_*, see 047) and pushes it
// into the NEW account (HUBSPOT_TOKEN_NEW), maintaining an old→new id map in
// hs_clone_idmap so re-runs UPDATE the same record rather than duplicating.
//
//   mode "backfill"    — every snapshot row (first-time seed; run from a script,
//                        not the 300s cron). Optional `limit` for a capped test.
//   mode "incremental" — only rows changed since the last run, plus any not yet
//                        mapped. Small + fast; this is what the nightly cron runs.
//
// Remapping handled here:
//   • deal pipeline + dealstage → matched by LABEL (ids differ per account).
//   • associations (deal→company, deal→contact, contact→company) → remapped via
//     the id map and asserted with HubSpot-defined default association types.
// Deliberately NOT copied: owner/team fields (owners don't exist in the new
// account until users are invited at cutover) and calculated / read-only props.

import type { serviceClient } from "../db/client";

type DB = ReturnType<typeof serviceClient>;
export type ObjType = "companies" | "contacts" | "deals";
export type Mode = "backfill" | "incremental";

const OLD = () => process.env.HUBSPOT_TOKEN ?? "";
const NEW = () => process.env.HUBSPOT_TOKEN_NEW ?? "";
const API = "https://api.hubapi.com";

// Never copy verbatim: owner/team fields (no owner map until cutover) and
// associatedcompanyid (an OLD-account id — the association is rebuilt, remapped,
// by the associations pass instead).
const DROP_PROPS = new Set([
  "hubspot_owner_id", "hubspot_team_id", "hs_all_owner_ids", "hs_all_team_ids",
  "hs_user_ids_of_all_owners", "hs_all_accessible_team_ids", "hubspot_owner_assigneddate",
  "associatedcompanyid",
]);

// HubSpot-defined default association type ids (category HUBSPOT_DEFINED).
const ASSOC_TYPE: Record<string, number> = {
  "deals->companies": 5, "deals->contacts": 3, "contacts->companies": 1,
};

// Stamped on every created record (custom text prop in the new account) = the old
// account id. Makes the old→new id map recoverable by reading it back, so batch
// creates (which don't preserve input order) can be mapped correctly and the map
// can never scramble. Create the prop in new before syncing (schema clone / setup).
const LEGACY_PROP = "legacy_hubspot_id";

// target_group values excluded from the new account to stay under its 25k object
// cap (Services = internal name for Accountants; plus Game of Skill). Configurable
// so the groups can be re-added later without a code change. Records attached to a
// deal are always kept regardless (see buildExclusion).
const EXCLUDE_GROUPS = new Set(
  (process.env.HS_CLONE_EXCLUDE_GROUPS ?? "Services,Game of Skill").split(",").map((s) => s.trim()).filter(Boolean),
);

interface HsResp { status: number; json: Record<string, unknown> | null; text: string }
async function hs(token: string, method: string, path: string, body?: unknown): Promise<HsResp> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    // Back off on rate-limit (429) / transient 5xx.
    if ((res.status === 429 || res.status >= 500) && attempt < 5) {
      const retry = Number(res.headers.get("retry-after")) || 2 ** attempt;
      await new Promise((r) => setTimeout(r, retry * 1000));
      continue;
    }
    const text = await res.text();
    let json: Record<string, unknown> | null = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
    return { status: res.status, json, text };
  }
}

interface PipeStage { label: string; id: string }
interface Pipeline { label: string; id: string; stages: PipeStage[] }
async function pipelines(token: string): Promise<Pipeline[]> {
  const r = await hs(token, "GET", "/crm/v3/pipelines/deals");
  const results = (r.json?.results as { label: string; id: string; stages?: { label: string; id: string }[] }[] | undefined) ?? [];
  return results.map((p) => ({ label: p.label, id: p.id, stages: (p.stages ?? []).map((s) => ({ label: s.label, id: s.id })) }));
}

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

/** old pipelineId→new, old stageId→new, matched by label. */
async function stageMaps(): Promise<{ pipe: Map<string, string>; stage: Map<string, string> }> {
  const [o, n] = await Promise.all([pipelines(OLD()), pipelines(NEW())]);
  const newByLabel = new Map(n.map((p) => [norm(p.label), p]));
  const pipe = new Map<string, string>();
  const stage = new Map<string, string>();
  for (const op of o) {
    const np = newByLabel.get(norm(op.label));
    if (!np) continue;
    pipe.set(op.id, np.id);
    const newStage = new Map(np.stages.map((s) => [norm(s.label), s.id]));
    for (const os of op.stages) {
      const ns = newStage.get(norm(os.label));
      if (ns) stage.set(os.id, ns);
    }
  }
  return { pipe, stage };
}

/** Writable property names in the NEW account for an object (what we may send). */
async function writableProps(obj: ObjType): Promise<Set<string>> {
  const r = await hs(NEW(), "GET", `/crm/v3/properties/${obj}`);
  const results = (r.json?.results as { name: string; calculated?: boolean; modificationMetadata?: { readOnlyValue?: boolean } }[] | undefined) ?? [];
  const set = new Set<string>();
  for (const p of results) {
    if (p.calculated || p.modificationMetadata?.readOnlyValue) continue;
    if (DROP_PROPS.has(p.name)) continue;
    set.add(p.name);
  }
  return set;
}

interface SnapRow { id: string; properties: Record<string, string | null>; associations: Record<string, { results?: { id: string | number }[] }> | null }

/** Page the snapshot table by keyset (id > lastId) — uses the PK index, so it
 *  won't time out at deep offsets the way range()/OFFSET does on 30k+ rows.
 *  Incremental filters on hs_lastmodifieddate >= since. */
async function* snapshotRows(db: DB, obj: ObjType, since: string | null, limit: number | null): AsyncGenerator<SnapRow> {
  const table = `hs_mirror_${obj}`;
  const page = 1000;
  let lastId: string | null = null, yielded = 0;
  for (;;) {
    let q = db.from(table).select("id,properties,associations").order("id", { ascending: true }).limit(page);
    if (lastId) q = q.gt("id", lastId);
    if (since) q = q.gte("properties->>hs_lastmodifieddate", since);
    const { data, error } = await q;
    if (error) throw new Error(`${table}: ${error.message}`);
    const rows = (data as SnapRow[] | null) ?? [];
    for (const r of rows) {
      yield r; lastId = r.id;
      if (limit && ++yielded >= limit) return;
    }
    if (rows.length < page) return;
  }
}

async function loadIdmap(db: DB, obj: ObjType): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  let from = 0; const page = 1000;
  for (;;) {
    const { data, error } = await db.from("hs_clone_idmap").select("old_id,new_id").eq("object_type", obj).range(from, from + page - 1);
    if (error) throw new Error(`idmap ${obj}: ${error.message}`);
    const rows = (data as { old_id: string; new_id: string }[] | null) ?? [];
    for (const r of rows) map.set(r.old_id, r.new_id);
    if (rows.length < page) return map;
    from += page;
  }
}

async function saveIdmap(db: DB, obj: ObjType, pairs: { old_id: string; new_id: string }[]): Promise<void> {
  for (let i = 0; i < pairs.length; i += 500) {
    const chunk = pairs.slice(i, i + 500).map((p) => ({ object_type: obj, old_id: p.old_id, new_id: p.new_id, synced_at: new Date().toISOString() }));
    const { error } = await db.from("hs_clone_idmap").upsert(chunk, { onConflict: "object_type,old_id" });
    if (error) throw new Error(`idmap upsert ${obj}: ${error.message}`);
  }
}

// ── Target-group exclusion (keep the new account under its 25k object cap) ──────
export interface ExclusionSets { dropCompanyIds: Set<string>; dealCompanyIds: Set<string>; dealContactIds: Set<string> }

/** Precompute, from the OLD snapshot: companies in an excluded target_group, and
 *  the companies/contacts attached to ANY deal (always protected from exclusion). */
export async function buildExclusion(db: DB): Promise<ExclusionSets> {
  const dropCompanyIds = new Set<string>();
  for await (const row of snapshotRows(db, "companies", null, null)) {
    const tg = row.properties.target_group;
    if (tg && EXCLUDE_GROUPS.has(tg)) dropCompanyIds.add(row.id);
  }
  const dealCompanyIds = new Set<string>(), dealContactIds = new Set<string>();
  for await (const row of snapshotRows(db, "deals", null, null)) {
    for (const a of row.associations?.companies?.results ?? []) dealCompanyIds.add(String(a.id));
    for (const a of row.associations?.contacts?.results ?? []) dealContactIds.add(String(a.id));
  }
  return { dropCompanyIds, dealCompanyIds, dealContactIds };
}

function contactCompanyId(row: SnapRow): string | null {
  if (row.properties.associatedcompanyid) return String(row.properties.associatedcompanyid);
  const a = row.associations?.companies?.results?.[0]?.id;
  return a != null ? String(a) : null;
}

/** A company is excluded if it's in an excluded target_group and has no deal. */
export function isExcludedCompany(row: SnapRow, ex: ExclusionSets): boolean {
  if (ex.dealCompanyIds.has(row.id)) return false;
  const tg = row.properties.target_group;
  return !!tg && EXCLUDE_GROUPS.has(tg);
}

/** A contact is excluded if (its own rollup group is excluded OR its company is an
 *  excluded company) and it has no deal — so a stale rollup can't leak one through. */
export function isExcludedContact(row: SnapRow, ex: ExclusionSets): boolean {
  if (ex.dealContactIds.has(row.id)) return false;
  const tg = row.properties.target_group;
  if (tg && EXCLUDE_GROUPS.has(tg)) return true;
  const co = contactCompanyId(row);
  return !!co && ex.dropCompanyIds.has(co);
}

function isExcluded(obj: ObjType, row: SnapRow, ex: ExclusionSets): boolean {
  return obj === "companies" ? isExcludedCompany(row, ex) : obj === "contacts" ? isExcludedContact(row, ex) : false;
}

/** Old-account ids of every excluded record of a type (for the prune pass). */
export async function excludedOldIds(db: DB, obj: "companies" | "contacts", ex: ExclusionSets): Promise<string[]> {
  const out: string[] = [];
  for await (const row of snapshotRows(db, obj, null, null)) if (isExcluded(obj, row, ex)) out.push(row.id);
  return out;
}

/** Archive a set of NEW-account records (recycle bin — recoverable) in batches. */
export async function archiveNew(obj: ObjType, newIds: string[]): Promise<{ archived: number; failed: number }> {
  let archived = 0, failed = 0;
  for (let i = 0; i < newIds.length; i += 100) {
    const inputs = newIds.slice(i, i + 100).map((id) => ({ id }));
    const r = await hs(NEW(), "POST", `/crm/v3/objects/${obj}/batch/archive`, { inputs });
    if (r.status === 204 || r.status === 200) archived += inputs.length; else failed += inputs.length;
  }
  return { archived, failed };
}

interface Ctx { writable: Set<string>; pipe: Map<string, string>; stage: Map<string, string> }

/** Build the writable property payload for one record (remapping deal stage). */
function payload(obj: ObjType, src: Record<string, string | null>, ctx: Ctx): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(src)) {
    if (v == null || v === "") continue;
    if (!ctx.writable.has(k)) continue;
    out[k] = String(v);
  }
  if (obj === "deals") {
    const np = src.pipeline ? ctx.pipe.get(src.pipeline) : undefined;
    const ns = src.dealstage ? ctx.stage.get(src.dealstage) : undefined;
    if (np) out.pipeline = np; else delete out.pipeline;
    if (ns) out.dealstage = ns; else delete out.dealstage;         // unmappable → new account's default stage
  }
  return out;
}

interface ObjCounts { created: number; updated: number; failed: number; dropped: Set<string> }

/** Property names HubSpot rejected in a 400, so we can drop them and retry.
 *  Account-config mismatches (a currency or a standard-enum option the new
 *  portal lacks) name the offending property; dropping it still lands the record. */
function invalidProps(r: HsResp): string[] {
  const names = new Set<string>();
  const errs = (r.json?.errors as { context?: { propertyName?: string[] } }[] | undefined) ?? [];
  for (const e of errs) for (const n of e.context?.propertyName ?? []) names.add(n);
  for (const m of r.text.matchAll(/"name":"([a-z0-9_]+)"/gi)) names.add(m[1]!);
  return [...names];
}

/** Create one record, dropping any property the portal rejects, until it lands. */
async function createOne(obj: ObjType, props: Record<string, string>, dropped: Set<string>): Promise<string | null> {
  const p = { ...props };
  for (let i = 0; i < 8; i++) {
    const r = await hs(NEW(), "POST", `/crm/v3/objects/${obj}`, { properties: p });
    if (r.status === 201 && r.json?.id) return String(r.json.id);
    if (r.status !== 400) return null;
    const bad = invalidProps(r).filter((n) => n in p);
    if (!bad.length) return null;
    for (const n of bad) { delete p[n]; dropped.add(n); }
  }
  return null;
}

async function updateOne(obj: ObjType, id: string, props: Record<string, string>, dropped: Set<string>): Promise<boolean> {
  const p = { ...props };
  for (let i = 0; i < 8; i++) {
    const r = await hs(NEW(), "PATCH", `/crm/v3/objects/${obj}/${id}`, { properties: p });
    if (r.status === 200) return true;
    if (r.status !== 400) return false;
    const bad = invalidProps(r).filter((n) => n in p);
    if (!bad.length) return false;
    for (const n of bad) { delete p[n]; dropped.add(n); }
  }
  return false;
}

/** Create/update a batch of records, recording new ids in the map. */
async function pushBatch(db: DB, obj: ObjType, items: { old_id: string; props: Record<string, string> }[], idmap: Map<string, string>, counts: ObjCounts): Promise<void> {
  const creates = items.filter((it) => !idmap.has(it.old_id));
  const updates = items.filter((it) => idmap.has(it.old_id));

  // CREATE
  for (let i = 0; i < creates.length; i += 100) {
    const chunk = creates.slice(i, i + 100);
    const r = await hs(NEW(), "POST", `/crm/v3/objects/${obj}/batch/create`, { inputs: chunk.map((c) => ({ properties: c.props })) });
    if (r.status === 201 || r.status === 200) {
      // Map each result back to its old id by the stamped legacy_hubspot_id — NOT
      // by array position: HubSpot does not return batch results in input order.
      const results = (r.json?.results as { id: string; properties?: Record<string, string> }[] | undefined) ?? [];
      const pairs = results
        .map((res) => ({ old_id: String(res.properties?.[LEGACY_PROP] ?? ""), new_id: String(res.id) }))
        .filter((p) => p.old_id);
      for (const p of pairs) idmap.set(p.old_id, p.new_id);
      await saveIdmap(db, obj, pairs);
      counts.created += pairs.length;
      if (pairs.length !== chunk.length) counts.failed += chunk.length - pairs.length; // any result missing the stamp
    } else if (r.status === 429 || r.status >= 500) {
      // Throttled / transient after hs() retries — don't cascade into per-record
      // ×8; leave them for the next incremental run.
      counts.failed += chunk.length;
    } else {
      // Genuine validation rejection (400) — isolate via self-healing per-record create.
      for (const c of chunk) {
        const newId = await createOne(obj, c.props, counts.dropped);
        if (newId) {
          const pair = { old_id: c.old_id, new_id: newId };
          idmap.set(pair.old_id, pair.new_id); await saveIdmap(db, obj, [pair]); counts.created++;
        } else { counts.failed++; }
      }
    }
  }
  // UPDATE
  for (let i = 0; i < updates.length; i += 100) {
    const chunk = updates.slice(i, i + 100);
    const inputs = chunk.map((c) => ({ id: idmap.get(c.old_id)!, properties: c.props }));
    const r = await hs(NEW(), "POST", `/crm/v3/objects/${obj}/batch/update`, { inputs });
    if (r.status === 200) counts.updated += chunk.length;
    else if (r.status === 429 || r.status >= 500) counts.failed += chunk.length; // transient — retry next run
    else {
      for (const c of chunk) {
        if (await updateOne(obj, idmap.get(c.old_id)!, c.props, counts.dropped)) counts.updated++; else counts.failed++;
      }
    }
  }
}

/** Assert default associations for a set of source records, remapped old→new. */
async function assertAssociations(
  obj: ObjType, rows: SnapRow[], maps: Record<ObjType, Map<string, string>>,
): Promise<number> {
  const pairsByTarget: Record<string, { fromOld: string; toOld: string }[]> = {};
  const targets: Partial<Record<ObjType, string>> = obj === "deals" ? { companies: "companies", contacts: "contacts" } : obj === "contacts" ? { companies: "companies" } : {};
  for (const [assocKey] of Object.entries(targets)) {
    const to = assocKey as ObjType;
    const key = `${obj}->${to}`;
    pairsByTarget[key] = [];
    for (const r of rows) {
      const assoc = r.associations?.[to]?.results ?? [];
      for (const a of assoc) pairsByTarget[key]!.push({ fromOld: r.id, toOld: String(a.id) });
    }
  }
  let made = 0;
  for (const [key, pairs] of Object.entries(pairsByTarget)) {
    const [fromObj, toObj] = key.split("->") as [ObjType, ObjType];
    const typeId = ASSOC_TYPE[key];
    const inputs = pairs
      .map((p) => {
        const from = maps[fromObj].get(p.fromOld); const to = maps[toObj].get(p.toOld);
        return from && to ? { from: { id: from }, to: { id: to }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: typeId }] } : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    for (let i = 0; i < inputs.length; i += 100) {
      const r = await hs(NEW(), "POST", `/crm/v4/associations/${fromObj}/${toObj}/batch/create`, { inputs: inputs.slice(i, i + 100) });
      if (r.status === 200 || r.status === 201) made += Math.min(100, inputs.length - i);
    }
  }
  return made;
}

export interface CloneObjectResult { object_type: ObjType; mode: Mode; source: number; excluded: number; created: number; updated: number; associated: number; failed: number; droppedProps: string[]; ok: boolean; error?: string }
export interface CloneResult { ok: boolean; objects: CloneObjectResult[] }

async function lastRunStart(db: DB, obj: ObjType): Promise<string | null> {
  const { data } = await db.from("hs_clone_runs").select("started_at").eq("object_type", obj).eq("ok", true).order("id", { ascending: false }).limit(1);
  return (data?.[0] as { started_at: string } | undefined)?.started_at ?? null;
}

async function cloneObject(db: DB, obj: ObjType, mode: Mode, maps: Record<ObjType, Map<string, string>>, limit: number | null, withAssoc: boolean, ex: ExclusionSets): Promise<CloneObjectResult> {
  const started = new Date().toISOString();
  const counts: ObjCounts = { created: 0, updated: 0, failed: 0, dropped: new Set() };
  let source = 0, associated = 0, excluded = 0;
  try {
    const sm = obj === "deals" ? await stageMaps() : { pipe: new Map<string, string>(), stage: new Map<string, string>() };
    const ctx: Ctx = { writable: await writableProps(obj), pipe: sm.pipe, stage: sm.stage };

    const idmap = maps[obj];
    const since = mode === "incremental" ? await lastRunStart(db, obj) : null;

    // Buffer rows so we can batch creates/updates and (optionally) associations.
    let buf: { old_id: string; props: Record<string, string> }[] = [];
    const touched: SnapRow[] = [];
    for await (const row of snapshotRows(db, obj, since, limit)) {
      if (isExcluded(obj, row, ex)) { excluded++; continue; }
      source++;
      buf.push({ old_id: row.id, props: { ...payload(obj, row.properties, ctx), [LEGACY_PROP]: row.id } });
      if (withAssoc) touched.push(row);
      if (buf.length >= 100) { await pushBatch(db, obj, buf, idmap, counts); buf = []; }
    }
    if (buf.length) await pushBatch(db, obj, buf, idmap, counts);

    if (withAssoc && touched.length) associated = await assertAssociations(obj, touched, maps);

    await db.from("hs_clone_runs").insert({ object_type: obj, mode, source, created: counts.created, updated: counts.updated, associated, failed: counts.failed, ok: counts.failed === 0, started_at: started, finished_at: new Date().toISOString() });
    return { object_type: obj, mode, source, excluded, created: counts.created, updated: counts.updated, failed: counts.failed, droppedProps: [...counts.dropped], associated, ok: counts.failed === 0 };
  } catch (e) {
    const error = (e as Error)?.message ?? String(e);
    await db.from("hs_clone_runs").insert({ object_type: obj, mode, source, created: counts.created, updated: counts.updated, associated, failed: counts.failed, ok: false, error, started_at: started, finished_at: new Date().toISOString() });
    return { object_type: obj, mode, source, excluded, created: counts.created, updated: counts.updated, failed: counts.failed, droppedProps: [...counts.dropped], associated, ok: false, error };
  }
}

export async function runHubspotClone(db: DB, opts: { mode?: Mode; only?: ObjType[]; limit?: number | null; associations?: boolean } = {}): Promise<CloneResult> {
  if (!OLD()) throw new Error("HUBSPOT_TOKEN (old account) not set");
  if (!NEW()) throw new Error("HUBSPOT_TOKEN_NEW (new account) not set");
  const mode: Mode = opts.mode ?? "incremental";
  const limit = opts.limit ?? null;
  const withAssoc = opts.associations ?? true;
  // Objects must run companies → contacts → deals so association targets exist first.
  const order: ObjType[] = ["companies", "contacts", "deals"];
  const want = (o: ObjType) => !opts.only || opts.only.includes(o);

  // Shared id maps — associations remap across object types.
  const maps: Record<ObjType, Map<string, string>> = {
    companies: await loadIdmap(db, "companies"),
    contacts: await loadIdmap(db, "contacts"),
    deals: await loadIdmap(db, "deals"),
  };

  const ex = await buildExclusion(db);
  const objects: CloneObjectResult[] = [];
  for (const o of order) if (want(o)) objects.push(await cloneObject(db, o, mode, maps, limit, withAssoc, ex));
  return { ok: objects.every((o) => o.ok), objects };
}
