-- veepveep-native deal line items.
-- HubSpot Starter has no line-item object, so after the account cutover the deal
-- revenue view (which derives from line items via revenueFromLineItems) loses its
-- source. This gives veepveep a durable, editable local store: seeded once from
-- the old account's line items (scripts/seed-deal-line-items.ts), then editable in
-- the deal page (/hot/[id]) going forward. Shape mirrors the DealLineItem type so
-- the existing revenue derivation works unchanged.

create table if not exists public.deal_line_items (
  id              uuid primary key default gen_random_uuid(),
  hubspot_deal_id text not null,
  name            text,
  sku             text,
  quantity        numeric,
  price           numeric,          -- unit monthly price
  amount          numeric,          -- line monthly amount (falls back to price*quantity)
  term            text,             -- recurring marker (months / "recurring"); null = one-off
  sort_order      int  not null default 0,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index if not exists deal_line_items_deal_idx
  on public.deal_line_items (hubspot_deal_id, sort_order);

-- Service-role only (the app writes via the service client, same as the other
-- CRM tables). RLS on with no policy denies anon/auth.
alter table public.deal_line_items enable row level security;

-- Make the new table visible to PostgREST (the REST API) immediately.
notify pgrst, 'reload schema';
