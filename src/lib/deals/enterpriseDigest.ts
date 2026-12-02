// Enterprise Sales Pipeline digest — one clean, batch-assembled JSON view of every
// open Enterprise deal, with the veepveep "enhanced notes" (the stored MEDDICC
// appraisal) folded in alongside company, contacts, commercials and activity.
// Powers /api/deals/enterprise-digest, which an external agent (Grok) reads to
// review deals and propose re-engage / keep-warm routes. Read-only; batched so it
// stays within one serverless invocation regardless of deal count.

import { hsFetch } from "../hubspot/client";
import { dealPipelines, revenueFromLineItems, dealRecentNotes, type DealLineItem } from "../hubspot/repo";
import { getCrm } from "../crm";
import type { serviceClient } from "../db/client";

type DB = ReturnType<typeof serviceClient>;

export interface DigestDeal {
  id: string;
  name: string | null;
  stage: string | null;
  amount: number | null;
  currency: string | null;
  close_date: string | null;
  owner: string | null;
  next_step: string | null;
  url: string;
  company: { id: string; name: string | null } | null;
  contacts: { id: string; name: string | null; title: string | null; email: string | null }[];
  activity: { next_meeting_at: string | null; next_meeting_name: string | null; last_contacted: string | null; days_since_contact: number | null };
  commercials: { priced: boolean; line_item_count: number; total_contract_value: number | null; line_items: { name: string | null; quantity: number | null; price: number | null; amount: number | null; term: string | null }[] };
  enhanced_notes: { appraised_at: string | null; summary: string | null; biggest_gap: string | null; next_best_action: string | null; meddicc: unknown } | null;
  recent_notes?: { ts: string | null; body: string }[];
}

export interface EnterpriseDigest {
  pipeline: string | null;
  generated_at: string;
  count: number;
  deals: DigestDeal[];
}

const ACT_PROPS = ["hs_next_meeting_start_time", "hs_next_meeting_name", "notes_last_contacted"] as const;
type AssocBatch = { results?: { from?: { id?: string | number }; to?: { toObjectId?: string | number; id?: string | number }[] }[] };

function assocMap(res: AssocBatch): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const r of res.results ?? []) {
    const from = r.from?.id != null ? String(r.from.id) : null;
    if (!from) continue;
    m.set(from, (r.to ?? []).map((t) => String(t.toObjectId ?? t.id ?? "")).filter(Boolean));
  }
  return m;
}

async function batchRead(obj: "companies" | "contacts", ids: string[], props: string[]): Promise<Map<string, Record<string, string | null | undefined>>> {
  const out = new Map<string, Record<string, string | null | undefined>>();
  for (let i = 0; i < ids.length; i += 100) {
    const res = await hsFetch<{ results?: { id: string | number; properties?: Record<string, string | null | undefined> }[] }>(
      `/crm/v3/objects/${obj}/batch/read`,
      { method: "POST", body: { properties: props, inputs: ids.slice(i, i + 100).map((id) => ({ id })) } },
    );
    for (const o of res.results ?? []) out.set(String(o.id), o.properties ?? {});
  }
  return out;
}

function daysSince(iso: string | null): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : Math.max(0, Math.floor((Date.now() - t) / 86_400_000));
}

export async function buildEnterpriseDigest(db: DB, opts: { limit?: number; notes?: boolean } = {}): Promise<EnterpriseDigest> {
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 200);
  const generated_at = new Date().toISOString();

  // 1. Enterprise pipeline + its open stages.
  const pipelines = await dealPipelines();
  const pipe = pipelines.find((p) => /enterprise/i.test(p.label)) ?? pipelines[0] ?? null;
  if (!pipe) return { pipeline: null, generated_at, count: 0, deals: [] };
  const openStageIds = pipe.stages.filter((s) => !s.isClosed).map((s) => s.id);

  // 2. Open deals (stalest first).
  const { records } = await getCrm().listDeals({ stages: openStageIds, limit, sort: { col: "last_contacted", dir: "asc" } });
  if (!records.length) return { pipeline: pipe.label, generated_at, count: 0, deals: [] };
  const dealIds = records.map((d) => d.id);
  const inputs = dealIds.map((id) => ({ id }));

  // 3. Associations + object reads (batched).
  const [coAssoc, ctAssoc] = await Promise.all([
    hsFetch<AssocBatch>(`/crm/v4/associations/deals/companies/batch/read`, { method: "POST", body: { inputs } }),
    hsFetch<AssocBatch>(`/crm/v4/associations/deals/contacts/batch/read`, { method: "POST", body: { inputs } }),
  ]);
  const coByDeal = assocMap(coAssoc);
  const ctByDeal = assocMap(ctAssoc);
  const companyIds = [...new Set([...coByDeal.values()].flat())];
  const contactIds = [...new Set([...ctByDeal.values()].flat())];
  const [coProps, ctProps] = await Promise.all([
    companyIds.length ? batchRead("companies", companyIds, ["name", ...ACT_PROPS]) : Promise.resolve(new Map()),
    contactIds.length ? batchRead("contacts", contactIds, ["firstname", "lastname", "jobtitle", "email", ...ACT_PROPS]) : Promise.resolve(new Map()),
  ]);

  // 4. veepveep stores (batched): latest appraisal per deal + all line items.
  const [{ data: apprRows }, { data: liRows }] = await Promise.all([
    db.from("deal_appraisals").select("hs_deal_id, summary, biggest_gap, next_best_action, meddicc, created_at").in("hs_deal_id", dealIds).order("created_at", { ascending: false }),
    db.from("deal_line_items").select("hubspot_deal_id, name, quantity, price, amount, term, sort_order").in("hubspot_deal_id", dealIds).order("sort_order", { ascending: true }),
  ]);
  const apprByDeal = new Map<string, { summary: string | null; biggest_gap: string | null; next_best_action: string | null; meddicc: unknown; created_at: string }>();
  for (const r of ((apprRows as { hs_deal_id: string; summary: string | null; biggest_gap: string | null; next_best_action: string | null; meddicc: unknown; created_at: string }[] | null) ?? [])) {
    if (!apprByDeal.has(r.hs_deal_id)) apprByDeal.set(r.hs_deal_id, r); // first = newest (ordered desc)
  }
  const liByDeal = new Map<string, DealLineItem[]>();
  for (const r of ((liRows as { hubspot_deal_id: string; name: string | null; quantity: number | null; price: number | null; amount: number | null; term: string | null }[] | null) ?? [])) {
    const arr = liByDeal.get(r.hubspot_deal_id) ?? liByDeal.set(r.hubspot_deal_id, []).get(r.hubspot_deal_id)!;
    arr.push({ id: "", name: r.name, sku: null, quantity: r.quantity, price: r.price, amount: r.amount, term: r.term, properties: {} });
  }

  // 5. Optional recent HubSpot notes (per-deal; off by default — costs 2 calls/deal).
  const notesByDeal = new Map<string, { ts: string | null; body: string }[]>();
  if (opts.notes) {
    await Promise.all(records.map(async (d) => { notesByDeal.set(d.id, await dealRecentNotes(d.id, 3).catch(() => [])); }));
  }

  // 6. Assemble.
  const deals: DigestDeal[] = records.map((d) => {
    const coId = (coByDeal.get(d.id) ?? [])[0] ?? null;
    const coP = coId ? coProps.get(coId) : undefined;
    const contacts = (ctByDeal.get(d.id) ?? []).map((cid) => {
      const p = ctProps.get(cid) ?? {};
      const name = [p.firstname, p.lastname].map((s) => (s ?? "").trim()).filter(Boolean).join(" ") || (p.email ?? null);
      return { id: cid, name: name || null, title: (p.jobtitle ?? null) || null, email: (p.email ?? null) || null };
    });

    // Activity across deal + company + contacts.
    const meetingCands: { at: string; name: string | null }[] = [];
    let lastContacted = d.last_contacted ?? null;
    if (d.next_meeting_at) meetingCands.push({ at: d.next_meeting_at, name: d.next_meeting_name });
    for (const p of [coP, ...(ctByDeal.get(d.id) ?? []).map((cid) => ctProps.get(cid))]) {
      if (!p) continue;
      if (p.hs_next_meeting_start_time) meetingCands.push({ at: p.hs_next_meeting_start_time, name: p.hs_next_meeting_name ?? null });
      const lc = p.notes_last_contacted;
      if (lc && (!lastContacted || lc > lastContacted)) lastContacted = lc;
    }
    meetingCands.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const nextMeeting = meetingCands[0] ?? null;

    const items = liByDeal.get(d.id) ?? [];
    const rev = items.length ? revenueFromLineItems(items, d.currency) : null;
    const appr = apprByDeal.get(d.id) ?? null;

    const deal: DigestDeal = {
      id: d.id,
      name: d.name,
      stage: d.stage,
      amount: rev ? rev.tcv : d.amount,
      currency: d.currency,
      close_date: d.close_date,
      owner: d.owner_name,
      next_step: d.next_step,
      url: d.url,
      company: coId ? { id: coId, name: (coP?.name ?? null) || null } : null,
      contacts,
      activity: {
        next_meeting_at: nextMeeting?.at ?? null,
        next_meeting_name: nextMeeting?.name ?? null,
        last_contacted: lastContacted,
        days_since_contact: daysSince(lastContacted),
      },
      commercials: {
        priced: items.length > 0,
        line_item_count: items.length,
        total_contract_value: rev ? rev.tcv : null,
        line_items: items.map((li) => ({ name: li.name, quantity: li.quantity, price: li.price, amount: li.amount, term: li.term })),
      },
      enhanced_notes: appr ? { appraised_at: appr.created_at, summary: appr.summary, biggest_gap: appr.biggest_gap, next_best_action: appr.next_best_action, meddicc: appr.meddicc } : null,
    };
    if (opts.notes) deal.recent_notes = notesByDeal.get(d.id) ?? [];
    return deal;
  });

  return { pipeline: pipe.label, generated_at, count: deals.length, deals };
}
