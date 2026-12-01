// Editable deal line items (server component — pure server-action forms).
// A single CSS grid drives the header, every item row and the add row off the
// same column template, so everything stays aligned. Price/Amount show as GBP;
// Save/Delete are icon buttons (the house RowIconAction). Editing recomputes the
// revenue dashboard + deal amount on save. Convention: name a recurring item
// "Year N …" and set a Term to roll it into ARR; a blank Term makes it a one-off.

import type { DealLineItem } from "@/lib/hubspot/repo";
import { RowIconAction } from "@/components/RowIconAction";
import { addDealLineItem, updateDealLineItem, deleteDealLineItem } from "./lineItemActions";

// Shared column template: Item · Qty · Price · Amount · Term · actions.
const GRID = "grid grid-cols-[minmax(140px,1fr)_3.25rem_6.75rem_6.75rem_3.75rem_auto] items-center gap-2";
const inp = "w-full rounded border border-neutral-300 px-2 py-1 text-sm focus:border-blue-400 focus:outline-none";

// A money input with a leading £ adornment. The value stays a raw number; the
// action parser strips any £/commas, so this is purely presentational.
function Money({ name, defaultValue, placeholder, label }: { name: string; defaultValue?: string; placeholder?: string; label: string }) {
  return (
    <div className="relative">
      <span className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-xs text-neutral-400">£</span>
      <input name={name} defaultValue={defaultValue} placeholder={placeholder} inputMode="decimal" aria-label={label} className={`${inp} pl-4 text-right tabular-nums`} />
    </div>
  );
}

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
        <div className="min-w-[600px]">
          {/* column header — same grid, left-aligned to the box */}
          <div className={`${GRID} px-0 pb-1 text-[11px] font-medium uppercase tracking-wide text-neutral-400`}>
            <span>Item</span>
            <span className="text-center">Qty</span>
            <span className="text-right">Price/mo</span>
            <span className="text-right">Amount/mo</span>
            <span className="text-center">Term</span>
            <span />
          </div>

          <div className="divide-y divide-neutral-100">
            {items.length === 0 && (
              <p className="py-3 text-sm text-neutral-500">No line items yet — add the first below.</p>
            )}

            {items.map((li) => (
              // One form per row: Save submits it (form action); Delete submits the
              // same row via its own formAction. Both carry the hidden id + deal_id.
              <form key={li.id} action={updateDealLineItem} className={`${GRID} py-1.5`}>
                <input type="hidden" name="id" value={li.id} />
                <input type="hidden" name="deal_id" value={dealId} />
                <input name="name" defaultValue={li.name ?? ""} placeholder="Item" className={inp} aria-label="Item name" />
                <input name="quantity" defaultValue={li.quantity ?? ""} inputMode="decimal" className={`${inp} text-center`} aria-label="Quantity" />
                <Money name="price" defaultValue={li.price?.toString() ?? ""} label="Price per month" />
                <Money name="amount" defaultValue={li.amount?.toString() ?? ""} label="Amount per month" />
                <input name="term" defaultValue={li.term ?? ""} placeholder="—" className={`${inp} text-center`} aria-label="Term" />
                <div className="flex items-center justify-end gap-1">
                  <RowIconAction kind="save" title="Save line item" />
                  <RowIconAction kind="delete" formAction={deleteDealLineItem} confirmMessage="Delete this line item?" title="Delete line item" />
                </div>
              </form>
            ))}
          </div>

          {/* add row — same grid so it lines up with the table above */}
          <form action={addDealLineItem} className={`${GRID} mt-2 rounded-md border border-dashed border-neutral-300 bg-neutral-50/60 px-2 py-1.5`}>
            <input type="hidden" name="deal_id" value={dealId} />
            <input name="name" placeholder="New item (e.g. Year 1 — Platform)" className={inp} aria-label="New item name" />
            <input name="quantity" inputMode="decimal" placeholder="1" className={`${inp} text-center`} aria-label="Quantity" />
            <Money name="price" placeholder="0" label="Price per month" />
            <Money name="amount" placeholder="0" label="Amount per month" />
            <input name="term" placeholder="—" className={`${inp} text-center`} aria-label="Term" />
            <div className="flex items-center justify-end">
              <RowIconAction kind="add" title="Add line item" />
            </div>
          </form>
        </div>
      </div>
    </section>
  );
}
