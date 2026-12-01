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

/** How many local line items each of the given deals has (deal → count). Powers
 *  the Deals board's "Priced" signal: on HubSpot Starter there are no HubSpot
 *  line items, so pricing lives entirely in deal_line_items. Defensive: returns
 *  an empty map on any error. One query, tallied in memory (deal pages are ≤100).*/
export async function lineItemCountsByDeal(db: DB, dealIds: string[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const ids = dealIds.filter(Boolean);
  if (!ids.length) return counts;
  try {
    const { data, error } = await db
      .from("deal_line_items")
      .select("hubspot_deal_id")
      .in("hubspot_deal_id", ids);
    if (error) return counts;
    for (const r of ((data as { hubspot_deal_id: string }[] | null) ?? [])) {
      counts.set(r.hubspot_deal_id, (counts.get(r.hubspot_deal_id) ?? 0) + 1);
    }
  } catch {
    /* table missing / read error → empty map */
  }
  return counts;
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
