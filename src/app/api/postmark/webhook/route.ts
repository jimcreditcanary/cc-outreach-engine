// Postmark outbound webhook (build brief §9): clicks, bounces, complaints,
// unsubscribes. Opens are acknowledged but never acted on (§6 — Apple/Gmail
// prefetch makes them noise). One Postmark event per POST, keyed by RecordType.

import { serviceClient } from "@/lib/db/client";
import { requirePostmarkSecret } from "@/lib/webhooks/guard";
import { addSuppression } from "@/lib/suppress";
import { createContactTask } from "@/lib/hubspot/repo";
import { resolveHubspotOwner } from "@/lib/hubspot/owner";

type DB = ReturnType<typeof serviceClient>;

async function contactByEmail(db: DB, email?: string) {
  if (!email) return null;
  const { data } = await db
    .from("contacts")
    .select("id, organisation_id")
    .ilike("email", email)
    .maybeSingle();
  return data ?? null;
}

async function sendByMessageId(db: DB, messageId?: string) {
  if (!messageId) return null;
  const { data } = await db
    .from("sends")
    .select("id, contact_id")
    .eq("postmark_message_id", messageId)
    .maybeSingle();
  return data ?? null;
}

/** HubSpot mailer send (hs_sends) by Postmark message id. */
async function hsSendByMessageId(db: DB, messageId?: string) {
  if (!messageId) return null;
  const { data } = await db
    .from("hs_sends")
    .select("id, hs_contact_id, clicked, subject, campaign, owner_id")
    .eq("postmark_message_id", messageId)
    .maybeSingle();
  return data ?? null;
}

/** Find the contact a newsletter went to via the email_sent event. Newsletter
 *  sends don't live in `sends` (that's outreach only) — they only leave a
 *  trail in `events`. The earlier email_sent row carries the message_id +
 *  the contact_id, so newsletter analytics can join through that. */
async function newsletterSendByMessageId(db: DB, messageId?: string) {
  if (!messageId) return null;
  const { data } = await db
    .from("events")
    .select("contact_id, organisation_id, payload")
    .eq("type", "email_sent")
    .eq("source", "newsletter")
    .eq("payload->>postmark_message_id", messageId)
    .maybeSingle();
  return data ?? null;
}

export async function POST(req: Request) {
  const denied = requirePostmarkSecret(req);
  if (denied) return denied;

  const body = await req.json().catch(() => null);
  if (!body) return new Response("bad request", { status: 400 });

  const db = serviceClient();
  const type = body.RecordType as string;
  const messageId = body.MessageID as string | undefined;
  const email = (body.Email ?? body.Recipient) as string | undefined;

  switch (type) {
    case "Click": {
      const send = await sendByMessageId(db, messageId);
      if (send) {
        await db.from("sends").update({ clicked: true }).eq("id", send.id);
        await db.from("events").insert({
          contact_id: send.contact_id,
          type: "click",
          source: "postmark",
          payload: { message_id: messageId, url: body.OriginalLink ?? null },
        });
        break;
      }
      // HubSpot mailer click — record it, and on the FIRST click create a
      // high-intent follow-up task for the rep (the "pounce on intent" loop).
      const hs = await hsSendByMessageId(db, messageId) as { id: string; hs_contact_id: string; clicked: boolean; subject: string | null; campaign: string | null; owner_id: string | null } | null;
      if (hs) {
        if (!hs.clicked) {
          await db.from("hs_sends").update({ clicked: true }).eq("id", hs.id);
          const ownerId = await resolveHubspotOwner(db, hs.owner_id);
          await createContactTask(hs.hs_contact_id, {
            subject: `🔥 Engaged: clicked “${hs.subject ?? "outreach"}”`,
            body: `${email ?? "This contact"} clicked the link in the outreach email${hs.campaign ? ` (${hs.campaign})` : ""}. Warm — follow up while it's live.`,
            ownerId,
          });
        }
      } else {
        // Maybe it's a newsletter click — log it against the right contact
        // and tag the newsletter_id so /newsletter/[id] can aggregate.
        const nl = await newsletterSendByMessageId(db, messageId);
        if (nl) {
          const payload = nl.payload as { newsletter_id?: string } | null;
          await db.from("events").insert({
            contact_id: nl.contact_id,
            organisation_id: nl.organisation_id,
            type: "click",
            source: "newsletter",
            payload: { message_id: messageId, url: body.OriginalLink ?? null, newsletter_id: payload?.newsletter_id ?? null },
          });
        }
      }
      break;
    }
    case "Open": {
      // We don't track opens for cold outreach (§6 — prefetch noise), but
      // newsletter opens are still useful as a relative metric. Log only
      // when the message_id maps to a newsletter send.
      const nl = await newsletterSendByMessageId(db, messageId);
      if (nl) {
        const payload = nl.payload as { newsletter_id?: string } | null;
        await db.from("events").insert({
          contact_id: nl.contact_id,
          organisation_id: nl.organisation_id,
          type: "open",
          source: "newsletter",
          payload: { message_id: messageId, newsletter_id: payload?.newsletter_id ?? null },
        });
      }
      break;
    }
    case "Bounce": {
      const contact = await contactByEmail(db, email);
      const hard = String(body.Type ?? "").toLowerCase().includes("hard") || body.TypeCode === 1;
      if (contact) {
        await db.from("contacts").update({ email_status: "bounced" }).eq("id", contact.id);
        await db.from("events").insert({
          contact_id: contact.id,
          organisation_id: contact.organisation_id,
          type: "bounce",
          source: "postmark",
          payload: { message_id: messageId, type: body.Type ?? null },
        });
      }
      if (hard && email) {
        await addSuppression(db, { email, reason: "hard_bounce", contact_id: contact?.id ?? null, note: body.Type ?? null });
      }
      // HubSpot mailer: flag the bounced send (suppression above already
      // protects future sends to this address, from either mailer).
      if (messageId) await db.from("hs_sends").update({ bounced: true }).eq("postmark_message_id", messageId);
      break;
    }
    case "SpamComplaint": {
      const contact = await contactByEmail(db, email);
      await db.from("events").insert({
        contact_id: contact?.id ?? null,
        organisation_id: contact?.organisation_id ?? null,
        type: "complaint",
        source: "postmark",
        payload: { message_id: messageId },
      });
      if (email) {
        await addSuppression(db, { email, reason: "complaint", contact_id: contact?.id ?? null });
      }
      break;
    }
    case "SubscriptionChange": {
      if (body.SuppressSending && email) {
        const contact = await contactByEmail(db, email);
        await addSuppression(db, { email, reason: "unsubscribe", contact_id: contact?.id ?? null });
      }
      break;
    }
    // "Delivery", others — acknowledge, do nothing.
  }

  return Response.json({ ok: true });
}
