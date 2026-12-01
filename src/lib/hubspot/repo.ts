// HubSpot implementation of CrmRepository. Reads go through the Search API
// (gives total + sort + paging in one call); associated company names are
// resolved with batch association + batch company reads (2 extra calls per
// page, not N+1). Writes are contacts-only for now — matching what P0 proved.
//
// Known scaffold limitations (tracked for later, see docs/HUBSPOT_MIGRATION.md):
//  - Free-text `q` uses HubSpot's contact search, which matches the contact's
//    `company` text property, not the associated company object's name. Matching
//    by associated-company name needs the name→ids→association-filter dance
//    (as in src/lib/contacts/search.ts); deferred.
//  - Search API can't page beyond the 10k-result window — fine for browsing,
//    a nudge toward the read-mirror for full-base operations.

import { hsFetch, invalidateCache, recordUrl } from "./client";
import { safeProps } from "./schema";
import { listOwners } from "./owners";
import {
  CONTACT_READ_PROPS, COMPANY_READ_PROPS, DEAL_READ_PROPS,
  fromHubspotContact, fromHubspotCompany, fromHubspotDeal,
  toHubspotContactProps, toHubspotCompanyProps,
} from "./mapping";
import type {
  CrmRepository, ContactRecord, CompanyRecord, DealRecord, ContactWrite, CompanyWrite,
  ListContactsOpts, ListCompaniesOpts, ListDealsOpts, Page,
} from "../crm/types";

const READ_TTL = Number(process.env.HUBSPOT_CACHE_TTL_MS ?? 15_000);

/** Fill owner_name on records off the cached owners map (one lookup, map reads
 *  per record). Records already carry owner_id from mapping. */
async function withOwners<T extends { owner_id: string | null; owner_name: string | null }>(records: T[]): Promise<T[]> {
  if (records.length === 0) return records;
  const owners = await listOwners();
  for (const r of records) r.owner_name = r.owner_id ? owners.get(r.owner_id)?.name ?? null : null;
  return records;
}

interface HsObj { id: string | number; properties: Record<string, string | null | undefined>; }
interface SearchResponse { total: number; results: HsObj[]; paging?: { next?: { after?: string } }; }

const CONTACT_SORT: Record<string, string> = {
  full_name: "lastname", job_title: "jobtitle", email: "email", created_at: "createdate",
};
const COMPANY_SORT: Record<string, string> = {
  name: "name", industry: "industry", created_at: "createdate",
};

interface SearchFilter { propertyName: string; operator: string; value?: string; values?: string[]; }
interface SearchBody {
  query?: string;
  filterGroups?: { filters: SearchFilter[] }[];
  sorts?: { propertyName: string; direction: "ASCENDING" | "DESCENDING" }[];
  properties: string[];
  limit: number;
  after?: string;
}

function search(objectType: string, body: SearchBody): Promise<SearchResponse> {
  return hsFetch<SearchResponse>(`/crm/v3/objects/${objectType}/search`, {
    method: "POST", body, cacheTtl: READ_TTL,
  });
}

// contactId → primary associated companyId (one batch call).
async function contactCompanyIds(contactIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (contactIds.length === 0) return out;
  const res = await hsFetch<{ results: { from: { id: string }; to: { toObjectId: string | number }[] }[] }>(
    `/crm/v4/associations/contacts/companies/batch/read`,
    { method: "POST", body: { inputs: contactIds.map((id) => ({ id })) }, cacheTtl: READ_TTL },
  );
  for (const r of res.results ?? []) {
    const first = r.to?.[0];
    if (first) out.set(String(r.from.id), String(first.toObjectId));
  }
  return out;
}

// companyId → name (one batch call).
export async function companyNames(companyIds: string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const unique = [...new Set(companyIds)];
  if (unique.length === 0) return out;
  const res = await hsFetch<{ results: HsObj[] }>(
    `/crm/v3/objects/companies/batch/read`,
    { method: "POST", body: { properties: ["name"], inputs: unique.map((id) => ({ id })) }, cacheTtl: READ_TTL },
  );
  for (const c of res.results ?? []) {
    const name = (c.properties?.name ?? "").trim();
    out.set(String(c.id), name || null);
  }
  return out;
}

async function attachCompanies(contacts: HsObj[]): Promise<ContactRecord[]> {
  const ids = contacts.map((c) => String(c.id));
  const byContact = await contactCompanyIds(ids);
  const names = await companyNames([...byContact.values()]);
  return contacts.map((c) => {
    const companyId = byContact.get(String(c.id)) ?? null;
    const company = companyId ? { id: companyId, name: names.get(companyId) ?? null } : null;
    return fromHubspotContact(c, company);
  });
}

export const hubspotRepo: CrmRepository = {
  async listContacts(opts: ListContactsOpts): Promise<Page<ContactRecord>> {
    const limit = Math.min(opts.limit ?? 100, 200);
    const sortCol = opts.sort?.col ?? "full_name";
    const body: SearchBody = {
      properties: await safeProps("contacts", CONTACT_READ_PROPS),
      limit,
      after: opts.after,
      sorts: [{
        propertyName: CONTACT_SORT[sortCol] ?? "lastname",
        direction: (opts.sort?.dir ?? "asc") === "asc" ? "ASCENDING" : "DESCENDING",
      }],
    };
    if (opts.q?.trim()) body.query = opts.q.trim();
    const cf: SearchFilter[] = [];
    if (opts.newOnly) cf.push({ propertyName: "hs_lead_status", operator: "EQ", value: "NEW" });
    if (opts.ownerId) cf.push({ propertyName: "hubspot_owner_id", operator: "EQ", value: opts.ownerId });
    if (opts.contactType) cf.push({ propertyName: "type", operator: "CONTAINS_TOKEN", value: opts.contactType });
    if (opts.bounced) cf.push({ propertyName: "hs_email_hard_bounce_reason_enum", operator: "HAS_PROPERTY" });
    if (cf.length) body.filterGroups = [{ filters: cf }];

    const res = await search("contacts", body);
    return {
      records: await withOwners(await attachCompanies(res.results ?? [])),
      total: res.total ?? 0,
      after: res.paging?.next?.after,
    };
  },

  async getContact(id: string): Promise<ContactRecord | null> {
    try {
      const obj = await hsFetch<HsObj & { associations?: { companies?: { results?: { id: string | number }[] } } }>(
        `/crm/v3/objects/contacts/${id}?properties=${(await safeProps("contacts", CONTACT_READ_PROPS)).join(",")}&associations=companies`,
        { cacheTtl: READ_TTL },
      );
      const companyId = obj.associations?.companies?.results?.[0]?.id;
      let company: { id: string; name: string | null } | null = null;
      if (companyId != null) {
        const names = await companyNames([String(companyId)]);
        company = { id: String(companyId), name: names.get(String(companyId)) ?? null };
      }
      return (await withOwners([fromHubspotContact(obj, company)]))[0]!;
    } catch (e) {
      if (isNotFound(e)) return null;
      throw e;
    }
  },

  async createContact(input: ContactWrite): Promise<ContactRecord> {
    const created = await hsFetch<HsObj>(`/crm/v3/objects/contacts`, {
      method: "POST", body: { properties: toHubspotContactProps(input) },
    });
    const id = String(created.id);
    if (input.company_id) await setContactCompany(id, input.company_id);
    invalidateCache();
    return (await this.getContact(id)) ?? fromHubspotContact(created);
  },

  async updateContact(id: string, patch: ContactWrite): Promise<ContactRecord> {
    const props = toHubspotContactProps(patch);
    if (Object.keys(props).length > 0) {
      await hsFetch<HsObj>(`/crm/v3/objects/contacts/${id}`, { method: "PATCH", body: { properties: props } });
    }
    if (patch.company_id) await setContactCompany(id, patch.company_id);
    invalidateCache();
    return (await this.getContact(id))!;
  },

  async listCompanies(opts: ListCompaniesOpts): Promise<Page<CompanyRecord>> {
    const limit = Math.min(opts.limit ?? 100, 200);
    const sortCol = opts.sort?.col ?? "name";
    const body: SearchBody = {
      properties: await safeProps("companies", COMPANY_READ_PROPS),
      limit,
      after: opts.after,
      sorts: [{
        propertyName: COMPANY_SORT[sortCol] ?? "name",
        direction: (opts.sort?.dir ?? "asc") === "asc" ? "ASCENDING" : "DESCENDING",
      }],
    };
    if (opts.q?.trim()) body.query = opts.q.trim();
    const cf: SearchFilter[] = [];
    if (opts.ownerId) cf.push({ propertyName: "hubspot_owner_id", operator: "EQ", value: opts.ownerId });
    if (opts.targetGroup) cf.push({ propertyName: "target_group", operator: "EQ", value: opts.targetGroup });
    if (opts.onboardingStatus) cf.push({ propertyName: "onboarding_status", operator: "EQ", value: opts.onboardingStatus });
    if (opts.currentClient !== undefined) cf.push({ propertyName: "current_client", operator: "EQ", value: opts.currentClient ? "true" : "false" });
    if (opts.icp !== undefined) cf.push({ propertyName: "icp", operator: "EQ", value: opts.icp ? "true" : "false" });
    if (opts.partner !== undefined) cf.push({ propertyName: "is_partner", operator: "EQ", value: opts.partner ? "true" : "false" });
    if (cf.length) body.filterGroups = [{ filters: cf }];
    const res = await search("companies", body);
    return {
      records: await withOwners((res.results ?? []).map(fromHubspotCompany)),
      total: res.total ?? 0,
      after: res.paging?.next?.after,
    };
  },

  async getCompany(id: string): Promise<CompanyRecord | null> {
    try {
      const obj = await hsFetch<HsObj>(
        `/crm/v3/objects/companies/${id}?properties=${(await safeProps("companies", COMPANY_READ_PROPS)).join(",")}`,
        { cacheTtl: READ_TTL },
      );
      return (await withOwners([fromHubspotCompany(obj)]))[0]!;
    } catch (e) {
      if (isNotFound(e)) return null;
      throw e;
    }
  },

  async updateCompany(id: string, patch: CompanyWrite): Promise<CompanyRecord> {
    const props = toHubspotCompanyProps(patch);
    if (Object.keys(props).length > 0) {
      await hsFetch<HsObj>(`/crm/v3/objects/companies/${id}`, { method: "PATCH", body: { properties: props } });
      invalidateCache();
    }
    return (await this.getCompany(id))!;
  },

  async listCompanyContacts(companyId: string, limit = 100): Promise<ContactRecord[]> {
    const assoc = await hsFetch<{ results: { toObjectId: string | number }[] }>(
      `/crm/v4/objects/companies/${companyId}/associations/contacts?limit=${limit}`,
      { cacheTtl: READ_TTL },
    );
    const ids = (assoc.results ?? []).map((r) => String(r.toObjectId));
    if (ids.length === 0) return [];
    const read = await hsFetch<{ results: HsObj[] }>(
      `/crm/v3/objects/contacts/batch/read`,
      { method: "POST", body: { properties: await safeProps("contacts", CONTACT_READ_PROPS), inputs: ids.map((id) => ({ id })) }, cacheTtl: READ_TTL },
    );
    const names = await companyNames([companyId]);
    const company = { id: companyId, name: names.get(companyId) ?? null };
    return withOwners((read.results ?? []).map((o) => fromHubspotContact(o, company)));
  },

  async listDeals(opts: ListDealsOpts): Promise<Page<DealRecord>> {
    const limit = Math.min(opts.limit ?? 100, 200);
    const sortCol = opts.sort?.col ?? "amount";
    const body: SearchBody = {
      properties: [...DEAL_READ_PROPS],
      limit,
      after: opts.after,
      sorts: [{
        propertyName: DEAL_SORT[sortCol] ?? "amount",
        direction: (opts.sort?.dir ?? "desc") === "asc" ? "ASCENDING" : "DESCENDING",
      }],
    };
    if (opts.q?.trim()) body.query = opts.q.trim();
    const dealFilters: SearchFilter[] = [];
    if (opts.stages?.length) dealFilters.push({ propertyName: "dealstage", operator: "IN", values: opts.stages });
    if (opts.ownerId) dealFilters.push({ propertyName: "hubspot_owner_id", operator: "EQ", value: opts.ownerId });
    if (dealFilters.length) body.filterGroups = [{ filters: dealFilters }];
    const [res, labels] = await Promise.all([search("deals", body), dealLabels()]);
    const records = (res.results ?? []).map((d) =>
      fromHubspotDeal(
        d,
        labels.pipelines.get(d.properties.pipeline ?? "") ?? null,
        labels.stages.get(d.properties.dealstage ?? "") ?? null,
      ),
    );
    return { records: await withOwners(records), total: res.total ?? 0, after: res.paging?.next?.after };
  },
};

/** Companies flagged as current clients (HubSpot current_client=true) — the
 *  single source for the Customers list. Paginates up to `max`, name-sorted. */
export async function listCustomerCompanies(max = 500): Promise<CompanyRecord[]> {
  const out: CompanyRecord[] = [];
  let after: string | undefined;
  for (let guard = 0; guard < 10 && out.length < max; guard++) {
    const res = await search("companies", {
      properties: await safeProps("companies", COMPANY_READ_PROPS),
      limit: 100,
      after,
      filterGroups: [{ filters: [{ propertyName: "current_client", operator: "EQ", value: "true" }] }],
      sorts: [{ propertyName: "name", direction: "ASCENDING" }],
    });
    for (const r of res.results ?? []) out.push(fromHubspotCompany(r));
    after = res.paging?.next?.after;
    if (!after) break;
  }
  return withOwners(out);
}

/** Batch-update companies (HubSpot batch API, 100/call). Returns the count
 *  touched. No-op if the patch resolves to no properties. */
export async function bulkUpdateCompanies(ids: string[], patch: CompanyWrite): Promise<number> {
  const props = toHubspotCompanyProps(patch);
  if (!ids.length || Object.keys(props).length === 0) return 0;
  for (let i = 0; i < ids.length; i += 100) {
    await hsFetch(`/crm/v3/objects/companies/batch/update`, {
      method: "POST",
      body: { inputs: ids.slice(i, i + 100).map((id) => ({ id, properties: props })) },
    });
  }
  invalidateCache();
  return ids.length;
}

/** Batch-update contacts (HubSpot batch API, 100/call). Returns the count touched. */
export async function bulkUpdateContacts(ids: string[], patch: ContactWrite): Promise<number> {
  const props = toHubspotContactProps(patch);
  if (!ids.length || Object.keys(props).length === 0) return 0;
  for (let i = 0; i < ids.length; i += 100) {
    await hsFetch(`/crm/v3/objects/contacts/batch/update`, {
      method: "POST",
      body: { inputs: ids.slice(i, i + 100).map((id) => ({ id, properties: props })) },
    });
  }
  invalidateCache();
  return ids.length;
}

/** Set a contact's hs_lead_status directly (e.g. UNQUALIFIED when disqualifying
 *  from the Workflow, BAD_TIMING when snoozing). Best-effort; the caller wraps. */
export async function setContactLeadStatus(contactId: string, status: string): Promise<void> {
  await hsFetch(`/crm/v3/objects/contacts/${contactId}`, {
    method: "PATCH",
    body: { properties: { hs_lead_status: status } },
  });
  invalidateCache();
}

/** Open deals owned by a HubSpot owner (for the weekly deal-nurture run). */
export async function listOwnerOpenDeals(ownerId: string, limit = 50): Promise<DealRecord[]> {
  const labels = await dealLabels();
  const res = await search("deals", {
    properties: [...DEAL_READ_PROPS],
    limit: Math.min(limit, 200),
    filterGroups: [{ filters: [
      { propertyName: "hubspot_owner_id", operator: "EQ", value: ownerId },
      { propertyName: "hs_is_closed", operator: "EQ", value: "false" },
    ] }],
    sorts: [{ propertyName: "amount", direction: "DESCENDING" }],
  });
  return (res.results ?? []).map((d) =>
    fromHubspotDeal(d, labels.pipelines.get(d.properties.pipeline ?? "") ?? null, labels.stages.get(d.properties.dealstage ?? "") ?? null),
  );
}

/** Deals closed-won since `sinceMs` (epoch ms), newest first — for the
 *  onboarding auto-create cron. Filters on hs_is_closed_won + closedate. */
export async function listRecentlyWonDeals(sinceMs: number, limit = 50): Promise<DealRecord[]> {
  const labels = await dealLabels();
  const res = await search("deals", {
    properties: [...DEAL_READ_PROPS],
    limit: Math.min(limit, 100),
    filterGroups: [{ filters: [
      { propertyName: "hs_is_closed_won", operator: "EQ", value: "true" },
      { propertyName: "closedate", operator: "GTE", value: String(Math.floor(sinceMs)) },
    ] }],
    sorts: [{ propertyName: "closedate", direction: "DESCENDING" }],
  });
  return (res.results ?? []).map((d) =>
    fromHubspotDeal(d, labels.pipelines.get(d.properties.pipeline ?? "") ?? null, labels.stages.get(d.properties.dealstage ?? "") ?? null),
  );
}

/** Best-effort: reflect an onboarding case's status onto the deal's
 *  `onboarding_status` property, so it's visible in HubSpot. No-ops (returns
 *  false) unless the property exists AND the token has deals-write scope — run
 *  scripts/onboarding-setup-props.ts and add crm.objects.deals.write to enable. */
export async function syncDealOnboardingStatus(dealId: string, status: string, caseId?: string): Promise<boolean> {
  try {
    const properties: Record<string, string> = { onboarding_status: status };
    if (caseId) properties.onboarding_case_id = caseId;
    await hsFetch(`/crm/v3/objects/deals/${dealId}`, { method: "PATCH", body: { properties } });
    invalidateCache();
    return true;
  } catch {
    return false;
  }
}

// Deal↔contact association-label (role) support (onboarding stakeholders). The
// label TYPES are created once by scripts/onboarding-setup-associations.ts;
// here we resolve a role's label to its typeId and apply it. All best-effort —
// no-ops until the labels exist + the token has crm.associations write scope.
let _roleLabelCache: { at: number; map: Map<string, number> } | null = null;

async function dealContactRoleLabels(): Promise<Map<string, number>> {
  if (_roleLabelCache && Date.now() - _roleLabelCache.at < 300_000) return _roleLabelCache.map;
  const res = await hsFetch<{ results: { category: string; typeId: number; label: string | null }[] }>(
    `/crm/v4/associations/deals/contacts/labels`, { cacheTtl: 300_000 },
  );
  const map = new Map<string, number>();
  for (const r of res.results ?? []) {
    if (r.category === "USER_DEFINED" && r.label) map.set(r.label.toLowerCase(), r.typeId);
  }
  _roleLabelCache = { at: Date.now(), map };
  return map;
}

/** Apply a labeled deal↔contact association for a stakeholder role. Best-effort:
 *  false if the label isn't set up or the write scope is missing. */
export async function associateDealContactRole(dealId: string, contactId: string, roleLabel: string): Promise<boolean> {
  try {
    const typeId = (await dealContactRoleLabels()).get(roleLabel.toLowerCase());
    if (typeId == null) return false;
    await hsFetch(`/crm/v4/objects/deals/${dealId}/associations/contacts/${contactId}`, {
      method: "PUT",
      body: [{ associationCategory: "USER_DEFINED", associationTypeId: typeId }],
    });
    invalidateCache();
    return true;
  } catch {
    return false;
  }
}

/** The contact ids associated with a deal (primary first, best-effort). */
export async function dealContactIds(dealId: string): Promise<string[]> {
  try {
    const res = await hsFetch<{ results: { toObjectId: string | number }[] }>(
      `/crm/v4/objects/deals/${dealId}/associations/contacts?limit=20`, { cacheTtl: READ_TTL },
    );
    return (res.results ?? []).map((r) => String(r.toObjectId));
  } catch {
    return [];
  }
}

/** The primary company associated with a deal (for the onboarding case's
 *  hubspot_company_id). Best-effort: null on any failure. */
export async function dealCompanyId(dealId: string): Promise<string | null> {
  try {
    const res = await hsFetch<{ results: { toObjectId: string | number }[] }>(
      `/crm/v4/objects/deals/${dealId}/associations/companies?limit=1`, { cacheTtl: READ_TTL },
    );
    const first = (res.results ?? [])[0];
    return first ? String(first.toObjectId) : null;
  } catch {
    return null;
  }
}

/** Deals associated with a company (for the company-view "Start onboarding"
 *  picker). Best-effort: [] on any failure. */
export async function companyDeals(companyId: string): Promise<DealRecord[]> {
  try {
    const res = await hsFetch<{ results: { toObjectId: string | number }[] }>(
      `/crm/v4/objects/companies/${companyId}/associations/deals?limit=25`, { cacheTtl: READ_TTL },
    );
    const ids = (res.results ?? []).map((r) => String(r.toObjectId));
    const deals = await Promise.all(ids.map((id) => getDeal(id).catch(() => null)));
    return deals.filter((d): d is DealRecord => d != null);
  } catch {
    return [];
  }
}

/** All company ids associated with a contact (a contact can belong to several).
 *  Best-effort: [] on any failure. */
export async function contactCompanyIdList(contactId: string): Promise<string[]> {
  try {
    const res = await hsFetch<{ results: { toObjectId: string | number }[] }>(
      `/crm/v4/objects/contacts/${contactId}/associations/companies?limit=25`, { cacheTtl: READ_TTL },
    );
    return (res.results ?? []).map((r) => String(r.toObjectId));
  } catch {
    return [];
  }
}

/** Deals associated with a contact (for the contact-view associations panel).
 *  Best-effort: [] on any failure. */
export async function contactDeals(contactId: string): Promise<DealRecord[]> {
  try {
    const res = await hsFetch<{ results: { toObjectId: string | number }[] }>(
      `/crm/v4/objects/contacts/${contactId}/associations/deals?limit=25`, { cacheTtl: READ_TTL },
    );
    const ids = (res.results ?? []).map((r) => String(r.toObjectId));
    const deals = await Promise.all(ids.map((id) => getDeal(id).catch(() => null)));
    return deals.filter((d): d is DealRecord => d != null);
  } catch {
    return [];
  }
}

/** A single deal by id, with pipeline/stage resolved to labels. For the Hot
 *  "work this deal" view. */
export async function getDeal(id: string): Promise<DealRecord | null> {
  try {
    const [obj, labels] = await Promise.all([
      hsFetch<HsObj>(`/crm/v3/objects/deals/${id}?properties=${[...DEAL_READ_PROPS].join(",")}`, { cacheTtl: READ_TTL }),
      dealLabels(),
    ]);
    return (await withOwners([fromHubspotDeal(
      obj,
      labels.pipelines.get(obj.properties.pipeline ?? "") ?? null,
      labels.stages.get(obj.properties.dealstage ?? "") ?? null,
    )]))[0]!;
  } catch (e) {
    if (isNotFound(e)) return null;
    throw e;
  }
}

export interface DealLineItem {
  id: string;
  name: string | null;
  sku: string | null;
  quantity: number | null;
  price: number | null;
  amount: number | null;
  term: string | null;
  properties: Record<string, string | null>;
}

/** HubSpot line items associated with a deal, read-only (for the billing
 *  mirror). Best-effort: [] on any failure (e.g. the token lacks the
 *  e-commerce / line-items read scope). */
export async function getDealLineItems(dealId: string): Promise<DealLineItem[]> {
  try {
    const assoc = await hsFetch<{ results?: { toObjectId?: string | number; id?: string | number }[] }>(
      `/crm/v4/objects/deals/${dealId}/associations/line_items?limit=100`,
    );
    const ids = (assoc.results ?? []).map((r) => String(r.toObjectId ?? r.id ?? "")).filter(Boolean);
    if (!ids.length) return [];
    const props = ["name", "quantity", "price", "amount", "hs_sku", "hs_term_in_months", "recurringbillingfrequency"];
    const batch = await hsFetch<{ results?: HsObj[] }>(`/crm/v3/objects/line_items/batch/read`, {
      method: "POST",
      body: { properties: props, inputs: ids.map((id) => ({ id })) },
    });
    const num = (v: string | undefined) => (v != null && v !== "" ? Number(v) : null);
    return (batch.results ?? []).map((o) => {
      const p = (o.properties ?? {}) as Record<string, string | undefined>;
      return {
        id: String(o.id),
        name: p.name ?? null,
        sku: p.hs_sku ?? null,
        quantity: num(p.quantity),
        price: num(p.price),
        amount: num(p.amount),
        term: p.hs_term_in_months ?? p.recurringbillingfrequency ?? null,
        properties: p as Record<string, string | null>,
      };
    });
  } catch {
    return [];
  }
}

// ── Deal revenue model ──────────────────────────────────────────────────────
// Credit Canary models each deal's revenue as custom HubSpot deal properties.
// Note the quirks preserved from the portal's internal names:
//   - Y1 minimums MRR is `y1_mrr` (not `y1_mrr_minimums`); Y2–Y5 are `_minimums`.
//   - every forecast field is spelled `forescast` (typo in the portal).
//   - the `y{n}_mrr_combined` fields are ANNUAL (labelled "Y{n} ARR (Combined)"),
//     while the minimums/forecast MRR fields are MONTHLY. Combined = minimums +
//     forecast (confirmed), i.e. combined ARR = (min MRR + forecast MRR) × 12.
const DEAL_REVENUE_PROPS = [
  "average_arr_minimums", "average_arr_forecast", "average_arr_combined",
  "carr_minimums", "carr_forecast", "carr_combined",
  "tcv", "recurring_tcv", "oneoff_fees", "weighted_tcv", "y1_revenue",
  "y1_mrr", "y2_mrr_minimums", "y3_mrr_minimums", "y4_mrr_minimums", "y5_mrr_minimums",
  "y1_mrr_forescast", "y2_mrr_forescast", "y3_mrr_forescast", "y4_mrr_forescast", "y5_mrr_forescast",
  "y1_mrr_combined", "y2_mrr_combined", "y3_mrr_combined", "y4_mrr_combined", "y5_mrr_combined",
  "deal_currency_code",
] as const;

export interface DealRevenue {
  currency: string | null;
  avgArr: { minimums: number | null; forecast: number | null; combined: number | null };
  carr: { minimums: number | null; forecast: number | null; combined: number | null };
  tcv: number | null;
  recurringTcv: number | null;
  oneoffFees: number | null;
  weightedTcv: number | null;
  y1Revenue: number | null; // first-year total billing (Y1 combined ARR + one-off)
  mrrMinimums: (number | null)[]; // Y1–Y5, monthly £
  mrrForecast: (number | null)[]; // Y1–Y5, monthly £
  arrCombined: (number | null)[]; // Y1–Y5, annual £ (pre-computed combined)
  hasAny: boolean;
}

/** Read a deal's revenue-model properties (ARR/CARR/TCV + 5-year MRR curves).
 *  Best-effort: `null` if the deal can't be read. `hasAny` is false when none of
 *  the revenue fields are populated, so the caller can skip the dashboard. */
export async function getDealRevenue(dealId: string): Promise<DealRevenue | null> {
  try {
    const props = await safeProps("deals", DEAL_REVENUE_PROPS);
    const obj = await hsFetch<HsObj>(
      `/crm/v3/objects/deals/${dealId}?properties=${props.join(",")}`, { cacheTtl: READ_TTL },
    );
    const p = (obj.properties ?? {}) as Record<string, string | null | undefined>;
    const num = (v: string | null | undefined): number | null =>
      v != null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : null;

    const rev: DealRevenue = {
      currency: (p.deal_currency_code && p.deal_currency_code.trim()) || "GBP",
      avgArr: { minimums: num(p.average_arr_minimums), forecast: num(p.average_arr_forecast), combined: num(p.average_arr_combined) },
      carr: { minimums: num(p.carr_minimums), forecast: num(p.carr_forecast), combined: num(p.carr_combined) },
      tcv: num(p.tcv),
      recurringTcv: num(p.recurring_tcv),
      oneoffFees: num(p.oneoff_fees),
      weightedTcv: num(p.weighted_tcv),
      y1Revenue: num(p.y1_revenue),
      mrrMinimums: [num(p.y1_mrr), num(p.y2_mrr_minimums), num(p.y3_mrr_minimums), num(p.y4_mrr_minimums), num(p.y5_mrr_minimums)],
      mrrForecast: [num(p.y1_mrr_forescast), num(p.y2_mrr_forescast), num(p.y3_mrr_forescast), num(p.y4_mrr_forescast), num(p.y5_mrr_forescast)],
      arrCombined: [num(p.y1_mrr_combined), num(p.y2_mrr_combined), num(p.y3_mrr_combined), num(p.y4_mrr_combined), num(p.y5_mrr_combined)],
      hasAny: false,
    };
    rev.hasAny = [
      rev.avgArr.minimums, rev.avgArr.forecast, rev.avgArr.combined,
      rev.carr.minimums, rev.carr.forecast, rev.carr.combined,
      rev.tcv, rev.recurringTcv, rev.oneoffFees, rev.y1Revenue,
      ...rev.mrrMinimums, ...rev.mrrForecast, ...rev.arrCombined,
      // Non-zero: a deal whose rollup props are all literally "0" has no model
      // (the value lives in line items), so it falls back to revenueFromLineItems.
    ].some((v) => v != null && v !== 0);
    return rev;
  } catch {
    return null;
  }
}

/** Derive a DealRevenue from HubSpot line items, for deals modelled with line
 *  items instead of the manual ARR rollup fields. Convention (confirmed with the
 *  team): a line item named "Year N …" belongs to contract year N, and its
 *  `amount` is the MONTHLY figure (term in months), so that year's ARR =
 *  amount × 12. Recurring items (a term, or "recurring" in the name) roll into
 *  ARR / recurring-TCV; anything else is a one-off fee. Line-item amounts are
 *  contracted/committed, so they populate the Minimums series (= Combined, as
 *  there's no forecast upside). CARR is taken as the Year-1 (entry) committed
 *  run-rate. */
export function revenueFromLineItems(items: DealLineItem[], currency: string | null): DealRevenue {
  const annualByYear = new Map<number, number>(); // contract year → annual £ (ARR)
  let oneoff = 0;
  for (const li of items) {
    const monthly = li.amount ?? (li.price != null && li.quantity != null ? li.price * li.quantity : null);
    if (monthly == null) continue;
    const recurring = li.term != null || /recurring/i.test(li.name ?? "");
    if (recurring) {
      const m = /year\s*(\d+)/i.exec(li.name ?? "");
      const year = m ? Number(m[1]) : 1;
      annualByYear.set(year, (annualByYear.get(year) ?? 0) + monthly * 12);
    } else {
      oneoff += monthly;
    }
  }
  const nYears = annualByYear.size;
  const arrByYear = [1, 2, 3, 4, 5].map((y) => (annualByYear.has(y) ? annualByYear.get(y)! : null));
  const mrrByYear = arrByYear.map((a) => (a == null ? null : a / 12));
  const recurringTcv = [...annualByYear.values()].reduce((s, a) => s + a, 0);
  const tcv = recurringTcv + oneoff;
  const avgArr = nYears ? recurringTcv / nYears : null;
  const y1Arr = annualByYear.get(1) ?? null;
  return {
    currency: currency || "GBP",
    avgArr: { minimums: avgArr, forecast: null, combined: avgArr },
    carr: { minimums: y1Arr, forecast: null, combined: y1Arr },
    tcv,
    recurringTcv,
    oneoffFees: oneoff,
    weightedTcv: null,
    y1Revenue: (y1Arr ?? 0) + oneoff,
    mrrMinimums: mrrByYear,       // committed monthly curve → drives the chart
    mrrForecast: [null, null, null, null, null],
    arrCombined: arrByYear,
    hasAny: recurringTcv > 0 || oneoff > 0,
  };
}

const stripNoteHtml = (s: string): string =>
  s.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

/** Recent notes on a deal (newest first, HTML stripped) — the "latest update"
 *  context for the Hot work-this-deal flow. Best-effort: [] on any failure. */
export async function dealRecentNotes(dealId: string, limit = 5): Promise<{ ts: string | null; body: string }[]> {
  try {
    const assoc = await hsFetch<{ results: { toObjectId: string | number }[] }>(
      `/crm/v4/objects/deals/${dealId}/associations/notes?limit=${Math.min(limit * 2, 50)}`, { cacheTtl: READ_TTL },
    );
    const ids = (assoc.results ?? []).map((r) => String(r.toObjectId));
    if (ids.length === 0) return [];
    const read = await hsFetch<{ results: HsObj[] }>(
      `/crm/v3/objects/notes/batch/read`,
      { method: "POST", body: { properties: ["hs_note_body", "hs_timestamp"], inputs: ids.map((id) => ({ id })) }, cacheTtl: READ_TTL },
    );
    const notes = (read.results ?? [])
      .map((o) => ({
        ts: o.properties.hs_timestamp ? new Date(Number(o.properties.hs_timestamp)).toISOString() : null,
        body: stripNoteHtml(String(o.properties.hs_note_body ?? "")),
      }))
      .filter((n) => n.body);
    notes.sort((a, b) => (b.ts ?? "").localeCompare(a.ts ?? ""));
    return notes.slice(0, limit);
  } catch {
    return [];
  }
}

/** Move a deal to a different stage (writes dealstage). */
export async function setDealStage(dealId: string, stageId: string): Promise<void> {
  await hsFetch(`/crm/v3/objects/deals/${dealId}`, { method: "PATCH", body: { properties: { dealstage: stageId } } });
  invalidateCache();
}

/** Reassign a deal's owner (writes hubspot_owner_id; "" unassigns). */
export async function setDealOwner(dealId: string, ownerId: string | null): Promise<void> {
  await hsFetch(`/crm/v3/objects/deals/${dealId}`, { method: "PATCH", body: { properties: { hubspot_owner_id: ownerId ?? "" } } });
  invalidateCache();
}

/** Write a deal's Amount (whole-currency). Used to keep HubSpot's deal amount in
 *  step with the veepveep-native line items once they drive the revenue model. */
export async function setDealAmount(dealId: string, amount: number | null): Promise<void> {
  await hsFetch(`/crm/v3/objects/deals/${dealId}`, { method: "PATCH", body: { properties: { amount: amount == null ? "" : String(Math.round(amount)) } } });
  invalidateCache();
}

export interface DealActivity { next_meeting_at: string | null; next_meeting_name: string | null; last_contacted: string | null }

// Activity props carried by deals, companies AND contacts — each object's "next
// meeting" + "last contacted" rollup.
const ACTIVITY_PROPS = ["hs_next_meeting_start_time", "hs_next_meeting_name", "notes_last_contacted"] as const;

type AssocBatch = { results?: { from?: { id?: string | number }; to?: { toObjectId?: string | number; id?: string | number }[] }[] };

/** Map a v4 batch-association response to fromId → toIds[]. */
function assocToMap(res: AssocBatch): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const r of res.results ?? []) {
    const from = r.from?.id != null ? String(r.from.id) : null;
    if (!from) continue;
    m.set(from, (r.to ?? []).map((t) => String(t.toObjectId ?? t.id ?? "")).filter(Boolean));
  }
  return m;
}

/** Batch-read a set of objects for the activity props → id → props. Chunks to
 *  HubSpot's 100-per-batch limit. */
async function readActivityProps(objectType: "companies" | "contacts", ids: string[]): Promise<Map<string, Record<string, string | null | undefined>>> {
  const out = new Map<string, Record<string, string | null | undefined>>();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const res = await hsFetch<{ results?: HsObj[] }>(`/crm/v3/objects/${objectType}/batch/read`, {
      method: "POST",
      body: { properties: [...ACTIVITY_PROPS], inputs: chunk.map((id) => ({ id })) },
      cacheTtl: READ_TTL,
    });
    for (const o of res.results ?? []) out.set(String(o.id), o.properties ?? {});
  }
  return out;
}

/** Enrich each deal's "next meeting" and "last contacted" by looking ACROSS the
 *  deal, its company and ALL its associated contacts — not just the deal's own
 *  rollup. Next meeting = the soonest upcoming across them; last contacted = the
 *  most recent across them. Best-effort: returns each deal's own values on any
 *  failure, so the board never breaks. One batch call per association + per
 *  object type (≤100 deals/page). */
export async function enrichDealActivity(
  deals: { id: string; next_meeting_at?: string | null; next_meeting_name?: string | null; last_contacted?: string | null }[],
): Promise<Map<string, DealActivity>> {
  const out = new Map<string, DealActivity>();
  for (const d of deals) out.set(d.id, { next_meeting_at: d.next_meeting_at ?? null, next_meeting_name: d.next_meeting_name ?? null, last_contacted: d.last_contacted ?? null });
  if (!deals.length) return out;
  try {
    const inputs = deals.map((d) => ({ id: d.id }));
    const [coAssoc, ctAssoc] = await Promise.all([
      hsFetch<AssocBatch>(`/crm/v4/associations/deals/companies/batch/read`, { method: "POST", body: { inputs }, cacheTtl: READ_TTL }),
      hsFetch<AssocBatch>(`/crm/v4/associations/deals/contacts/batch/read`, { method: "POST", body: { inputs }, cacheTtl: READ_TTL }),
    ]);
    const coByDeal = assocToMap(coAssoc);
    const ctByDeal = assocToMap(ctAssoc);
    const companyIds = [...new Set([...coByDeal.values()].flat())];
    const contactIds = [...new Set([...ctByDeal.values()].flat())];
    const [coProps, ctProps] = await Promise.all([
      companyIds.length ? readActivityProps("companies", companyIds) : Promise.resolve(new Map()),
      contactIds.length ? readActivityProps("contacts", contactIds) : Promise.resolve(new Map()),
    ]);

    for (const d of deals) {
      const own = out.get(d.id)!;
      const meetings: { at: string; name: string | null }[] = [];
      let lastContacted = own.last_contacted;
      if (own.next_meeting_at) meetings.push({ at: own.next_meeting_at, name: own.next_meeting_name });
      const related: Record<string, string | null | undefined>[] = [
        ...(coByDeal.get(d.id) ?? []).map((id) => coProps.get(id)).filter(Boolean) as Record<string, string | null | undefined>[],
        ...(ctByDeal.get(d.id) ?? []).map((id) => ctProps.get(id)).filter(Boolean) as Record<string, string | null | undefined>[],
      ];
      for (const p of related) {
        const nm = p.hs_next_meeting_start_time;
        if (nm) meetings.push({ at: nm, name: p.hs_next_meeting_name ?? null });
        const lc = p.notes_last_contacted;
        if (lc && (!lastContacted || lc > lastContacted)) lastContacted = lc;
      }
      // Soonest upcoming meeting across all the related records.
      meetings.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
      const next = meetings[0] ?? null;
      out.set(d.id, { next_meeting_at: next?.at ?? null, next_meeting_name: next?.name ?? null, last_contacted: lastContacted });
    }
  } catch {
    /* best-effort — keep the deals' own values */
  }
  return out;
}

export interface DealMeeting { id: string; title: string | null; start: string | null; outcome: string | null }

/** Meeting engagements on a deal (newest first). Best-effort: [] on any failure
 *  (e.g. the token lacks the meetings scope). HubSpot-sourced, so it works for a
 *  HubSpot deal id even though the local meetings table is Supabase-keyed. */
export async function dealMeetings(dealId: string, limit = 10): Promise<DealMeeting[]> {
  try {
    const assoc = await hsFetch<{ results: { toObjectId: string | number }[] }>(
      `/crm/v4/objects/deals/${dealId}/associations/meetings?limit=${Math.min(limit * 2, 50)}`, { cacheTtl: READ_TTL },
    );
    const ids = (assoc.results ?? []).map((r) => String(r.toObjectId));
    if (ids.length === 0) return [];
    const read = await hsFetch<{ results: HsObj[] }>(
      `/crm/v3/objects/meetings/batch/read`,
      { method: "POST", body: { properties: ["hs_meeting_title", "hs_meeting_start_time", "hs_meeting_outcome", "hs_timestamp"], inputs: ids.map((id) => ({ id })) }, cacheTtl: READ_TTL },
    );
    const nz = (v: string | null | undefined) => { const t = (v ?? "").trim(); return t === "" ? null : t; };
    const meetings = (read.results ?? []).map((o) => {
      const p = o.properties;
      const start = p.hs_meeting_start_time ?? p.hs_timestamp ?? null;
      return {
        id: String(o.id),
        title: nz(p.hs_meeting_title),
        start: start ? (/^\d+$/.test(String(start)) ? new Date(Number(start)).toISOString() : String(start)) : null,
        outcome: nz(p.hs_meeting_outcome),
      };
    });
    meetings.sort((a, b) => (b.start ?? "").localeCompare(a.start ?? ""));
    return meetings.slice(0, limit);
  } catch {
    return [];
  }
}

const DEAL_SORT: Record<string, string> = {
  name: "dealname", amount: "amount", close_date: "closedate",
  created_at: "createdate", last_contacted: "notes_last_contacted",
};

export interface DealPipeline { id: string; label: string; stages: { id: string; label: string; isClosed: boolean }[] }

/** Deal pipelines + stages (cached 5m — pipelines rarely change). Used for the
 *  stage filter UI, the deals board, and id→label resolution. Stages carry
 *  isClosed (from HubSpot stage metadata) so the board can show open stages. */
export async function dealPipelines(): Promise<DealPipeline[]> {
  const res = await hsFetch<{ results: { id: string; label: string; stages?: { id: string; label: string; metadata?: { isClosed?: string | boolean } }[] }[] }>(`/crm/v3/pipelines/deals`, { cacheTtl: 300_000 });
  return (res.results ?? []).map((p) => ({
    id: p.id,
    label: p.label,
    stages: (p.stages ?? []).map((s) => ({ id: s.id, label: s.label, isClosed: s.metadata?.isClosed === true || s.metadata?.isClosed === "true" })),
  }));
}

async function dealLabels(): Promise<{ pipelines: Map<string, string>; stages: Map<string, string> }> {
  const pipes = await dealPipelines();
  const pipelines = new Map<string, string>();
  const stages = new Map<string, string>();
  for (const p of pipes) {
    pipelines.set(p.id, p.label);
    for (const s of p.stages ?? []) stages.set(s.id, s.label);
  }
  return { pipelines, stages };
}

// ── capture helpers (used by the lead-capture pipeline) ─────────────────

/** Exact-match a contact by email (the natural key for lead dedupe). */
export async function findContactByEmail(email: string): Promise<ContactRecord | null> {
  const res = await search("contacts", {
    properties: await safeProps("contacts", CONTACT_READ_PROPS),
    limit: 1,
    filterGroups: [{ filters: [{ propertyName: "email", operator: "EQ", value: email.trim().toLowerCase() }] }],
  });
  const first = res.results?.[0];
  if (!first) return null;
  const [withCompany] = await attachCompanies([first]);
  return withCompany ?? null;
}

/** Exact-match a company by name (HubSpot string EQ is case-insensitive). */
export async function findCompanyByName(name: string): Promise<CompanyRecord | null> {
  const res = await search("companies", {
    properties: await safeProps("companies", COMPANY_READ_PROPS),
    limit: 1,
    filterGroups: [{ filters: [{ propertyName: "name", operator: "EQ", value: name.trim() }] }],
  });
  const first = res.results?.[0];
  return first ? fromHubspotCompany(first) : null;
}

export async function createCompany(input: { name: string; domain?: string | null; owner_id?: string | null }): Promise<CompanyRecord> {
  const properties: Record<string, string> = { name: input.name };
  if (input.domain) properties.domain = input.domain;
  if (input.owner_id) properties.hubspot_owner_id = input.owner_id;
  const created = await hsFetch<HsObj>(`/crm/v3/objects/companies`, { method: "POST", body: { properties } });
  invalidateCache();
  return fromHubspotCompany(created);
}

/** Log a Note engagement on a contact (the lead timeline entry). Best-effort:
 *  needs crm.objects.notes write scope — returns false (doesn't throw) if not
 *  granted, so lead capture still succeeds without the timeline note. */
// HubSpot-defined association type ids, engagement → contact.
const ASSOC = { note: 202, email: 198, task: 204 } as const;
const toContact = (contactId: string, typeId: number) => [
  { to: { id: contactId }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: typeId }] },
];

export async function addContactNote(contactId: string, body: string): Promise<boolean> {
  try {
    await hsFetch<HsObj>(`/crm/v3/objects/notes`, {
      method: "POST",
      body: { properties: { hs_timestamp: String(Date.now()), hs_note_body: body }, associations: toContact(contactId, ASSOC.note) },
    });
    invalidateCache();
    return true;
  } catch {
    return false;
  }
}

/** Log an outbound email as a HubSpot Email activity on the contact (so sends
 *  made via Postmark show on the HubSpot timeline and feed "last contacted").
 *  Best-effort — returns false (doesn't throw) on failure. */
export async function logEmailActivity(contactId: string, email: { subject: string; text: string }): Promise<boolean> {
  try {
    await hsFetch<HsObj>(`/crm/v3/objects/emails`, {
      method: "POST",
      body: {
        properties: {
          hs_timestamp: String(Date.now()),
          hs_email_direction: "EMAIL",
          hs_email_status: "SENT",
          hs_email_subject: email.subject,
          hs_email_text: email.text,
        },
        associations: toContact(contactId, ASSOC.email),
      },
    });
    invalidateCache();
    return true;
  } catch {
    return false;
  }
}

export interface HsList { id: string; name: string; size: number | null }

/** Contact Lists/Segments defined in HubSpot (for the target-list picker). */
export async function listContactLists(limit = 150): Promise<HsList[]> {
  try {
    const res = await hsFetch<{ lists?: { listId: string; name: string; objectTypeId?: string; additionalProperties?: Record<string, string> }[] }>(
      `/crm/v3/lists/search`,
      { method: "POST", body: { count: limit, query: "", offset: 0, additionalProperties: ["hs_list_size"] }, cacheTtl: 60_000 },
    );
    return (res.lists ?? [])
      .filter((l) => !l.objectTypeId || l.objectTypeId === "0-1") // contact lists only
      .map((l) => ({ id: l.listId, name: l.name, size: Number(l.additionalProperties?.hs_list_size ?? "") || null }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

/** Contact ids that are members of a HubSpot list. */
export async function listMembershipIds(listId: string, cap = 3000): Promise<string[]> {
  const out: string[] = [];
  let after: string | undefined;
  while (out.length < cap) {
    const res = await hsFetch<{ results?: { recordId: string }[]; paging?: { next?: { after?: string } } }>(
      `/crm/v3/lists/${listId}/memberships?limit=250${after ? `&after=${after}` : ""}`,
      { cacheTtl: 30_000 },
    );
    for (const r of res.results ?? []) out.push(String(r.recordId));
    after = res.paging?.next?.after;
    if (!after) break;
  }
  return out.slice(0, cap);
}

/** Resolve a HubSpot owner id from an email (for mapping a rep to their owner). */
export async function findOwnerIdByEmail(email: string): Promise<string | null> {
  try {
    const res = await hsFetch<{ results: { id: string }[] }>(`/crm/v3/owners?email=${encodeURIComponent(email)}&limit=1`, { cacheTtl: 300_000 });
    return res.results?.[0]?.id ?? null;
  } catch {
    return null;
  }
}

/** Create a follow-up Task on a contact (e.g. when they engage). Best-effort. */
export async function createContactTask(
  contactId: string,
  task: { subject: string; body?: string; ownerId?: string | null; priority?: "LOW" | "MEDIUM" | "HIGH" },
): Promise<boolean> {
  try {
    await hsFetch<HsObj>(`/crm/v3/objects/tasks`, {
      method: "POST",
      body: {
        properties: {
          hs_task_subject: task.subject,
          hs_task_body: task.body ?? "",
          hs_timestamp: String(Date.now()),
          hs_task_status: "NOT_STARTED",
          hs_task_priority: task.priority ?? "HIGH",
          hs_task_type: "TODO",
          ...(task.ownerId ? { hubspot_owner_id: task.ownerId } : {}),
        },
        associations: toContact(contactId, ASSOC.task),
      },
    });
    invalidateCache();
    return true;
  } catch {
    return false;
  }
}

/** Set the (default) contact→company association. Additive — doesn't clear an
 *  existing different company. v4 "default" endpoint needs no typeId. */
async function setContactCompany(contactId: string, companyId: string): Promise<void> {
  await hsFetch(`/crm/v4/objects/contacts/${contactId}/associations/default/companies/${companyId}`, { method: "PUT" });
}

/** Associate a contact to a deal (default association). Best-effort: throws are
 *  swallowed by callers. Used when adding a brand-new onboarding stakeholder. */
export async function associateDealContact(dealId: string, contactId: string): Promise<void> {
  await hsFetch(`/crm/v4/objects/deals/${dealId}/associations/default/contacts/${contactId}`, { method: "PUT" });
  invalidateCache();
}

function isNotFound(e: unknown): boolean {
  return typeof e === "object" && e !== null && "status" in e && (e as { status: number }).status === 404;
}

export { recordUrl };
