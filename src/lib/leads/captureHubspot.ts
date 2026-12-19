// Lead capture against HubSpot (P3) — the HubSpot-backed twin of captureLead.
// Same contract (LeadInput → LeadResult) so the /api/leads route and /enquire
// form branch to it when CRM_BACKEND=hubspot, with the Supabase captureLead as
// the fallback until cutover.
//
// Writes that go to HubSpot: contact (matched by email, never duplicated;
// assigned to Jim Fell), its company association, and a Note timeline entry.
// Writes that stay in Supabase (operational): the /alerts triage row. The
// owner notification still goes via Postmark. The alert can't FK to a HubSpot
// id, so it carries the HubSpot record URL in `link` and leaves the id columns
// null.

import { serviceClient } from "../db/client";
import { sendTransactional } from "../send/postmark";
import { resolveInboundOwner, eventMessage, leadNotificationEmail, splitLeadName, type LeadInput, type LeadResult } from "./capture";
import { recordUrl, HubSpotError } from "../hubspot/client";
import { hubspotRepo, findContactByEmail, findCompanyByName, createCompany, addContactNote } from "../hubspot/repo";
import { enqueueInboundFollowup } from "../mailer/inbound";
import { startLeadInvite, inviteEnabled } from "./invite";
import type { ContactWrite } from "../crm/types";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** All captured leads are assigned to Jim Fell (HubSpot owner 86510668),
 *  overridable via env for other workspaces. */
const LEAD_OWNER_ID = process.env.HUBSPOT_LEAD_OWNER_ID ?? "86510668";

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
}

/**
 * HubSpot validates email addresses more strictly than `EMAIL_RE`, so an address can
 * pass our check and still be rejected on contact create with
 * `400 … "error":"INVALID_EMAIL"`. That is the submitter's problem, not an outage.
 */
export function isInvalidEmailError(e: unknown): boolean {
  if (!(e instanceof HubSpotError) || e.status !== 400) return false;
  if (e.message.includes("INVALID_EMAIL")) return true;
  try {
    return JSON.stringify(e.body ?? "").includes("INVALID_EMAIL");
  } catch {
    return false;
  }
}

export async function captureLeadHubspot(input: LeadInput): Promise<LeadResult> {
  const email = (input.email ?? "").trim().toLowerCase();
  const name = (input.name ?? "").trim().slice(0, 120) || email.split("@")[0] || email;
  const company = (input.company ?? "").trim().slice(0, 120) || null;
  if (!EMAIL_RE.test(email)) return { ok: false, error: "A valid email is required." };

  const db = serviceClient();
  const { ownerId, notifyEmail, bookingSlug } = await resolveInboundOwner(db);

  // ── Contact: match by email, never duplicate ──────────────────────
  const existing = await findContactByEmail(email);

  // ── Company: existing link → name match → create (if allowed) ─────
  let companyId: string | null = existing?.company_id ?? null;
  if (!companyId && company) {
    const found = await findCompanyByName(company);
    companyId = found?.id ?? null;
    if (!companyId && input.createCompany) {
      companyId = (await createCompany({ name: company, owner_id: LEAD_OWNER_ID })).id;
    }
  }

  let contactId: string;
  let createdContact = false;
  let isNewLead = false;

  if (existing) {
    contactId = existing.id;
    // Assign to Jim; link the company and stamp provenance without clobbering.
    const patch: ContactWrite = { owner_id: LEAD_OWNER_ID };
    if (companyId && !existing.company_id) patch.company_id = companyId;
    if (input.source && !existing.lead_source) patch.lead_source = input.source;
    if (input.mobile?.trim()) patch.mobile = input.mobile.trim();
    await hubspotRepo.updateContact(contactId, patch);
  } else {
    let created;
    try {
      created = await hubspotRepo.createContact({
        full_name: name,
        email,
        job_title: input.job_title?.trim() || null,
        mobile: input.mobile?.trim() || null,
        is_new: true,
        lead_source: input.source ?? input.kind,
        company_id: companyId,
        owner_id: LEAD_OWNER_ID,
      });
    } catch (e) {
      // Same answer as our own EMAIL_RE check, so the route returns 422, not 500.
      if (isInvalidEmailError(e)) {
        console.warn("lead capture: HubSpot rejected the contact email as invalid");
        return { ok: false, error: "A valid email is required." };
      }
      throw e;
    }
    contactId = created.id;
    createdContact = true;
    isNewLead = true;
  }

  const contactUrl = recordUrl("contacts", contactId);

  // ── Timeline Note (best-effort — needs notes write scope) ─────────
  await addContactNote(contactId, eventMessage(input));

  // ── Alert for triage — ONE per contact + source + day. A website form that
  //    double-fires (or a download that also posts a generic "lead") then
  //    produces a single alert + a single owner email, not a burst of four. ──
  const today = new Date().toISOString().slice(0, 10);
  const dedupKey = `hs:${contactId}:${slugify(input.asset || input.source || input.kind)}:${today}`;
  const alertTitle =
    input.kind === "download"
      ? `Whitepaper download: ${name}${company ? ` — ${company}` : ""}${existing ? " (existing contact)" : ""}`
      : input.kind === "enquiry"
        ? `Inbound enquiry: ${name}${company ? ` — ${company}` : ""}${existing ? " (existing contact)" : ""}`
        : `New lead: ${name}${company ? ` — ${company}` : ""}${existing ? " (existing contact)" : ""}`;
  const { data: alertRows, error: alertErr } = await db
    .from("alerts")
    .upsert(
      {
        contact_id: null,
        organisation_id: null,
        owner_id: ownerId,
        kind: input.kind === "enquiry" ? "inbound" : "lead",
        title: alertTitle,
        summary: (input.asset ? `${input.asset}. ` : "") + (input.message?.trim() ?? ""),
        link: contactUrl,
        source: input.source ?? input.kind,
        dedup_key: dedupKey,
      },
      { onConflict: "dedup_key", ignoreDuplicates: true },
    )
    .select("id");
  if (alertErr) console.error("lead alert:", alertErr.message);
  // No inserted row ⇒ we've already alerted for this contact+source today, so
  // suppress the repeat email + follow-up. An error means we can't tell, so we
  // fall through and still notify (never silently drop a genuine lead).
  const duplicate = !alertErr && (alertRows?.length ?? 0) === 0;

  // ── Notify the owner (Postmark) — "New Lead Alert" field table ─────
  if (input.notify !== false && !duplicate) {
    const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? "https://www.veepveep.co.uk";
    const [firstName, lastName] = splitLeadName(name);
    const { subject, textBody, htmlBody } = leadNotificationEmail({
      firstName,
      lastName,
      email,
      mobile: input.mobile?.trim() || null,
      jobTitle: input.job_title?.trim() || null,
      company,
      itemSource: input.asset?.trim() || input.source?.trim() || null,
      hubspotUrl: contactUrl,
      veepUrl: `${appUrl}/contacts/${contactId}`,
    });
    await sendTransactional({ to: notifyEmail, subject, textBody, htmlBody, ownerId, tag: `lead-${input.kind}` }).catch(() => {});
  }

  // Follow-up on a genuine (non-duplicate) lead. Once the instant lead-invite is
  // live (LEAD_INVITE_ENABLED), it replaces the auto-drafted inbound follow-up:
  // the lead gets one automatic call-invite + sandbox option, instead of a draft
  // landing in the review queue. Until then, keep the legacy auto-draft so there's
  // no gap. The swap is atomic on the flag.
  if (!duplicate) {
    if (inviteEnabled()) {
      await startLeadInvite(db, {
        email,
        name,
        company,
        hsContactId: contactId,
        ownerId,
        source: input.source ?? input.kind,
        asset: input.asset ?? null,
      });
    } else {
      await enqueueInboundFollowup(db, {
        hsContactId: contactId,
        kind: input.kind === "enquiry" ? "enquiry" : "download",
        asset: input.asset ?? null,
        page: input.url ?? null,
        ownerId,
      });
    }
  }

  return {
    ok: true,
    contact_id: contactId,
    organisation_id: companyId,
    created_contact: createdContact,
    is_new_lead: isNewLead,
    booking_slug: bookingSlug,
  };
}
