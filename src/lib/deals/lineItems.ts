// veepveep-native deal line items (table deal_line_items, migration 081).
// Returns the same DealLineItem shape the HubSpot reader does, so the deal page
// and revenueFromLineItems work unchanged whether items come from HubSpot (old,
// pre-cutover) or the local store (new account / Starter has no line items).

import type { serviceClient } from "@/lib/db/client";
import type { DealLineItem } from "@/lib/hubspot/repo";

type DB = ReturnType<typeof serviceClient>;

interface LocalLineItemRow {
  id: string; name: string | null; sku: string | null;
  quantity: number | null; price: number | null; amount: number | null; term: string | null;
}

/** Local line items for a deal, in sort order. Defensive: returns [] if the
 *  table isn't there yet (pre-migration) or on any read error, so the deal page
 *  degrades to the HubSpot source instead of throwing. */
export async function getLocalDealLineItems(db: DB, dealId: string): Promise<DealLineItem[]> {
  try {
    const { data, error } = await db
      .from("deal_line_items")
      .select("id,name,sku,quantity,price,amount,term")
      .eq("hubspot_deal_id", dealId)
      .order("sort_order", { ascending: true });
    if (error) return [];
    return ((data as LocalLineItemRow[] | null) ?? []).map((r) => ({
      id: r.id, name: r.name, sku: r.sku, quantity: r.quantity,
      price: r.price, amount: r.amount, term: r.term, properties: {},
    }));
  } catch {
    return [];
  }
}
