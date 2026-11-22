// Double opt-in for the developer-docs lead form (migration 079). A submission
// creates a PENDING request and emails a choice: book a meeting, or "just see
// the docs" (a token page where they describe their use case). Only the docs
// path writes the CRM lead — so a bot with a fake email never becomes a lead.

import crypto from "node:crypto";
import type { serviceClient } from "../db/client";
import { resolveInboundOwner } from "./capture";
import { captureLeadHubspot } from "./captureHubspot";
import { sendTransactional } from "../send/postmark";

type DB = ReturnType<typeof serviceClient>;

const TTL_DAYS = 7;
const BOOKING_URL = process.env.LEAD_BOOKING_URL ?? "https://www.creditcanary.co.uk/demo";
function appUrl(): string {
  return process.env.NEXT_PUBLIC_APP_URL ?? "https://www.veepveep.co.uk";
}

export interface PendingRow {
  token: string; email: string; company: string | null; status: string; expires_at: string;
}

/** Create a pending request + return its token. No CRM lead is written yet. */
export async function createPendingRequest(
  db: DB, input: { email: string; company?: string | null; clientIp?: string | null },
): Promise<string> {
  const token = crypto.randomBytes(24).toString("base64url");
  const expires = new Date(Date.now() + TTL_DAYS * 86_400_000).toISOString();
  const { error } = await db.from("pending_lead_requests").insert({
    token, email: input.email.trim().toLowerCase(), company: input.company?.trim() || null,
    client_ip: input.clientIp ?? null, status: "pending", expires_at: expires,
  });
  if (error) throw new Error(`pending_lead_requests insert: ${error.message}`);
  return token;
}

/** The live (pending, unexpired) request for a token, else null. */
export async function getPendingByToken(db: DB, token: string): Promise<PendingRow | null> {
  const { data } = await db
    .from("pending_lead_requests")
    .select("token, email, company, status, expires_at")
    .eq("token", token).maybeSingle();
  const row = data as PendingRow | null;
  if (!row || row.status !== "pending" || new Date(row.expires_at).getTime() < Date.now()) return null;
  return row;
}

/** Complete the docs path: record the use case, write the CRM lead (assigned to
 *  the lead owner), and mark the request completed. Idempotent-ish: a completed
 *  or expired token returns {ok:false}. */
export async function completePendingRequest(
  db: DB, token: string, useCase: string,
): Promise<{ ok: boolean; error?: string }> {
  const row = await getPendingByToken(db, token);
  if (!row) return { ok: false, error: "This link has expired or has already been used." };
  const detail = useCase.trim().slice(0, 2000);

  const lead = await captureLeadHubspot({
    email: row.email,
    company: row.company,
    source: "developer-docs",
    asset: "Developer Documentation",
    kind: "enquiry",
    message: detail ? `Developer docs request — use case: ${detail}` : "Developer docs request",
    url: `${appUrl()}/lead/${token}`,
    createCompany: true,
    notify: true,
  });
  if (!lead.ok) return { ok: false, error: lead.error ?? "Could not record your request." };

  await db.from("pending_lead_requests")
    .update({ status: "completed", use_case: detail, completed_at: new Date().toISOString() })
    .eq("token", token).eq("status", "pending");
  return { ok: true };
}

/** Email the person the two-way choice. Sent via the lead owner's verified
 *  sender identity (deliverability). Never throws. */
export async function sendLeadChoiceEmail(
  db: DB, input: { email: string; company?: string | null; token: string },
): Promise<void> {
  const { ownerId } = await resolveInboundOwner(db);
  const docsUrl = `${appUrl()}/lead/${input.token}`;
  const lines = [
    "Thanks for your interest in the Credit Canary developer documentation and API.",
    "To point you to the right place, how would you like to continue?",
  ];
  const text = [
    "Thanks for your interest in the Credit Canary developer documentation and API.",
    "", "How would you like to continue?", "",
    `• Book a meeting: ${BOOKING_URL}`,
    `• Just see the docs (tell us what you're building): ${docsUrl}`,
    "", "This link is valid for 7 days.", "",
    "Credit Canary Limited · hello@creditcanary.co.uk",
  ].join("\n");
  const btn = (href: string, label: string, primary: boolean) =>
    `<td style="padding:0 6px;"><a href="${href}" style="display:inline-block;padding:13px 24px;border-radius:11px;font-size:15px;font-weight:700;text-decoration:none;${primary ? "background:#FFD600;color:#0B0F1A;" : "background:#ffffff;color:#003566;border:1px solid #e2e8f0;"}">${label}</a></td>`;
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0B0F1A;">
<span style="display:none!important;visibility:hidden;opacity:0;height:0;width:0;">Book a meeting, or tell us what you're building.</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;"><tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#fff;border:1px solid #e2e8f0;border-radius:16px;overflow:hidden;">
<tr><td style="padding:26px 32px 0;"><div style="font-size:15px;font-weight:800;color:#003566;">Credit Canary</div></td></tr>
<tr><td style="padding:24px 32px 0;"><h1 style="margin:0 0 12px;font-size:22px;line-height:30px;font-weight:700;color:#0B0F1A;">How would you like to continue?</h1>
${lines.map((l) => `<p style="margin:0 0 14px;font-size:16px;line-height:24px;color:#33475b;">${l}</p>`).join("")}</td></tr>
<tr><td style="padding:12px 32px 4px;"><table role="presentation" cellpadding="0" cellspacing="0"><tr>${btn(BOOKING_URL, "Book a meeting", true)}${btn(docsUrl, "Just see the docs", false)}</tr></table></td></tr>
<tr><td style="padding:16px 32px 28px;"><p style="margin:0;font-size:13px;line-height:20px;color:#6f8093;">&ldquo;Just see the docs&rdquo; asks one quick question so we can send the right APIs. This link is valid for 7 days.</p></td></tr>
<tr><td style="padding:20px 32px;background:#f8fafc;border-top:1px solid #e2e8f0;"><p style="margin:0;font-size:12px;line-height:18px;color:#6f8093;">Credit Canary Limited. Registered in England &amp; Wales, company no. 14117508.</p></td></tr>
</table></td></tr></table></body></html>`;

  await sendTransactional({
    to: input.email, subject: "Your Credit Canary API request — one quick step",
    htmlBody: html, textBody: text, ownerId, tag: "lead-choice",
  }).catch((e) => console.error("lead-choice email failed:", (e as Error)?.message ?? e));
}
