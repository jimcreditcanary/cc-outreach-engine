// Shared onboarding-case UI, extracted so it renders both at /onboarding/[id]
// (standalone, for back-compat/deep links) AND inside the Onboarding tab on
// /companies/[id] (the primary home — feedback items 2-4). All intra-onboarding
// links go through a `nav` object so the same components build the right hrefs
// in either place. Sub-routes (/enrichment, /doc/[id]) stay standalone and are
// linked as-is. Server actions still redirect to /onboarding/[id]* which now
// redirects on to the company tab.

import type { ReactNode } from "react";
import Link from "next/link";
import { serviceClient } from "@/lib/db/client";
import { hubspotEnabled } from "@/lib/hubspot/client";
import { getDeal, hubspotRepo } from "@/lib/hubspot/repo";
import { getCompaniesHouse, chDocumentUrl, type ChCompanySearchResult } from "@/lib/integrations/companiesHouse";
import { fmtDate, fmtDateTime, fmtMonthYear, durationSince } from "@/lib/format/datetime";
import { PendingButton } from "@/components/PendingButton";
import { ConfirmSubmit } from "@/components/ConfirmSubmit";
import type { ContactRecord } from "@/lib/crm/types";
import {
  getCase, listStakeholders, listCaseEvents, stepStatus, firstIncompleteStep, readyToComplete,
  WIZARD_STEPS, ONBOARDING_ROLES, type WizardStepId, type OnboardingCase, type Stakeholder,
} from "@/lib/onboarding/cases";
import {
  PRODUCT_GROUPS, PRODUCT_GROUP_KEYS, lockedSelections,
  isLightTouch, requiresFullKyc, requiresTuSection, requiresPayments,
  requiresDirectDebit, requiresFcaFrn, documentsFor, type OnboardingDocKind,
} from "@/lib/onboarding/productGroups";
import {
  saveCompanyAction, saveProductsAction, addStakeholderAction, removeStakeholderAction,
  completeInternalAction, cancelCaseAction, addContactToCompanyAction, pullOfficersUbosAction,
  assessPrivacyPolicyAction, extractUploadAction, runUboChecksAction, requestUboDocsAction,
  generateDocsAction, approveCaseAction, fileToDriveAction,
  createShareAction, revokeShareAction, setUboValidationAction,
} from "../actions";
import { merchantFormUrl, loadMerchantForm } from "@/lib/onboarding/merchantForm";
import { loadGeneratedDocs, type GeneratedDoc } from "@/lib/onboarding/docgen";
import { loadEnrichment, distinctIndividualUbos } from "@/lib/onboarding/enrich";
import { loadPrivacyAssessment } from "@/lib/onboarding/privacyAssessment";
import { loadUploads, loadUboKycImages, UBO_ID_KIND, UBO_PROOF_KIND } from "@/lib/onboarding/uploads";
import { loadUboChecks } from "@/lib/onboarding/uboChecks";
import { loadUboDocRequests, loadUboDocs, uboUploadUrl } from "@/lib/onboarding/uboDocs";
import { getAnswers } from "@/lib/onboarding/formAnswers";
import { ownershipView, paymentQA, ddQA, infosecQA, policyQA, otherQA, companyTypeLabel, type QA } from "@/lib/onboarding/reviewModel";
import { loadShares, shareUrl, type ShareRow } from "@/lib/onboarding/shares";
import { loadAccounts } from "@/lib/onboarding/accounts";
import { listOperators } from "@/lib/auth/owner";
import { PrintButton } from "./PrintButton";
import { caseDriveFolderUrl } from "@/lib/onboarding/driveFiling";
import { parsePersonName, nameMatchKey } from "@/lib/onboarding/personName";
import { getCrm } from "@/lib/crm";
import { AssignRoleForm } from "./AssignRoleForm";
import { CopyButton } from "@/components/CopyButton";

const field = "w-full rounded border border-neutral-300 px-2 py-1.5 text-sm";

// Link builder so the same components work standalone and inside the company tab.
export interface OnbNav {
  caseHref: string;                      // the case "home"
  stepHref: (step: string) => string;    // a wizard step
  reviewHref: string;                    // the review/approve view
  enrichHref: string;                    // Companies House enrichment (standalone sub-route)
  docHref: (docId: string) => string;    // document download (standalone sub-route)
  searchHidden: { name: string; value: string }[]; // hidden fields for the GET company-search form
}

/** Nav for the standalone /onboarding/[id] route. */
export function standaloneNav(caseId: string): OnbNav {
  const base = `/onboarding/${caseId}`;
  return {
    caseHref: base,
    stepHref: (s) => `${base}?step=${s}`,
    reviewHref: `${base}/review`,
    enrichHref: `${base}/enrichment`,
    docHref: (d) => `${base}/doc/${d}`,
    searchHidden: [{ name: "step", value: "company" }],
  };
}

/** Nav for the Onboarding tab on /companies/[id]. */
export function companyTabNav(companyId: string, caseId: string): OnbNav {
  const base = `/companies/${companyId}?tab=onboarding`;
  return {
    caseHref: base,
    stepHref: (s) => `${base}&step=${s}`,
    reviewHref: `${base}&ob=review`,
    enrichHref: `/onboarding/${caseId}/enrichment`,
    docHref: (d) => `/onboarding/${caseId}/doc/${d}`,
    searchHidden: [{ name: "tab", value: "onboarding" }, { name: "step", value: "company" }],
  };
}

const DOC_LABELS: Record<OnboardingDocKind, string> = {
  tu_credit_eua: "TU Credit EUA",
  tu_monevo_eua: "TU Monevo EUA",
  tu_due_diligence_xlsx: "TU Due Diligence (xlsx)",
  merchant_onboarding_form: "Merchant Onboarding Form",
  dd_questionnaire: "DD Questionnaire",
};

const EVENT_LABELS: Record<string, string> = {
  case_created: "Case created", company_confirmed: "Company confirmed", products_set: "Products selected",
  stakeholder_added: "Stakeholder added", stakeholder_removed: "Stakeholder removed", contact_created: "Contact created",
  ch_enriched: "Companies House enrichment", accounts_parsed: "Accounts parsed", internal_complete: "Internal onboarding completed",
  customer_link_ready: "Customer link created", api_sandbox_requested: "API sandbox requested", merchant_submitted: "Customer submitted form",
  privacy_assessed: "Privacy policy assessed", docs_generated: "Documents generated", drive_filed: "Filed to Google Drive",
  ubo_checks_run: "UBO checks run", approved: "Approved & onboarded", cancelled: "Cancelled",
  share_created: "Share link created", share_revoked: "Share link revoked",
  share_link_requested: "Share link requested", share_viewed: "Shared view opened",
  ubo_docs_validated: "UBO documents validated", ubo_docs_unvalidated: "UBO validation cleared",
};
const humanEvent = (e: string): string => EVENT_LABELS[e] ?? e.replace(/_/g, " ");

export function StatusBadge({ status }: { status: string }) {
  const cls = status === "onboarded" ? "bg-emerald-100 text-emerald-800"
    : status === "cancelled" ? "bg-neutral-200 text-neutral-600"
    : status === "started" ? "bg-amber-100 text-amber-800"
    : "bg-blue-100 text-blue-800";
  return <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${cls}`}>{status.replace(/_/g, " ")}</span>;
}

// ─── Wizard panel ────────────────────────────────────────────────────────────

export async function OnboardingCasePanel({ caseId, nav, step: stepParam, q, companyName }: {
  caseId: string; nav: OnbNav; step?: string; q?: string; companyName?: string;
}) {
  const db = serviceClient();
  const c = await getCase(db, caseId);
  if (!c) return <p className="text-sm text-neutral-500">Onboarding case not found.</p>;

  const stakeholders = await listStakeholders(db, caseId);
  const deal = c.hubspot_deal_id ? await getDeal(c.hubspot_deal_id) : null;
  const docs = await loadGeneratedDocs(db, caseId).catch(() => []);
  const done = stepStatus(c, stakeholders.length);

  const validStep = (s: string | undefined): s is WizardStepId => !!s && WIZARD_STEPS.some((w) => w.id === s);
  const step: WizardStepId = validStep(stepParam) ? stepParam : firstIncompleteStep(c, stakeholders.length);
  const locked = c.status !== "started" && c.status !== "internal_complete";

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-baseline gap-x-2">
        <h2 className="text-lg font-semibold text-neutral-800">{deal?.name || "Onboarding case"}</h2>
        <StatusBadge status={c.status} />
        {deal?.url && <a href={deal.url} target="_blank" rel="noopener noreferrer" className="text-xs text-blue-700 hover:underline">deal in HubSpot ↗</a>}
        <span className="text-sm text-neutral-500">
          {c.company_number ? `· Company ${c.company_number}` : "· No company confirmed yet"}
          {" · "}{c.product_groups.length} product group{c.product_groups.length === 1 ? "" : "s"}
          {" · "}{stakeholders.length} stakeholder{stakeholders.length === 1 ? "" : "s"}
        </span>
      </div>

      {/* Step indicator */}
      <nav className="mb-6 flex flex-wrap gap-1">
        {WIZARD_STEPS.map((w) => {
          const active = w.id === step;
          const complete = done[w.id];
          return (
            <Link
              key={w.id}
              href={nav.stepHref(w.id)}
              className={`flex items-center gap-1.5 rounded px-3 py-1.5 text-sm font-medium ${
                active ? "bg-amber-600 text-white"
                : complete ? "bg-emerald-50 text-emerald-800 hover:bg-emerald-100"
                : "bg-neutral-100 text-neutral-600 hover:bg-neutral-200"
              }`}
            >
              <span className={`flex h-5 w-5 items-center justify-center rounded-full text-xs ${active ? "bg-white/25" : complete ? "bg-emerald-200 text-emerald-900" : "bg-neutral-300 text-neutral-700"}`}>
                {complete ? "✓" : w.n}
              </span>
              {w.label}
            </Link>
          );
        })}
      </nav>

      {step === "company" && <CompanyStep c={c} deal={deal} q={q} nav={nav} companyName={companyName} />}
      {step === "products" && <ProductsStep c={c} />}
      {step === "stakeholders" && <StakeholdersStep c={c} stakeholders={stakeholders} nav={nav} />}
      {step === "finish" && <FinishStep c={c} stakeholders={stakeholders} locked={locked} generatedDocs={docs} nav={nav} />}
    </div>
  );
}

// ─── Step 1: Company ─────────────────────────────────────────────────────────

async function CompanyStep({ c, deal, q, nav, companyName }: { c: OnboardingCase; deal: { name: string | null } | null; q?: string; nav: OnbNav; companyName?: string }) {
  const query = (q ?? "").trim();
  let results: ChCompanySearchResult[] = [];
  let searchError: string | null = null;
  if (query) {
    try { results = await getCompaniesHouse().searchCompanies(query, 10); }
    catch (e) { searchError = e instanceof Error ? e.message : "search failed"; }
  }

  return (
    <section className="max-w-2xl">
      <h2 className="mb-1 font-semibold">Confirm the company</h2>
      <p className="mb-3 text-sm text-neutral-500">Search Companies House and pick the legal entity behind this deal. Deep enrichment (officers, PSCs, accounts) comes in the next phase.</p>

      {c.company_number && (
        <div className="mb-4 flex flex-wrap items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50/50 p-3 text-sm">
          <span className="text-emerald-800">✓ Confirmed: company number <strong>{c.company_number}</strong></span>
          <Link href={nav.enrichHref} className="ml-auto text-blue-700 hover:underline">Companies House enrichment →</Link>
          <Link href={nav.stepHref("products")} className="text-blue-700 hover:underline">Next: products →</Link>
        </div>
      )}

      <form method="get" className="mb-4 flex gap-2">
        {nav.searchHidden.map((h) => <input key={h.name} type="hidden" name={h.name} value={h.value} />)}
        <input name="q" defaultValue={query || companyName || deal?.name || ""} placeholder="Company name or number…" className={field} />
        <button className="rounded bg-neutral-800 px-3 py-1.5 text-sm font-medium text-white hover:bg-neutral-700">Search</button>
      </form>

      {searchError && (
        <p className="mb-2 rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          Companies House search failed: {searchError}. Try again, or check the API key is set.
        </p>
      )}
      {query && !searchError && results.length === 0 && <p className="text-sm text-neutral-400">No matches for “{query}”.</p>}
      <ul className="space-y-2">
        {results.map((r) => (
          <li key={r.company_number} className="flex flex-wrap items-center gap-2 rounded-lg border border-neutral-200 bg-white p-3 text-sm">
            <div className="min-w-0 flex-1">
              <div className="font-medium text-neutral-800">{r.title}</div>
              <div className="text-xs text-neutral-500">
                {r.company_number}{r.company_status ? ` · ${r.company_status}` : ""}{r.address_snippet ? ` · ${r.address_snippet}` : ""}
              </div>
            </div>
            <form action={saveCompanyAction}>
              <input type="hidden" name="case_id" value={c.id} />
              <input type="hidden" name="company_number" value={r.company_number} />
              <PendingButton
                className={`rounded px-3 py-1.5 text-xs font-medium ${c.company_number === r.company_number ? "border border-emerald-300 text-emerald-700" : "bg-emerald-600 text-white hover:bg-emerald-700"}`}
                pendingLabel="Saving…"
              >
                {c.company_number === r.company_number ? "Selected" : "Use this company"}
              </PendingButton>
            </form>
          </li>
        ))}
      </ul>
    </section>
  );
}

// ─── Step 2: Products ──────────────────────────────────────────────────────────

function ProductsStep({ c }: { c: OnboardingCase }) {
  const selected = new Set(c.product_groups);
  const locked = lockedSelections(c.product_groups);
  return (
    <section className="max-w-2xl">
      <h2 className="mb-1 font-semibold">Product groups</h2>
      <p className="mb-3 text-sm text-neutral-500">
        What are they being onboarded for? Selecting <strong>Settlement Accounts</strong> includes Faster Payments. Any “full” product triggers the full KYC path; Open Banking and Confirmation of Payee alone take the light-touch path (basic Companies House check only).
      </p>
      <form action={saveProductsAction} className="space-y-2">
        <input type="hidden" name="case_id" value={c.id} />
        {PRODUCT_GROUP_KEYS.map((k) => {
          const g = PRODUCT_GROUPS[k];
          const isLocked = locked.has(k);
          const checked = selected.has(k) || isLocked;
          return (
            <label key={k} className="flex items-center gap-3 rounded-lg border border-neutral-200 bg-white p-2.5 text-sm">
              <input type="checkbox" name="groups" value={k} defaultChecked={checked} className="h-4 w-4" />
              <span className="font-medium text-neutral-800">{g.label}</span>
              <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium uppercase ${g.weight === "full" ? "bg-blue-100 text-blue-700" : "bg-neutral-100 text-neutral-500"}`}>{g.weight}</span>
              {g.autoSelects?.length ? <span className="text-xs text-neutral-400">includes {g.autoSelects.map((a) => PRODUCT_GROUPS[a].label).join(", ")}</span> : null}
              {isLocked && <span className="ml-auto text-xs text-neutral-400">auto-included</span>}
            </label>
          );
        })}
        <div className="pt-2">
          <PendingButton className="rounded bg-amber-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-amber-700" pendingLabel="Saving…">
            Save &amp; continue →
          </PendingButton>
        </div>
      </form>
    </section>
  );
}

// ─── Step 3: Stakeholders ────────────────────────────────────────────────────

async function StakeholdersStep({ c, stakeholders, nav }: { c: OnboardingCase; stakeholders: Stakeholder[]; nav: OnbNav }) {
  const companyId = c.hubspot_company_id;
  const [companyContacts, enrichment] = await Promise.all([
    companyId && hubspotEnabled() ? getCrm().listCompanyContacts(companyId, 100).catch(() => [] as ContactRecord[]) : Promise.resolve([] as ContactRecord[]),
    loadEnrichment(serviceClient(), c.id).catch(() => ({ snapshot: null, officers: [], ubos: [] })),
  ]);
  const byId = new Map<string, ContactRecord>(companyContacts.map((ct) => [ct.id, ct]));
  const missing = [...new Set(stakeholders.map((s) => s.hubspot_contact_id))].filter((cid) => !byId.has(cid));
  if (missing.length) {
    const extra = await Promise.all(missing.map((cid) => hubspotRepo.getContact(cid).catch(() => null)));
    for (const ct of extra) if (ct) byId.set(ct.id, ct);
  }
  const contactByName = new Map<string, ContactRecord>();
  for (const ct of companyContacts) {
    const pn = ct.first_name || ct.last_name ? { first: ct.first_name ?? "", last: ct.last_name ?? "" } : parsePersonName(ct.full_name);
    contactByName.set(nameMatchKey(pn.first, pn.last), ct);
  }
  const matchFor = (raw: string | null) => {
    const pn = parsePersonName(raw);
    return contactByName.get(nameMatchKey(pn.first, pn.last)) ?? null;
  };
  const roleLabel = (r: string) => ONBOARDING_ROLES.find((x) => x.key === r)?.label ?? r;

  const directors = enrichment.officers.filter((o) => /director/i.test(o.officer_role ?? "") && !o.resigned_on);
  const ubos = distinctIndividualUbos(enrichment.ubos);
  const enriched = !!enrichment.snapshot || enrichment.officers.length > 0 || enrichment.ubos.length > 0;

  const byContact = new Map<string, { contact: ContactRecord | undefined; roles: Stakeholder[] }>();
  for (const s of stakeholders) {
    const g = byContact.get(s.hubspot_contact_id) ?? { contact: byId.get(s.hubspot_contact_id), roles: [] };
    g.roles.push(s);
    byContact.set(s.hubspot_contact_id, g);
  }

  return (
    <section className="max-w-2xl space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">Stakeholders &amp; roles</h2>
        <Link href={nav.stepHref("finish")} className="rounded bg-amber-700 px-4 py-2 text-sm font-semibold text-white hover:bg-amber-800">Next →</Link>
      </div>
      <p className="text-sm text-neutral-500">Confirm the people behind this company: directors and beneficial owners from Companies House, then tag each contact with their role(s).</p>

      <section className="rounded-lg border border-neutral-200 bg-white p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-neutral-800">Directors &amp; UBOs <span className="font-normal text-neutral-400">(Companies House)</span></h3>
          <form action={pullOfficersUbosAction}>
            <input type="hidden" name="case_id" value={c.id} />
            <PendingButton className="rounded border border-neutral-300 px-2 py-1 text-xs font-medium text-neutral-700 hover:bg-neutral-100" pendingLabel="Pulling…">
              {enriched ? "↻ Refresh from Companies House" : "Pull from Companies House"}
            </PendingButton>
          </form>
        </div>
        {!enriched ? (
          <p className="text-sm text-neutral-500">Pull active directors and beneficial owners (PSCs, with corporate ownership chains resolved) from Companies House, then match them to contacts or add the missing ones.</p>
        ) : (
          <div className="space-y-4">
            <div>
              <p className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-neutral-500">Active directors ({directors.length})</p>
              {directors.length === 0 ? <p className="text-xs text-neutral-400">No active directors found.</p> : (
                <ul className="space-y-1.5">
                  {directors.map((o) => <PersonRow key={o.id} caseId={c.id} rawName={o.name} subtitle={o.occupation} match={matchFor(o.name)} jobTitle={o.occupation || "Director"} />)}
                </ul>
              )}
            </div>
            <div>
              <p className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-neutral-500">Beneficial owners / PSCs ({ubos.length})</p>
              {ubos.length === 0 ? <p className="text-xs text-neutral-400">No individual beneficial owners found.</p> : (
                <ul className="space-y-1.5">
                  {ubos.map((u) => {
                    const sub = [(u.natures_of_control ?? []).join(", "), u.depth > 0 && u.via_company_number ? `via ${u.via_company_number}` : ""].filter(Boolean).join(" · ");
                    return <PersonRow key={u.id} caseId={c.id} rawName={u.name} subtitle={sub} match={matchFor(u.name)} jobTitle="Beneficial owner" />;
                  })}
                </ul>
              )}
            </div>
          </div>
        )}
      </section>

      <div>
        <p className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-neutral-500">Assigned roles</p>
        {stakeholders.length === 0 ? (
          <p className="text-sm text-neutral-400">No roles assigned yet.</p>
        ) : (
          <ul className="space-y-2">
            {[...byContact.values()].map((g) => {
              const key = g.roles[0]!.hubspot_contact_id;
              return (
                <li key={key} className="flex flex-wrap items-center gap-2 rounded-lg border border-neutral-200 bg-white p-2.5 text-sm">
                  <span className="font-medium text-neutral-800">{g.contact?.full_name || key}</span>
                  {g.contact?.job_title && <span className="text-xs text-neutral-400">{g.contact.job_title}</span>}
                  <span className="ml-auto flex flex-wrap gap-1">
                    {g.roles.map((s) => (
                      <form key={s.id} action={removeStakeholderAction} className="inline">
                        <input type="hidden" name="case_id" value={c.id} />
                        <input type="hidden" name="stakeholder_id" value={s.id} />
                        <button type="submit" className="rounded bg-amber-100 px-1.5 py-0.5 text-xs font-medium text-amber-800 hover:bg-amber-200" title="Remove this role">{roleLabel(s.role)} ✕</button>
                      </form>
                    ))}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {companyContacts.length === 0 ? (
        <p className="rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
          No contacts on this company in HubSpot yet — add one below (or in HubSpot), then assign roles.
        </p>
      ) : (
        <AssignRoleForm
          caseId={c.id}
          contacts={companyContacts.filter((ct) => !byContact.has(ct.id)).map((ct) => ({ id: ct.id, name: ct.full_name || ct.id, title: ct.job_title ?? undefined }))}
          roles={ONBOARDING_ROLES.map((r) => ({ key: r.key, label: r.label }))}
          action={addStakeholderAction}
        />
      )}

      <div>
        <p className="mb-1 text-xs font-medium uppercase tracking-wide text-neutral-500">New contact</p>
        <form action={addContactToCompanyAction} className="flex flex-wrap items-end gap-2 rounded-lg border border-dashed border-neutral-300 bg-white p-3">
          <input type="hidden" name="case_id" value={c.id} />
          <div><label className="mb-1 block text-[10px] uppercase tracking-wide text-neutral-400">First name</label><input name="first_name" className={field} placeholder="Jane" /></div>
          <div><label className="mb-1 block text-[10px] uppercase tracking-wide text-neutral-400">Last name</label><input name="last_name" className={field} placeholder="Smith" /></div>
          <div className="min-w-48 flex-1"><label className="mb-1 block text-[10px] uppercase tracking-wide text-neutral-400">Email</label><input name="email" type="email" className={field} placeholder="jane@company.com" /></div>
          <div><label className="mb-1 block text-[10px] uppercase tracking-wide text-neutral-400">Job title</label><input name="job_title" className={field} placeholder="CFO" /></div>
          <div><label className="mb-1 block text-[10px] uppercase tracking-wide text-neutral-400">Mobile</label><input name="mobile" type="tel" className={field} placeholder="07…" /></div>
          <div className="min-w-48 flex-1"><label className="mb-1 block text-[10px] uppercase tracking-wide text-neutral-400">LinkedIn</label><input name="linkedin" type="url" className={field} placeholder="linkedin.com/in/…" /></div>
          <PendingButton className="rounded border border-emerald-500 px-3 py-1.5 text-sm font-medium text-emerald-700 hover:bg-emerald-50" pendingLabel="Adding…">+ New contact</PendingButton>
        </form>
        <p className="mt-1 text-xs text-neutral-400">Creates the contact on the company (and links it to this deal), then pick it above with a role.</p>
      </div>

      <div>
        <Link href={nav.stepHref("finish")} className="text-sm text-blue-700 hover:underline">Next: Submit for Approval →</Link>
      </div>
    </section>
  );
}

function PersonRow({ caseId, rawName, subtitle, match, jobTitle }: {
  caseId: string; rawName: string | null; subtitle?: string | null; match: ContactRecord | null; jobTitle: string;
}) {
  const pn = parsePersonName(rawName);
  const display = [pn.first, pn.last].filter(Boolean).join(" ") || rawName || "—";
  return (
    <li className="flex flex-wrap items-center gap-2 rounded border border-neutral-200 bg-neutral-50 px-2.5 py-1.5 text-sm">
      <span className="font-medium text-neutral-800">{display}</span>
      {subtitle && <span className="text-xs text-neutral-400">{subtitle}</span>}
      {match ? (
        <span className="ml-auto flex items-center gap-1 text-xs">
          <span className="rounded bg-emerald-100 px-1.5 py-0.5 font-medium text-emerald-700">✓ in system</span>
          <Link href={`/contacts/${match.id}`} className="text-blue-700 hover:underline">{match.full_name || match.email}</Link>
        </span>
      ) : (
        <form action={addContactToCompanyAction} className="ml-auto">
          <input type="hidden" name="case_id" value={caseId} />
          <input type="hidden" name="first_name" value={pn.first} />
          <input type="hidden" name="last_name" value={pn.last} />
          <input type="hidden" name="job_title" value={jobTitle} />
          <PendingButton className="rounded border border-emerald-500 px-2 py-0.5 text-xs font-medium text-emerald-700 hover:bg-emerald-50" pendingLabel="Adding…">+ Add to HubSpot</PendingButton>
        </form>
      )}
    </li>
  );
}

// ─── Step 4: Submit for Approval ─────────────────────────────────────────────

async function FinishStep({ c, stakeholders, locked, generatedDocs, nav }: {
  c: OnboardingCase; stakeholders: Stakeholder[]; locked: boolean; generatedDocs: GeneratedDoc[]; nav: OnbNav;
}) {
  const groups = c.product_groups;
  const ready = readyToComplete(c, stakeholders.length);
  const weight = isLightTouch(groups) ? "light-touch" : requiresFullKyc(groups) ? "full KYC" : "—";
  const checks: string[] = [];
  if (requiresTuSection(groups)) checks.push("TU due-diligence + infosec");
  if (requiresPayments(groups)) checks.push("Payment / disbursal details");
  if (requiresDirectDebit(groups)) checks.push("Direct Debit sub-form");
  if (requiresFcaFrn(groups)) checks.push("FCA FRN (required)");
  if (requiresFullKyc(groups)) checks.push("UBO chain + ID&V + PEP");
  const docs = documentsFor(groups);
  const events = await listCaseEvents(serviceClient(), c.id);
  const formLink = merchantFormUrl(c.merchant_form_token);
  // The DD (customer form) is complete once the merchant has submitted — that's
  // when "Submit for Approval" becomes active (item 4b).
  const ddComplete = ["merchant_submitted", "ubo_checks", "docs_generated", "awaiting_approval", "onboarded"].includes(c.status);

  return (
    <section className="max-w-2xl space-y-5">
      <div>
        <h2 className="mb-1 font-semibold">Review &amp; submit for approval</h2>
        <p className="text-sm text-neutral-500">What the selection implies downstream:</p>
      </div>

      <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Summary label="Company">{c.company_number ?? <span className="text-neutral-400">not set</span>}</Summary>
        <Summary label="Path">{weight}</Summary>
        <Summary label="Product groups">{groups.length ? groups.map((g) => PRODUCT_GROUPS[g as keyof typeof PRODUCT_GROUPS]?.label ?? g).join(", ") : <span className="text-neutral-400">none</span>}</Summary>
        <Summary label="Stakeholders">{stakeholders.length}</Summary>
        <Summary label="Checks triggered">{checks.length ? checks.join(" · ") : <span className="text-neutral-400">basic CH check only</span>}</Summary>
        <Summary label="Documents">{docs.length ? docs.map((d) => DOC_LABELS[d]).join(", ") : <span className="text-neutral-400">none</span>}</Summary>
      </dl>

      {c.status === "started" ? (
        <form action={completeInternalAction} className="space-y-3 rounded-lg border border-neutral-200 bg-white p-4">
          <input type="hidden" name="case_id" value={c.id} />
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="api_sandbox_required" defaultChecked={c.api_sandbox_required} className="h-4 w-4" />
            <span className="font-medium text-neutral-800">API sandbox access required</span>
          </label>
          <p className="text-xs text-neutral-500">Completing generates the internal documents and creates the customer onboarding link (no email is sent — you share the link). The Merchant Onboarding Form is generated once the customer submits. If sandbox is ticked, it also files an internal sandbox request.</p>
          <PendingButton className="rounded bg-amber-700 px-4 py-2 text-sm font-medium text-white hover:bg-amber-800 disabled:opacity-50" pendingLabel="Completing…" disabled={!ready}>
            ✓ Complete internal onboarding &amp; create customer link
          </PendingButton>
          {!ready && <p className="text-xs text-neutral-500">Finish the company, products and stakeholders steps first.</p>}
        </form>
      ) : (
        <section className="space-y-3 rounded-lg border border-neutral-200 bg-white p-4">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-semibold text-neutral-800">Customer onboarding link</h3>
            <StatusBadge status={c.status} />
          </div>
          {c.status === "onboarded" ? (
            <p className="text-sm text-emerald-800">✓ <strong>Approved &amp; onboarded.</strong> The customer has confirmed and the case has been signed off.</p>
          ) : (
            <>
              <p className="text-sm text-neutral-500">Send this secure link to the customer so they can complete their onboarding form (product-specific to this deal). No email is sent automatically — share it yourself.</p>
              <div className="flex items-start gap-2 rounded border border-dashed border-neutral-300 bg-neutral-50 p-2">
                <a href={formLink} target="_blank" rel="noopener noreferrer" className="break-all text-xs text-blue-700 hover:underline">{formLink}</a>
                <CopyButton text={formLink} label="Copy link" />
              </div>
            </>
          )}
          {/* Submit for Approval → the review/approve screen. Active once the
              customer's DD form is complete (item 4). */}
          {ddComplete ? (
            <Link href={nav.reviewHref} className="inline-block rounded bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700">Submit for Approval →</Link>
          ) : c.status !== "onboarded" ? (
            <div>
              <button type="button" disabled className="cursor-not-allowed rounded bg-neutral-200 px-4 py-2 text-sm font-semibold text-neutral-400">Submit for Approval →</button>
              <p className="mt-1 text-xs text-neutral-500">Available once the customer completes their onboarding form.</p>
            </div>
          ) : (
            <Link href={nav.reviewHref} className="inline-block text-sm text-blue-700 hover:underline">View submission →</Link>
          )}
        </section>
      )}

      <section className="rounded-lg border border-neutral-200 bg-white p-4">
        <h3 className="mb-1 font-semibold text-neutral-800">Supporting documents</h3>
        {generatedDocs.length === 0 ? (
          <p className="text-sm text-neutral-500">No documents generated yet — internal documents are produced when you complete internal onboarding; the Merchant Onboarding Form is produced once the customer submits.</p>
        ) : (
          <ul className="divide-y divide-neutral-100">
            {generatedDocs.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center gap-2 py-1.5 text-sm">
                <span className="text-neutral-800">📄 {d.filename}</span>
                <span className="text-xs text-neutral-400">{DOC_LABELS[d.doc_kind as OnboardingDocKind] ?? d.doc_kind}</span>
                <span className="text-xs text-neutral-400">· {fmtDate(d.generated_at)}</span>
                <a href={nav.docHref(d.id)} className="ml-auto text-blue-700 hover:underline">Download ↓</a>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="rounded-lg border border-neutral-200 bg-white p-4">
        <h3 className="mb-2 font-semibold text-neutral-800">Case history</h3>
        {events.length === 0 ? (
          <p className="text-sm text-neutral-500">No activity logged yet.</p>
        ) : (
          <ul className="space-y-1.5 text-sm">
            {events.map((e) => (
              <li key={e.id} className="flex flex-wrap items-baseline gap-2">
                <span className="w-32 shrink-0 text-xs text-neutral-400">{fmtDate(e.created_at)}</span>
                <span className="font-medium text-neutral-700">{humanEvent(e.event)}</span>
                {e.actor_email && <span className="text-xs text-neutral-400">by {e.actor_email}</span>}
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Delete & restart (item 5): archive this case so a fresh one can be
          started. Reversible — the data is kept, the case is just cancelled. */}
      <form action={cancelCaseAction} className="pt-2">
        <input type="hidden" name="case_id" value={c.id} />
        <ConfirmSubmit
          className="rounded border border-red-300 px-3 py-1 text-xs font-medium text-red-600 hover:bg-red-50"
          message="Delete this onboarding? It will be archived (the data is kept) and you can start a fresh onboarding for this company."
        >
          Delete &amp; restart onboarding
        </ConfirmSubmit>
      </form>
    </section>
  );
}

function Summary({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="rounded-lg border border-neutral-200 bg-white p-3">
      <dt className="text-xs font-medium uppercase tracking-wide text-neutral-400">{label}</dt>
      <dd className="mt-0.5 text-sm text-neutral-800">{children}</dd>
    </div>
  );
}

// ─── Review / approve panel ──────────────────────────────────────────────────

function kb(n: number | null): string {
  if (!n) return "";
  return n < 1024 ? `${n} B` : n < 1_048_576 ? `${Math.round(n / 1024)} KB` : `${(n / 1_048_576).toFixed(1)} MB`;
}
function copBadge(r: string | null) {
  const cls = r === "match" ? "bg-emerald-100 text-emerald-800" : r === "close_match" ? "bg-amber-100 text-amber-800" : r === "no_match" ? "bg-red-100 text-red-700" : "bg-neutral-100 text-neutral-500";
  return <span className={`rounded px-1.5 py-0.5 text-xs font-medium ${cls}`}>CoP: {r ? r.replace(/_/g, " ") : "—"}</span>;
}

export async function OnboardingReviewPanel({ caseId, nav, share }: { caseId: string; nav: OnbNav; share?: { token: string; accessToken: string } }) {
  // `share` present → a third party's read-only view: no staff actions, images
  // served through the share-scoped (token-validated) thumbnail route.
  const ro = !!share;
  const thumbSrc = (uploadId: string) => ro
    ? `/share/${encodeURIComponent(share!.token)}/thumb/${uploadId}?t=${encodeURIComponent(share!.accessToken)}`
    : `/onboarding/${caseId}/thumb/${uploadId}`;
  const db = serviceClient();
  const c = await getCase(db, caseId);
  if (!c) return <p className="text-sm text-neutral-500">Onboarding case not found.</p>;
  const shares: ShareRow[] = ro ? [] : await loadShares(db, caseId);

  const [{ form, kyc, bankAccounts }, privacy, uploads, uboChecks, generatedDocs, uboRequests, uboDocs, kycImages, enrichment, answers, accounts] = await Promise.all([
    loadMerchantForm(db, caseId),
    loadPrivacyAssessment(db, caseId),
    loadUploads(db, caseId),
    loadUboChecks(db, caseId),
    loadGeneratedDocs(db, caseId),
    loadUboDocRequests(db, caseId),
    loadUboDocs(db, caseId),
    loadUboKycImages(db, caseId),
    loadEnrichment(db, caseId),
    getAnswers(db, caseId),
    loadAccounts(db, caseId).catch(() => null),
  ]);
  const driveUrl = await caseDriveFolderUrl(db, caseId);
  const operators = ro ? [] : await listOperators().catch(() => []);

  const b = form?.business ?? {};
  const comp = form?.compliance ?? {};
  const sig = form?.signatory ?? {};
  const pr = privacy?.result ?? null;

  const { snapshot, officers } = enrichment;
  const own = ownershipView(snapshot?.company_name ?? c.company_number ?? "Operating company", c.company_number, enrichment.ubos, kyc);
  const pay = paymentQA(answers);
  const dd = ddQA(answers);
  const infosec = infosecQA(answers);
  const pol = policyQA(answers);
  const other = otherQA(answers);
  const incUrl = snapshot?.incorporation_transaction_id && c.company_number ? chDocumentUrl(c.company_number, snapshot.incorporation_transaction_id) : null;
  const chUrl = c.company_number ? `https://find-and-update.company-information.service.gov.uk/company/${encodeURIComponent(c.company_number)}` : null;
  const activeOfficers = officers.filter((o) => !o.resigned_on);
  const resignedOfficers = officers.filter((o) => o.resigned_on);
  // Flag a director who is also a person with significant control (name match).
  const pscKeys = new Set(
    enrichment.ubos.filter((u) => !u.is_corporate && u.name && !u.ceased_on).map((u) => {
      const pn = parsePersonName(u.name!); return nameMatchKey(pn.first, pn.last) || u.name!.toLowerCase();
    }),
  );
  const isPsc = (name: string) => { const pn = parsePersonName(name); return pscKeys.has(nameMatchKey(pn.first, pn.last) || name.toLowerCase()); };
  // Performance overview: the parsed accounts periods (newest first, up to 2).
  const periods = (accounts?.periods ?? []).slice(0, 2);
  const seenBank = new Set<string>();
  const banks = bankAccounts.filter((a) => { const k = `${a.purpose}|${a.account_tail ?? ""}`; if (seenBank.has(k)) return false; seenBank.add(k); return true; });
  const held = (o: { direct: boolean; via: string[] }) =>
    o.direct && o.via.length ? `held directly and via ${o.via.join(", ")}` : o.direct ? "held directly" : o.via.length ? `held via ${o.via.join(", ")}` : "";
  // The Merchant Onboarding Form doc is retired — the page is the record now.
  // Only keep the Documents box for cases that still need real contract docs
  // (TU EUAs, the DD questionnaire); hide it (and the legacy form) otherwise.
  const contractDocs = generatedDocs.filter((d) => d.doc_kind !== "merchant_onboarding_form");
  const showDocs = documentsFor(c.product_groups).length > 0;

  return (
    <div className="onb-review">
      {!ro && (
        <div className="no-print mb-4 flex flex-wrap items-center gap-3">
          <Link href={nav.caseHref} className="text-sm text-blue-700 hover:underline">← Case</Link>
        </div>
      )}
      <header className="mb-4 flex flex-wrap items-start justify-between gap-3 border-b border-neutral-200 pb-3">
        <div>
          <h2 className="text-lg font-semibold">{snapshot?.company_name ?? "Merchant submission"}</h2>
          <p className="mt-1 text-sm text-neutral-500">
            {c.company_number ? `Company ${c.company_number}` : "—"}
            {!ro && ` · status ${c.status.replace(/_/g, " ")}`}
            {form?.submitted_at && ` · submitted ${fmtDateTime(form.submitted_at)}`}
          </p>
          {ro && <p className="mt-1 text-xs text-neutral-400">Shared read-only view · provided by Credit Canary</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <PrintButton />
          {ro ? (
            <span className="rounded bg-neutral-100 px-3 py-1.5 text-sm font-medium text-neutral-600">Read-only</span>
          ) : c.status === "onboarded" ? (
            <span className="rounded bg-emerald-100 px-3 py-1.5 text-sm font-semibold text-emerald-800">✓ Onboarded</span>
          ) : (
            <form action={approveCaseAction}>
              <input type="hidden" name="case_id" value={caseId} />
              <PendingButton className="rounded bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700" pendingLabel="Approving…">
                ✓ Approve onboarding
              </PendingButton>
            </form>
          )}
        </div>
      </header>

      {!form ? (
        <p className="text-neutral-500">The merchant hasn&apos;t submitted the form yet.</p>
      ) : (
        <div className="space-y-6">
          {!ro && (
            <section className="no-print rounded-lg border border-neutral-200 bg-white p-4">
              <div className="flex flex-wrap items-center gap-3">
                <h3 className="text-sm font-semibold uppercase tracking-wide text-neutral-500">Share externally</h3>
                <form action={createShareAction}>
                  <input type="hidden" name="case_id" value={caseId} />
                  <PendingButton className="rounded bg-[#003566] px-3 py-1 text-xs font-medium text-white hover:bg-[#002a52]" pendingLabel="Creating…">
                    ＋ Create share link
                  </PendingButton>
                </form>
                <span className="text-xs text-neutral-400">Send the link to a third party; they enter their email to receive a 7-day read-only view link. Every view is logged below.</span>
              </div>
              {shares.length > 0 && (
                <ul className="mt-3 space-y-3">
                  {shares.map((sh) => {
                    const url = shareUrl(sh.token);
                    return (
                      <li key={sh.id} className={`rounded-lg border p-3 text-sm ${sh.revoked_at ? "border-neutral-200 bg-neutral-50 opacity-70" : "border-neutral-200 bg-white"}`}>
                        <div className="flex flex-wrap items-center gap-2">
                          {sh.revoked_at ? <span className="rounded bg-neutral-200 px-1.5 py-0.5 text-[10px] font-medium uppercase text-neutral-600">revoked</span> : <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-medium uppercase text-emerald-700">active</span>}
                          <a href={url} target="_blank" rel="noopener noreferrer" className="break-all text-blue-700 hover:underline">{url}</a>
                          {!sh.revoked_at && <CopyButton text={url} label="Copy" />}
                          <span className="text-xs text-neutral-400">created {fmtDate(sh.created_at)}{sh.created_by_email ? ` by ${sh.created_by_email}` : ""}</span>
                          {!sh.revoked_at && (
                            <form action={revokeShareAction} className="ml-auto">
                              <input type="hidden" name="case_id" value={caseId} />
                              <input type="hidden" name="share_id" value={sh.id} />
                              <PendingButton className="rounded border border-red-200 px-2 py-0.5 text-xs font-medium text-red-700 hover:bg-red-50" pendingLabel="…">Revoke</PendingButton>
                            </form>
                          )}
                        </div>
                        {sh.access.length > 0 && (
                          <ul className="mt-2 border-t border-neutral-100 pt-2 text-xs text-neutral-600">
                            {sh.access.map((a) => (
                              <li key={a.id} className="flex flex-wrap items-center gap-2 py-0.5">
                                <span className="font-medium text-neutral-700">{a.recipient_email}</span>
                                <span className="text-neutral-400">link sent {fmtDateTime(a.created_at)}</span>
                                {a.first_viewed_at
                                  ? <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-emerald-700">viewed {fmtDateTime(a.last_viewed_at ?? a.first_viewed_at)}{a.view_count > 1 ? ` · ${a.view_count}×` : ""}</span>
                                  : <span className="rounded bg-amber-50 px-1.5 py-0.5 text-amber-700">not yet viewed</span>}
                              </li>
                            ))}
                          </ul>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          )}

          {!ro && showDocs && (
          <section className="no-print rounded-lg border border-neutral-200 bg-white p-4">
            <div className="flex flex-wrap items-center gap-3">
              <h3 className="text-sm font-semibold uppercase tracking-wide text-neutral-500">Contract documents</h3>
              <form action={generateDocsAction}>
                <input type="hidden" name="case_id" value={caseId} />
                <PendingButton className="rounded bg-[#003566] px-3 py-1 text-xs font-medium text-white hover:bg-[#002a52]" pendingLabel="Generating…">
                  {contractDocs.length ? "Regenerate" : "✨ Generate documents"}
                </PendingButton>
              </form>
              {contractDocs.length > 0 && (
                <form action={fileToDriveAction}>
                  <input type="hidden" name="case_id" value={caseId} />
                  <PendingButton className="rounded border border-neutral-300 px-3 py-1 text-xs font-medium text-neutral-700 hover:bg-neutral-100" pendingLabel="Filing…">
                    📁 File to Drive
                  </PendingButton>
                </form>
              )}
              {driveUrl && <a href={driveUrl} target="_blank" rel="noopener noreferrer" className="text-xs text-blue-700 hover:underline">Open Drive folder ↗</a>}
            </div>
            {contractDocs.length === 0 ? (
              <p className="mt-2 text-sm text-neutral-400">Not generated yet — fills the branded contract templates for this product selection with the case data.</p>
            ) : (
              <ul className="mt-2 space-y-1">
                {contractDocs.map((d) => (
                  <li key={d.id} className="flex flex-wrap items-center gap-2 text-sm">
                    <a href={nav.docHref(d.id)} className="font-medium text-blue-700 hover:underline">⬇ {d.filename}</a>
                    <span className="text-xs text-neutral-400">{fmtDateTime(d.generated_at)}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          )}

          {/* Overview — Companies House snapshot */}
          <section>
            <SectionTitle>Overview</SectionTitle>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Cell label="Registered name">{snapshot?.company_name}</Cell>
              <Cell label="Company number">{c.company_number}</Cell>
              <Cell label="Status">{snapshot?.company_status ? <span className={`rounded px-1.5 py-0.5 text-xs font-semibold uppercase ${/active/i.test(snapshot.company_status) ? "bg-emerald-100 text-emerald-800" : "bg-amber-100 text-amber-800"}`}>{snapshot.company_status.replace(/-/g, " ")}</span> : null}</Cell>
              <Cell label="Status detail">{snapshot?.company_status_detail ? snapshot.company_status_detail.replace(/-/g, " ") : ""}</Cell>
              <Cell label="Insolvency history">{snapshot?.has_insolvency_history ? "Yes — see below" : "None on file"}</Cell>
              <Cell label="Charges">{snapshot?.has_charges ? "Yes — see below" : "None on file"}</Cell>
              <Cell label="Type">{companyTypeLabel(snapshot?.company_type)}</Cell>
              <Cell label="Incorporated">{snapshot?.incorporation_date ? fmtDate(snapshot.incorporation_date) : ""}</Cell>
              <Cell label="Years trading">{durationSince(snapshot?.incorporation_date)}</Cell>
              <Cell label="SIC codes">{Array.isArray(snapshot?.sic_codes) ? (snapshot!.sic_codes as string[]).join(", ") : ""}</Cell>
              <Cell label="Registered address">{fmtChAddr(snapshot?.registered_office)}</Cell>
              <Cell label="Accounts">{snapshot?.accounts_overdue ? "OVERDUE" : snapshot?.accounts_next_due ? `Next due ${fmtDate(snapshot.accounts_next_due)}` : ""}</Cell>
              <Cell label="Confirmation statement">{snapshot?.confirmation_statement_overdue ? "OVERDUE" : snapshot?.confirmation_statement_next_due ? `Next due ${fmtDate(snapshot.confirmation_statement_next_due)}` : ""}</Cell>
            </div>
            {(incUrl || chUrl) && (
              <div className="mt-2 flex flex-wrap gap-4 text-sm">
                {incUrl && <a href={incUrl} target="_blank" rel="noopener noreferrer" className="text-blue-700 hover:underline">Certificate of Incorporation (IN01) ↗</a>}
                {chUrl && <a href={chUrl} target="_blank" rel="noopener noreferrer" className="text-blue-700 hover:underline">Companies House record ↗</a>}
              </div>
            )}
          </section>

          {/* Performance overview — filed accounts (newest two periods) */}
          {periods.length > 0 && (
            <section>
              <SectionTitle>Performance overview</SectionTitle>
              <div className="overflow-x-auto rounded-lg border border-neutral-200 bg-white">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-neutral-200 text-xs uppercase tracking-wide text-neutral-400">
                      <th className="px-3 py-2 text-left font-medium">Metric</th>
                      <th className="px-3 py-2 text-right font-medium">{periods[0]?.period_end ? fmtDate(periods[0].period_end) : "Latest"}</th>
                      <th className="px-3 py-2 text-right font-medium">{periods[1]?.period_end ? fmtDate(periods[1].period_end) : "Prior"}</th>
                      <th className="px-3 py-2 text-right font-medium">YoY change</th>
                    </tr>
                  </thead>
                  <tbody>
                    {([
                      ["Revenue", (p: typeof periods[number]) => p.revenue, true],
                      ["Cash at bank", (p: typeof periods[number]) => p.cash, true],
                      ["Current assets", (p: typeof periods[number]) => p.current_assets, true],
                      ["Fixed assets", (p: typeof periods[number]) => p.fixed_assets, true],
                      ["Total net assets", (p: typeof periods[number]) => p.net_assets ?? p.net_current_assets, true],
                      ["Capital & reserves", (p: typeof periods[number]) => p.capital_reserves, true],
                      ["Employees", (p: typeof periods[number]) => p.employees, false],
                    ] as [string, (p: typeof periods[number]) => number | null | undefined, boolean][]).map(([label, get, isMoney]) => {
                      const cur = get(periods[0]!); const prev = periods[1] ? get(periods[1]) : null;
                      if (cur == null && prev == null) return null;
                      const ch = yoy(cur, prev);
                      return (
                        <tr key={label} className="border-b border-neutral-100 last:border-0">
                          <td className="px-3 py-2 text-neutral-600">{label}</td>
                          <td className="px-3 py-2 text-right tabular-nums text-neutral-900">{cur == null ? "—" : isMoney ? money0(cur) : cur}</td>
                          <td className="px-3 py-2 text-right tabular-nums text-neutral-500">{prev == null ? "—" : isMoney ? money0(prev) : prev}</td>
                          <td className={`px-3 py-2 text-right tabular-nums ${ch.cls}`}>{ch.text}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {accounts?.parsed_at && <p className="mt-1 text-xs text-neutral-400">Parsed from Companies House filed accounts.</p>}
            </section>
          )}

          {/* Ownership structure — the real, traced chain (no placeholder scaffold) */}
          <section>
            <SectionTitle>Ownership structure</SectionTitle>
            <div className="rounded-lg border border-neutral-200 bg-white p-4 text-sm">
              <div className="font-medium text-neutral-800">
                {own.operatingName}{own.operatingNumber && <span className="text-neutral-500"> · {own.operatingNumber}</span>}
                <span className="ml-2 rounded bg-neutral-100 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-neutral-500">operating company</span>
              </div>
              <div className="mt-3 text-xs font-medium uppercase tracking-wide text-neutral-400">Ultimate beneficial owner{own.owners.length === 1 ? "" : "s"}</div>
              {own.owners.length === 0 ? (
                <p className="mt-1 text-neutral-400">No individual beneficial owners traced from Companies House.</p>
              ) : (
                <ul className="mt-1 space-y-1">
                  {own.owners.map((o, i) => (
                    <li key={i}>
                      <span className="font-medium text-neutral-800">{o.name}</span>
                      {o.pct && <span className="text-neutral-600"> — {o.pct}</span>}
                      {held(o) && <span className="text-xs text-neutral-500"> · {held(o)}</span>}
                      {o.natures && <div className="text-xs text-neutral-400">{o.natures}</div>}
                    </li>
                  ))}
                </ul>
              )}
              {own.holdings.length > 0 && (
                <>
                  <div className="mt-3 text-xs font-medium uppercase tracking-wide text-neutral-400">Holding compan{own.holdings.length === 1 ? "y" : "ies"} in the chain</div>
                  <ul className="mt-1 space-y-0.5">
                    {own.holdings.map((h, i) => (
                      <li key={i} className="text-neutral-700">{h.name}{h.number && <span className="text-neutral-500"> · {h.number}</span>}{h.natures && <span className="text-xs text-neutral-400"> — {h.natures}</span>}</li>
                    ))}
                  </ul>
                </>
              )}
              {own.historic.length > 0 && <p className="mt-2 text-xs text-neutral-400">Historic: {own.historic.join("; ")}</p>}
            </div>
          </section>

          {/* Directors */}
          <section>
            <SectionTitle>Directors ({activeOfficers.length})</SectionTitle>
            {activeOfficers.length === 0 ? <p className="text-sm text-neutral-400">No active directors returned.</p> : (
              <div className="overflow-x-auto rounded-lg border border-neutral-200 bg-white">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-neutral-200 text-xs uppercase tracking-wide text-neutral-400">
                      <th className="px-3 py-2 text-left font-medium">Name</th>
                      <th className="px-3 py-2 text-left font-medium">Role</th>
                      <th className="px-3 py-2 text-left font-medium">Occupation</th>
                      <th className="px-3 py-2 text-left font-medium">DOB</th>
                      <th className="px-3 py-2 text-left font-medium">Appointed</th>
                      <th className="px-3 py-2 text-left font-medium">Flags</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activeOfficers.map((o) => (
                      <tr key={o.id} className="border-b border-neutral-100 last:border-0">
                        <td className="px-3 py-2 font-medium text-neutral-800">{o.name}</td>
                        <td className="px-3 py-2 text-neutral-600">{o.officer_role ? o.officer_role.replace(/-/g, " ").replace(/\b\w/g, (m) => m.toUpperCase()) : "—"}</td>
                        <td className="px-3 py-2 text-neutral-600">{o.occupation || "—"}</td>
                        <td className="px-3 py-2 tabular-nums text-neutral-600">{fmtMonthYear(o.dob_month, o.dob_year) || "—"}</td>
                        <td className="px-3 py-2 tabular-nums text-neutral-600">{o.appointed_on ? fmtDate(o.appointed_on) : "—"}</td>
                        <td className="px-3 py-2">{isPsc(o.name) ? <span className="rounded bg-indigo-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-indigo-700">PSC</span> : <span className="text-neutral-300">—</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {resignedOfficers.length > 0 && <p className="mt-2 text-xs text-neutral-400">Recently resigned: {resignedOfficers.map((o) => `${o.name}${o.resigned_on ? ` (${fmtDate(o.resigned_on)})` : ""}`).join("; ")}</p>}
          </section>

          {/* Business & compliance */}
          <section>
            <SectionTitle>Business &amp; compliance</SectionTitle>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Cell label="Trading name">{b.trading_name}</Cell>
              <Cell label="Trading address">{b.trading_address}</Cell>
              <Cell label="Phone">{b.phone}</Cell>
              <Cell label="Email">{b.email}</Cell>
              <Cell label="Website">{b.website}</Cell>
              <Cell label="Principal office">{b.principal_office}</Cell>
              <Cell label="ICO number">{comp.ico_number}</Cell>
              <Cell label="FCA FRN">{comp.fca_frn}</Cell>
              <Cell label="VAT number">{comp.vat_number}</Cell>
              <Cell label="DPO">{comp.dpo}</Cell>
              <Cell label="Trade body">{comp.trade_body}</Cell>
              <Cell label="Privacy policy">{comp.privacy_policy_url}</Cell>
              <Cell label="Social">{[b.socials?.facebook, b.socials?.linkedin, b.socials?.twitter, b.socials?.instagram].filter(Boolean).join(" · ")}</Cell>
              <Cell label="Signatory">{[sig.name, sig.title, sig.email].filter(Boolean).join(" · ")}</Cell>
            </div>
          </section>

          <section>
            <h3 className="mb-2 text-sm font-semibold uppercase tracking-wide text-neutral-500">Beneficial owners ({kyc.length})</h3>
            {kyc.length === 0 ? <p className="text-sm text-neutral-400">None submitted.</p> : (
              <ul className="space-y-2">
                {kyc.map((k) => {
                  const a = k.residential_address ?? {};
                  const addr = [a.line1, a.line2, a.city, a.postcode, a.country].filter(Boolean).join(", ");
                  return (
                    <li key={k.id} className="rounded-lg border border-neutral-200 bg-white p-3 text-sm">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-neutral-800">{k.ubo_name}</span>
                        {k.exact_ownership_percent && <span className="text-neutral-500">{k.exact_ownership_percent}</span>}
                        {k.is_pep && <span className="rounded bg-amber-100 px-1.5 py-0.5 text-xs font-medium text-amber-800">PEP</span>}
                        <span className={`rounded px-1.5 py-0.5 text-xs ${k.consent_given ? "bg-emerald-100 text-emerald-800" : "bg-red-100 text-red-700"}`}>consent {k.consent_given ? "✓" : "✗"}</span>
                        {k.documents_checked_at && <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-xs font-medium text-emerald-800" title={`Checked & validated${k.documents_checked_by ? ` by ${k.documents_checked_by}` : ""} on ${fmtDate(k.documents_checked_at)}`}>✓ Checked &amp; validated</span>}
                      </div>
                      {addr && <div className="mt-0.5 text-xs text-neutral-500">{addr}</div>}
                      {k.is_pep && k.pep_detail && <div className="mt-0.5 text-xs text-amber-700">{k.pep_detail}</div>}
                      {(() => {
                        const mine = kycImages.filter((img) => img.ubo_ref && (img.ubo_ref === k.ubo_id || img.ubo_ref === k.ubo_name));
                        if (!mine.length) return null;
                        return (
                          <div className="mt-2 flex flex-wrap gap-3 border-t border-neutral-100 pt-2">
                            {mine.map((img) => (
                              <figure key={img.id} className="m-0">
                                {/* eslint-disable-next-line @next/next/no-img-element */}
                                <img
                                  src={thumbSrc(img.id)}
                                  alt={img.kind === UBO_ID_KIND ? "Photo ID" : "Proof of address"}
                                  className="pointer-events-none h-28 w-auto select-none rounded border border-neutral-200 object-cover"
                                  draggable={false}
                                />
                                <figcaption className="mt-0.5 text-[10px] uppercase tracking-wide text-neutral-400">
                                  {img.kind === UBO_ID_KIND ? "Photo ID" : img.kind === UBO_PROOF_KIND ? "Proof of address" : img.kind}
                                </figcaption>
                              </figure>
                            ))}
                          </div>
                        );
                      })()}
                      {/* Manual KYC document sign-off (staff). Badge above shows the validated state in both views. */}
                      {!ro && (
                        <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-neutral-100 pt-2">
                          {k.documents_checked_at ? (
                            <>
                              <span className="text-xs text-emerald-700">Checked &amp; validated{k.documents_checked_by ? ` by ${k.documents_checked_by}` : ""} · {fmtDate(k.documents_checked_at)}</span>
                              <form action={setUboValidationAction}>
                                <input type="hidden" name="case_id" value={caseId} />
                                <input type="hidden" name="kyc_id" value={k.id} />
                                <input type="hidden" name="checked" value="0" />
                                <PendingButton className="rounded border border-neutral-300 px-2 py-0.5 text-xs font-medium text-neutral-600 hover:bg-neutral-100" pendingLabel="…">Clear</PendingButton>
                              </form>
                            </>
                          ) : (
                            <form action={setUboValidationAction} className="flex flex-wrap items-center gap-2">
                              <input type="hidden" name="case_id" value={caseId} />
                              <input type="hidden" name="kyc_id" value={k.id} />
                              <input type="hidden" name="checked" value="1" />
                              <span className="text-xs text-neutral-500">Validated by</span>
                              <select name="validated_by" required defaultValue="" className="rounded border border-neutral-300 px-2 py-1 text-xs">
                                <option value="" disabled>Select…</option>
                                {operators.map((op) => <option key={op.id} value={op.display_name}>{op.display_name}</option>)}
                              </select>
                              <PendingButton className="rounded border border-emerald-300 px-2 py-0.5 text-xs font-medium text-emerald-700 hover:bg-emerald-50" pendingLabel="…">✓ Validate</PendingButton>
                            </form>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {kycImages.length > 0 && (
              <p className="mt-2 text-xs text-neutral-400">Identity images are shown as thumbnails for review only — the full-resolution originals are held securely by Credit Canary and are not downloadable here.</p>
            )}
          </section>

          {(!ro || uboChecks.length > 0) && (
          <section>
            <div className="mb-2 flex items-center gap-3">
              <h3 className="text-sm font-semibold uppercase tracking-wide text-neutral-500">Identity &amp; screening</h3>
              {!ro && (
                <form action={runUboChecksAction}>
                  <input type="hidden" name="case_id" value={caseId} />
                  <PendingButton className="rounded border border-neutral-300 px-2 py-0.5 text-xs font-medium text-neutral-700 hover:bg-neutral-100" pendingLabel="Running…">
                    {uboChecks.length ? "Re-run" : "✨ Run UBO checks"}
                  </PendingButton>
                </form>
              )}
            </div>
            {uboChecks.length === 0 ? (
              <p className="text-sm text-neutral-400">Not run yet. Verifies each owner&apos;s identity and screens for PEP / sanctions (Call Validate).</p>
            ) : (
              <ul className="space-y-2">
                {uboChecks.map((ch) => (
                  <li key={ch.id} className="rounded-lg border border-neutral-200 bg-white p-3 text-sm">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-neutral-800">{ch.ubo_name}</span>
                      <span className={`rounded px-1.5 py-0.5 text-xs font-medium ${ch.idv_band === "pass" ? "bg-emerald-100 text-emerald-800" : ch.idv_band === "refer" ? "bg-amber-100 text-amber-800" : ch.idv_band === "fail" ? "bg-red-100 text-red-700" : "bg-neutral-100 text-neutral-500"}`}>
                        ID&amp;V: {ch.idv_band ?? "—"}{ch.idv_score != null ? ` (${ch.idv_score})` : ""}
                      </span>
                      {ch.pep_match && <span className="rounded bg-red-100 px-1.5 py-0.5 text-xs font-medium text-red-700">PEP</span>}
                      {ch.sanctions_match && <span className="rounded bg-red-100 px-1.5 py-0.5 text-xs font-medium text-red-700">Sanctions</span>}
                    </div>
                    {ch.screening_detail?.matches && ch.screening_detail.matches.length > 0 && (
                      <ul className="mt-1 text-xs text-red-700">
                        {ch.screening_detail.matches.map((m, i) => <li key={i}>{m.type}: {m.name}{m.detail ? ` — ${m.detail}` : ""}</li>)}
                      </ul>
                    )}
                    {(() => {
                      const failed = !ch.idv_verified || ch.pep_match || ch.sanctions_match;
                      const reqRow = ch.ubo_name ? uboRequests.get(ch.ubo_name) : undefined;
                      const docs = uboDocs.filter((d) => d.ubo_ref === ch.ubo_name);
                      if (ro && docs.length === 0) return null; // read-only: only the uploaded docs are relevant
                      if (!failed && !reqRow && docs.length === 0) return null;
                      return (
                        <div className="mt-2 border-t border-neutral-100 pt-2">
                          {!ro && (reqRow ? (
                            <div className="flex flex-wrap items-center gap-2 text-xs">
                              <span className="font-medium text-neutral-600">Document-upload link:</span>
                              <a href={uboUploadUrl(reqRow.token)} target="_blank" rel="noopener noreferrer" className="break-all text-blue-700 hover:underline">{uboUploadUrl(reqRow.token)}</a>
                              <CopyButton text={uboUploadUrl(reqRow.token)} label="Copy" />
                              <span className="text-neutral-400">— send to this owner to upload a passport + proof of address.</span>
                            </div>
                          ) : failed ? (
                            <form action={requestUboDocsAction}>
                              <input type="hidden" name="case_id" value={caseId} />
                              <input type="hidden" name="ubo_name" value={ch.ubo_name ?? ""} />
                              <PendingButton className="rounded border border-amber-300 px-2 py-0.5 text-xs font-medium text-amber-700 hover:bg-amber-50" pendingLabel="…">Request documents →</PendingButton>
                            </form>
                          ) : null)}
                          {docs.length > 0 && (
                            <ul className="mt-1 text-xs text-neutral-600">
                              {docs.map((d) => <li key={d.id}>📎 {d.kind === "ubo_passport" ? "Passport" : "Proof of address"}: {d.filename}</li>)}
                            </ul>
                          )}
                        </div>
                      );
                    })()}
                  </li>
                ))}
              </ul>
            )}
          </section>
          )}

          {pay.length > 0 && <section><SectionTitle>Payment profile</SectionTitle><QAList items={pay} /></section>}

          {dd.length > 0 && <section><SectionTitle>Direct Debit</SectionTitle><QAList items={dd} /></section>}

          {(infosec.top.length > 0 || infosec.detail.length > 0) && (
            <section>
              <SectionTitle>Information security</SectionTitle>
              {infosec.top.length > 0 && <QAList items={infosec.top} />}
              {infosec.detail.length > 0 && (
                <>
                  <div className="mb-1 mt-3 text-xs font-medium uppercase tracking-wide text-neutral-400">{infosec.over10 === "yes" ? "Controls (more than 10 employees)" : "Controls (10 or fewer employees)"}</div>
                  <QAList items={infosec.detail} />
                </>
              )}
            </section>
          )}

          {pol.length > 0 && <section><SectionTitle>Policies &amp; certifications</SectionTitle><QAList items={pol} /></section>}

          {other.length > 0 && <section><SectionTitle>Other answers</SectionTitle><QAList items={other} /></section>}

          {banks.length > 0 && (
            <section>
              <SectionTitle>Bank accounts</SectionTitle>
              <ul className="space-y-2">
                {banks.map((a) => (
                  <li key={a.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-neutral-200 bg-white p-3 text-sm">
                    <span className="rounded bg-neutral-100 px-1.5 py-0.5 text-xs text-neutral-600">{a.purpose.replace(/_/g, " ")}</span>
                    <span className="font-medium text-neutral-800">{a.account_name ?? "—"}</span>
                    {a.bank_name && <span className="text-neutral-500">{a.bank_name}</span>}
                    {a.account_tail && <span className="text-neutral-500">••••{a.account_tail}</span>}
                    {copBadge(a.cop_result)}
                    {a.cop_matched_name && a.cop_result !== "match" && <span className="text-xs text-neutral-400">matched: {a.cop_matched_name}</span>}
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section>
            <div className="mb-2 flex items-center gap-3">
              <h3 className="text-sm font-semibold uppercase tracking-wide text-neutral-500">Privacy-policy assessment</h3>
              {!ro && (
                <form action={assessPrivacyPolicyAction}>
                  <input type="hidden" name="case_id" value={caseId} />
                  <PendingButton className="rounded border border-neutral-300 px-2 py-0.5 text-xs font-medium text-neutral-700 hover:bg-neutral-100" pendingLabel="Assessing…">
                    {pr ? "Re-assess" : "✨ Assess"}
                  </PendingButton>
                </form>
              )}
              {privacy?.assessed_at && <span className="text-xs text-neutral-400">{fmtDateTime(privacy.assessed_at)}</span>}
            </div>
            {!pr ? (
              <p className="text-sm text-neutral-400">Not assessed yet. The privacy-policy URL is read and scored against GDPR / TU requirements.</p>
            ) : (
              <div className="rounded-lg border border-neutral-200 bg-white p-3 text-sm">
                <div className="mb-1 flex flex-wrap items-center gap-2">
                  <span className={`rounded px-2 py-0.5 text-xs font-semibold uppercase ${pr.overall === "adequate" ? "bg-emerald-100 text-emerald-800" : pr.overall === "minor_gaps" ? "bg-amber-100 text-amber-800" : pr.overall === "inadequate" ? "bg-red-100 text-red-700" : "bg-neutral-100 text-neutral-500"}`}>{pr.overall.replace(/_/g, " ")}</span>
                  <span className="text-neutral-700">{pr.summary}</span>
                </div>
                <div className="mt-2 flex flex-wrap gap-1">
                  {Object.entries(pr.coverage).map(([k, v]) => (
                    <span key={k} className={`rounded px-1.5 py-0.5 text-[10px] ${v ? "bg-emerald-50 text-emerald-700" : "bg-neutral-100 text-neutral-400"}`}>{k.replace(/_/g, " ")}{v ? " ✓" : " ✗"}</span>
                  ))}
                </div>
                {pr.gaps.length > 0 && (
                  <div className="mt-2">
                    <div className="text-xs font-medium uppercase tracking-wide text-amber-700">Gaps</div>
                    <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-amber-700">
                      {pr.gaps.map((g, i) => <li key={i}>{g}</li>)}
                    </ul>
                  </div>
                )}
                {pr.concerns.length > 0 && (
                  <div className="mt-2">
                    <div className="text-xs font-medium uppercase tracking-wide text-red-700">Concerns</div>
                    <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-red-700">
                      {pr.concerns.map((c, i) => <li key={i}>{c}</li>)}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </section>

          <section>
            <h3 className="mb-2 text-sm font-semibold uppercase tracking-wide text-neutral-500">Infosec documents ({uploads.length})</h3>
            {uploads.length === 0 ? <p className="text-sm text-neutral-400">None uploaded.</p> : (
              <ul className="space-y-2">
                {uploads.map((u) => (
                  <li key={u.id} className="rounded-lg border border-neutral-200 bg-white p-3 text-sm">
                    <div className="flex flex-wrap items-center gap-2">
                      {ro ? (
                        <span className="font-medium text-neutral-800">{u.filename}</span>
                      ) : (
                        <a href={`/onboarding/${caseId}/upload/${u.id}`} className="font-medium text-blue-700 hover:underline" title="Download the original file">{u.filename} ↓</a>
                      )}
                      <span className="text-xs text-neutral-400">{kb(u.size_bytes)} · {fmtDate(u.created_at)}</span>
                      {!ro && (
                        <a href={`/onboarding/${caseId}/upload/${u.id}?inline=1`} target="_blank" rel="noopener noreferrer" className="text-xs text-blue-700 hover:underline">View ↗</a>
                      )}
                      {!ro && (
                        <form action={extractUploadAction} className="ml-auto">
                          <input type="hidden" name="case_id" value={caseId} />
                          <input type="hidden" name="upload_id" value={u.id} />
                          <PendingButton className="rounded border border-neutral-300 px-2 py-0.5 text-xs font-medium text-neutral-700 hover:bg-neutral-100" pendingLabel="Extracting…">
                            {u.extracted ? "Re-extract" : "✨ Extract"}
                          </PendingButton>
                        </form>
                      )}
                    </div>
                    {u.extracted && (
                      <div className="mt-2 text-xs text-neutral-600">
                        {u.extracted.document_type && <span className="rounded bg-neutral-100 px-1.5 py-0.5 text-[10px] uppercase text-neutral-500">{u.extracted.document_type}</span>}
                        {u.extracted.summary && <p className="mt-1 text-neutral-700">{u.extracted.summary}</p>}
                        {u.extracted.security_controls?.length > 0 && <p className="mt-1">Controls: {u.extracted.security_controls.join(", ")}</p>}
                        {u.extracted.dates?.length > 0 && <p className="mt-0.5">Dates: {u.extracted.dates.join(", ")}</p>}
                        {u.extracted.flags?.length > 0 && <p className="mt-0.5 text-amber-700">Flags: {u.extracted.flags.join("; ")}</p>}
                        {u.extracted.executive_summary && <p className="mt-1 rounded bg-neutral-50 p-1.5 text-neutral-700"><span className="font-medium">Exec summary:</span> {u.extracted.executive_summary}</p>}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

function Cell({ label, children }: { label: string; children?: ReactNode }) {
  return (
    <div className="rounded-lg border border-neutral-200 bg-white p-3">
      <div className="text-xs font-medium uppercase tracking-wide text-neutral-400">{label}</div>
      <div className="mt-0.5 break-words text-sm text-neutral-800">{children || <span className="text-neutral-300">—</span>}</div>
    </div>
  );
}

/** Coloured money/number for the performance table. */
function money0(n: number | null | undefined): string {
  if (n == null) return "—";
  return new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", maximumFractionDigits: 0 }).format(n);
}
function yoy(curr: number | null | undefined, prev: number | null | undefined): { text: string; cls: string } {
  if (curr == null || prev == null || prev === 0) return { text: "—", cls: "text-neutral-400" };
  const pct = ((curr - prev) / Math.abs(prev)) * 100;
  const r = Math.round(pct * 10) / 10;
  if (r === 0) return { text: "0.0%", cls: "text-neutral-500" };
  return { text: `${r > 0 ? "+" : ""}${r}%`, cls: r > 0 ? "text-emerald-600" : "text-red-600" };
}

function SectionTitle({ children }: { children: ReactNode }) {
  return <h3 className="mb-2 text-sm font-semibold uppercase tracking-wide text-neutral-500">{children}</h3>;
}

/** A question → answer block (used for every captured questionnaire). */
function QAList({ items }: { items: QA[] }) {
  if (!items.length) return null;
  return (
    <dl className="divide-y divide-neutral-100 rounded-lg border border-neutral-200 bg-white">
      {items.map((i, idx) => (
        <div key={idx} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 px-3 py-2">
          <dt className="text-sm text-neutral-600">{i.q}{i.note && <span className="mt-0.5 block text-xs italic text-neutral-400">{i.note}</span>}</dt>
          <dd className="text-right text-sm font-medium text-neutral-900">{i.a}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Format a Companies House address object (the stored registered_office jsonb). */
function fmtChAddr(a: unknown): string {
  if (!a || typeof a !== "object") return "";
  const o = a as Record<string, unknown>;
  return ["premises", "address_line_1", "address_line_2", "locality", "region", "postal_code", "country"]
    .map((k) => String(o[k] ?? "").trim()).filter(Boolean).join(", ");
}
