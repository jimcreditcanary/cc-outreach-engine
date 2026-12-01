// HubSpot-backed deals board (Phase 4). A kanban of one pipeline's stages, with
// a pipeline switcher. Cards open the Work-Deal page (/hot/[id]). Hot's "due for
// a touch" rule (no contact in ≥14 days) is folded in as a card highlight, so
// the separate Hot radar is retired. Read-only from HubSpot.

import Link from "next/link";
import { getCrm } from "@/lib/crm";
import { dealPipelines, enrichDealActivity } from "@/lib/hubspot/repo";
import { listOwners, ownerOptions } from "@/lib/hubspot/owners";
import { serviceClient } from "@/lib/db/client";
import { lineItemCountsByDeal } from "@/lib/deals/lineItems";
import { DealOwnerFilter } from "./DealOwnerFilter";
import { refreshDealsAction } from "./boardActions";
import { PendingButton } from "@/components/PendingButton";
import { fmtDate } from "@/lib/format/datetime";

const DUE_DAYS = 14; // the "engage every 2 weeks" rule, inherited from Hot

function money(amount: number | null, currency: string | null): string {
  if (amount == null) return "—";
  try {
    return new Intl.NumberFormat("en-GB", { style: "currency", currency: currency || "GBP", maximumFractionDigits: 0 }).format(amount);
  } catch {
    return `${currency ?? ""} ${amount.toLocaleString()}`.trim();
  }
}
function daysSince(iso: string | null): number | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? null : Math.max(0, Math.floor((Date.now() - t) / 86_400_000));
}

// One lead-health signal line on a card: a coloured dot + label + value.
type Tone = "good" | "warn" | "bad" | "idle";
const DOT: Record<Tone, string> = {
  good: "bg-emerald-500",
  warn: "bg-amber-500",
  bad: "bg-red-500",
  idle: "bg-neutral-300",
};
function Signal({ label, value, tone, title }: { label: string; value: string; tone: Tone; title?: string }) {
  return (
    <div className="flex items-center justify-between gap-2" title={title}>
      <span className="text-neutral-400">{label}</span>
      <span className="inline-flex items-center gap-1.5 text-neutral-700">
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${DOT[tone]}`} />
        <span className="max-w-[9rem] truncate text-right">{value}</span>
      </span>
    </div>
  );
}

export async function HubspotDealsBoard({ pipelineId, q, ownerId }: { pipelineId?: string; q?: string; ownerId?: string }) {
  const pipelines = await dealPipelines();
  if (!pipelines.length) {
    return (
      <main className="px-4 py-6 md:px-8">
        <h1 className="text-xl font-semibold">Deals</h1>
        <p className="mt-4 rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">No HubSpot deal pipelines found. Set <code>HUBSPOT_TOKEN</code>.</p>
      </main>
    );
  }
  const selected = pipelines.find((p) => p.id === pipelineId) ?? pipelines[0]!;
  // A work board of live deals — show open stages only (closed-won/lost would
  // otherwise dominate the row budget). Stalest first within each column.
  const openStages = selected.stages.filter((s) => !s.isClosed);
  const stageIds = openStages.map((s) => s.id);

  const [page, owners] = await Promise.all([
    getCrm().listDeals({ q, stages: stageIds, ownerId, limit: 100, sort: { col: "last_contacted", dir: "asc" } }),
    listOwners(),
  ]);
  const ownerPickList = ownerOptions(owners).map((o) => ({ id: o.id, name: o.name }));

  // Card signals that look wider than the deal itself:
  //  • Next Meeting / Last Contacted — across the deal, its company AND all its
  //    associated contacts (a meeting booked with a contact still counts).
  //  • Priced — whether the deal has veepveep-native line items (HubSpot Starter
  //    has no line-item object, so the HubSpot rollup is always 0).
  const [activity, lineCounts] = await Promise.all([
    enrichDealActivity(page.records),
    lineItemCountsByDeal(serviceClient(), page.records.map((d) => d.id)),
  ]);

  // Group the page's deals by stage label (labels are unique within a pipeline).
  const byStage = new Map<string, typeof page.records>();
  for (const d of page.records) {
    const key = d.stage ?? "—";
    (byStage.get(key) ?? byStage.set(key, []).get(key)!).push(d);
  }

  return (
    <main className="px-4 py-6 md:px-8">
      <header className="mb-3 flex flex-wrap items-baseline justify-between gap-3 border-b border-neutral-200 pb-3">
        <div className="flex items-baseline gap-2">
          <h1 className="text-xl font-semibold">Deals</h1>
          <span className="rounded bg-orange-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-orange-700" title="Live from HubSpot (read-only)">HubSpot</span>
        </div>
        <span className="text-sm text-neutral-500">{page.records.length}{page.after ? "+ (first 100)" : ""} deal{page.records.length === 1 ? "" : "s"}</span>
      </header>

      {/* Pipeline switcher + search */}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {pipelines.map((p) => (
          <Link
            key={p.id}
            href={`/deals?pipeline=${p.id}${q ? `&q=${encodeURIComponent(q)}` : ""}${ownerId ? `&owner=${encodeURIComponent(ownerId)}` : ""}`}
            className={`rounded-full px-3 py-1 text-xs font-medium ${p.id === selected.id ? "bg-neutral-900 text-white" : "border border-neutral-300 text-neutral-600 hover:bg-neutral-100"}`}
          >
            {p.label}
          </Link>
        ))}
        <div className="ml-auto flex items-center gap-2">
          <form action={refreshDealsAction}>
            <PendingButton className="rounded border border-neutral-300 px-2 py-1.5 text-xs text-neutral-600 hover:bg-neutral-100" pendingLabel="Refreshing…" title="Re-query HubSpot">↻ Refresh</PendingButton>
          </form>
          <DealOwnerFilter owners={ownerPickList} value={ownerId} />
          <form>
            <input type="hidden" name="pipeline" value={selected.id} />
            {ownerId && <input type="hidden" name="owner" value={ownerId} />}
            <input name="q" defaultValue={q ?? ""} placeholder="Search deals…" className="rounded border border-neutral-300 px-3 py-1.5 text-sm" />
          </form>
        </div>
      </div>

      {/* Board: one column per OPEN stage, in HubSpot display order */}
      <div className="flex gap-3 overflow-x-auto pb-4">
        {openStages.map((stage) => {
          const cards = byStage.get(stage.label) ?? [];
          const sum = cards.reduce((s, c) => s + (c.amount ?? 0), 0);
          return (
            <div key={stage.id} className="flex w-72 shrink-0 flex-col rounded-lg bg-neutral-100/70">
              <div className="flex items-baseline justify-between px-3 py-2">
                <span className="text-xs font-semibold uppercase tracking-wide text-neutral-600">{stage.label}</span>
                <span className="text-[11px] text-neutral-400">{cards.length} · {money(sum, cards[0]?.currency ?? "GBP")}</span>
              </div>
              <div className="flex flex-col gap-2 px-2 pb-2">
                {cards.length === 0 && <p className="px-1 py-2 text-xs text-neutral-300">—</p>}
                {cards.map((d) => {
                  const act = activity.get(d.id);
                  const nextMeetingAt = act?.next_meeting_at ?? d.next_meeting_at;
                  const nextMeetingName = act?.next_meeting_name ?? d.next_meeting_name;
                  const lastContacted = act?.last_contacted ?? d.last_contacted;
                  const lineCount = lineCounts.get(d.id) ?? 0;
                  const days = daysSince(lastContacted);
                  const hasItems = lineCount > 0;
                  const contactTone: Tone = days == null ? "bad" : days <= DUE_DAYS ? "good" : days <= 30 ? "warn" : "bad";
                  // Status (replaces the old 🔥): forward momentum = a booked
                  // meeting or contact within the touch window; else due, else cold.
                  const onTrack = !!nextMeetingAt || (days != null && days < DUE_DAYS);
                  const status = onTrack
                    ? { label: "On track", chip: "bg-emerald-50 text-emerald-700", edge: "border-l-emerald-500" }
                    : days != null && days <= 30
                      ? { label: "Due a touch", chip: "bg-amber-50 text-amber-700", edge: "border-l-amber-500" }
                      : { label: "Cold", chip: "bg-red-50 text-red-700", edge: "border-l-red-400" };
                  return (
                    <Link
                      key={d.id}
                      href={`/hot/${d.id}`}
                      className={`block rounded-md border border-neutral-200 border-l-4 ${status.edge} bg-white p-2.5 shadow-sm hover:shadow`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="text-sm font-medium leading-snug text-neutral-800">{d.name || "(untitled)"}</span>
                        <span className="shrink-0 text-sm font-semibold tabular-nums text-neutral-900">{money(d.amount, d.currency)}</span>
                      </div>

                      <div className="mt-2 space-y-1 text-xs">
                        <Signal label="Next Meeting" tone={nextMeetingAt ? "good" : "idle"} value={nextMeetingAt ? fmtDate(nextMeetingAt) : "None booked"} title={nextMeetingName ?? undefined} />
                        <Signal label="Last Contacted" tone={contactTone} value={lastContacted ? `${days}d ago` : "Never"} />
                        <Signal label="Priced" tone={hasItems ? "good" : "warn"} value={hasItems ? "Yes" : "No"} title={hasItems ? `${lineCount} line item${lineCount === 1 ? "" : "s"}` : undefined} />
                        <Signal label="Next Step" tone={d.next_step ? "good" : "idle"} value={d.next_step ? "Set" : "None"} title={d.next_step ?? undefined} />
                        <Signal label="Close Date" tone={d.close_date ? "good" : "idle"} value={d.close_date ? fmtDate(d.close_date) : "Not set"} />
                      </div>

                      <div className="mt-2 flex items-center justify-between gap-2 border-t border-neutral-100 pt-1.5">
                        <span className="truncate text-[11px] text-neutral-400">{d.owner_name ?? "Unassigned"}</span>
                        <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${status.chip}`}>{status.label}</span>
                      </div>
                    </Link>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      <p className="mt-2 text-xs text-neutral-400">
        Open stages only · click a card to work the deal (appraise + draft, start onboarding/billing). Each card shows lead-health signals; the left edge and chip flag momentum — On track / Due a touch (no contact in {DUE_DAYS}+ days) / Cold (30+ days).
        {page.after ? " Showing the first 100 open deals in this pipeline — use search to narrow." : ""}
      </p>
    </main>
  );
}
