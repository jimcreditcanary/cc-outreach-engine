// GET /api/billing/pricing/{item_type} — the current effective pricing table +
// bands for an item type. Internal; CRON_SECRET bearer. See /docs/billing-api.md.

import { serviceClient } from "@/lib/db/client";
import { currentPricingByItemType, listBands } from "@/lib/billing/repo";
import { isItemType } from "@/lib/billing/catalogue";
import { requireSecret } from "@/lib/auth/requireSecret";

export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ itemType: string }> }): Promise<Response> {
  const denied = requireSecret(req, "CRON_SECRET", { format: "json" });
  if (denied) return denied;

  const { itemType } = await params;
  if (!isItemType(itemType)) return Response.json({ ok: false, error: "unknown item_type" }, { status: 404 });

  const db = serviceClient();
  const table = (await currentPricingByItemType(db)).get(itemType);
  if (!table) return Response.json({ ok: false, error: "no effective pricing table" }, { status: 404 });
  const bands = await listBands(db, table.id);
  return Response.json({ ok: true, item_type: itemType, table, bands });
}
