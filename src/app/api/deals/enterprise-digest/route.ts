// Read-only JSON digest of the open Enterprise Sales Pipeline, with veepveep's
// enhanced notes (stored MEDDICC appraisals) + company/contacts/commercials/
// activity. Built for an external agent (Grok) to review deals and propose
// re-engage / keep-warm routes. PRIVATE CRM data — guarded by DEALS_API_KEY
// (Authorization: Bearer <key>, or ?token=<key>). Never open: if the key isn't
// configured the endpoint refuses rather than exposing data.
//
//   GET /api/deals/enterprise-digest            → open Enterprise deals (no notes)
//   GET /api/deals/enterprise-digest?notes=1    → also include recent HubSpot notes
//   GET /api/deals/enterprise-digest?limit=50   → cap the number of deals

import { serviceClient } from "@/lib/db/client";
import { buildEnterpriseDigest } from "@/lib/deals/enterpriseDigest";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(req: Request) {
  const key = process.env.DEALS_API_KEY;
  if (!key) return Response.json({ error: "DEALS_API_KEY not configured" }, { status: 503 });
  const url = new URL(req.url);
  const ok = req.headers.get("authorization") === `Bearer ${key}` || url.searchParams.get("token") === key;
  if (!ok) return new Response("unauthorized", { status: 401 });

  const notes = ["1", "true"].includes(url.searchParams.get("notes") ?? "");
  const limitRaw = Number(url.searchParams.get("limit"));
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined;
  try {
    const digest = await buildEnterpriseDigest(serviceClient(), { notes, limit });
    return Response.json(digest, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return Response.json({ error: (e as Error)?.message ?? String(e) }, { status: 500 });
  }
}
