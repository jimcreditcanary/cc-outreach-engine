// Editable deal line items (server component — pure server-action forms).
// One tidy row per item: aligned columns, single line, horizontal scroll on
// narrow screens. Editing recomputes the revenue dashboard on save. Convention:
// name a recurring item "Year N …" and set a Term to roll it into ARR; a blank
// Term makes it a one-off fee.

import type { DealLineItem } from "@/lib/hubspot/repo";
import { PendingButton } from "@/components/PendingButton";
import { ConfirmSubmit } from "@/components/ConfirmSubmit";
import { addDealLineItem, updateDealLineItem, deleteDealLineItem } from "./lineItemActions";

const inp = "rounded border border-neutral-300 px-2 py-1 text-sm focus:border-blue-400 focus:outline-none";
const COL = { name: "flex-1 min-w-[150px]", qty: "w-12 shrink-0", money: "w-24 shrink-0", term: "w-16 shrink-0" };

export function LineItemsEditor({ dealId, items }: { dealId: string; items: DealLineItem[] }) {
  return (
    <section className="rounded-lg border border-neutral-200 bg-white p-4">
      <div className="mb-1 flex items-center justify-between">
        <h3 className="text-sm font-semibold text-neutral-700">Line items</h3>
        <span className="text-xs text-neutral-400">editable · drives the revenue model</span>
      </div>
      <p className="mb-3 text-xs text-neutral-400">
        Amounts are monthly. Name a recurring line <span className="font-medium">“Year N …”</span> and set a Term (e.g. 12) to roll it into ARR; leave Term blank for a one-off fee.
      </p>

      <div className="overflow-x-auto">
        <div className="min-w-[640px]">
          {/* column header */}
          <div className="mb-1 flex items-center gap-2 px-1 text-[11px] font-medium uppercase tracking-wide text-neutral-400">
            <span className={COL.name}>Item</span>
            <span className={`${COL.qty} text-center`}>Qty</span>
            <span className={COL.money}>Price/mo</span>
            <span className={COL.money}>Amount/mo</span>
            <span className={COL.term}>Term</span>
            <span className="w-[132px] shrink-0" />
          </div>

          <div className="divide-y divide-neutral-100">
            {items.length === 0 && (
              <p className="py-3 text-sm text-neutral-500">No line items yet — add the first below.</p>
            )}

            {items.map((li) => (
              <div key={li.id} className="flex items-center gap-2 py-1.5">
                <form action={updateDealLineItem} className="flex flex-1 items-center gap-2">
                  <input type="hidden" name="id" value={li.id} />
                  <input type="hidden" name="deal_id" value={dealId} />
                  <input name="name" defaultValue={li.name ?? ""} placeholder="Item" className={`${inp} ${COL.name}`} aria-label="Item name" />
                  <input name="quantity" defaultValue={li.quantity ?? ""} inputMode="decimal" className={`${inp} ${COL.qty} text-center`} aria-label="Quantity" />
                  <input name="price" defaultValue={li.price ?? ""} inputMode="decimal" className={`${inp} ${COL.money}`} aria-label="Price per month" />
                  <input name="amount" defaultValue={li.amount ?? ""} inputMode="decimal" className={`${inp} ${COL.money}`} aria-label="Amount per month" />
                  <input name="term" defaultValue={li.term ?? ""} placeholder="—" className={`${inp} ${COL.term}`} aria-label="Term" />
                  <PendingButton className="w-16 shrink-0 rounded border border-neutral-300 bg-white px-2 py-1 text-xs font-medium text-neutral-700 hover:bg-neutral-50">Save</PendingButton>
                </form>
                <form action={deleteDealLineItem}>
                  <input type="hidden" name="id" value={li.id} />
                  <input type="hidden" name="deal_id" value={dealId} />
                  <ConfirmSubmit message="Delete this line item?" className="w-12 shrink-0 rounded border border-red-200 bg-white px-2 py-1 text-xs font-medium text-red-600 hover:bg-red-50">Del</ConfirmSubmit>
                </form>
              </div>
            ))}
          </div>

          {/* add row */}
          <form action={addDealLineItem} className="mt-2 flex items-center gap-2 rounded-md border border-dashed border-neutral-300 bg-neutral-50/50 p-1.5">
            <input type="hidden" name="deal_id" value={dealId} />
            <input name="name" placeholder="New item (e.g. Year 1 — Platform)" className={`${inp} ${COL.name}`} aria-label="New item name" />
            <input name="quantity" inputMode="decimal" placeholder="1" className={`${inp} ${COL.qty} text-center`} aria-label="Quantity" />
            <input name="price" inputMode="decimal" placeholder="0" className={`${inp} ${COL.money}`} aria-label="Price per month" />
            <input name="amount" inputMode="decimal" placeholder="0" className={`${inp} ${COL.money}`} aria-label="Amount per month" />
            <input name="term" placeholder="—" className={`${inp} ${COL.term}`} aria-label="Term" />
            <PendingButton className="w-[88px] shrink-0 rounded border border-blue-200 bg-blue-50 px-2 py-1 text-xs font-medium text-blue-700 hover:bg-blue-100">+ Add</PendingButton>
          </form>
        </div>
      </div>
    </section>
  );
}
