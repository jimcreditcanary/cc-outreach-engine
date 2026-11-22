-- Double opt-in for developer-docs lead capture. A form submission creates a
-- PENDING request (no CRM lead yet) + emails the person a choice: book a meeting
-- or "just see the docs". Only the docs path — a token page where they describe
-- their use case — creates the actual CRM lead. Bots using fake emails can't
-- click the link; the lead never gets written. Tokens expire (7 days).
-- RLS deny-all; all access via serviceClient().

create table if not exists public.pending_lead_requests (
  id            uuid primary key default gen_random_uuid(),
  token         text not null unique,
  email         text not null,
  company       text,
  use_case      text,
  client_ip     text,
  status        text not null default 'pending',   -- pending | completed
  created_at    timestamptz not null default now(),
  completed_at  timestamptz,
  expires_at    timestamptz not null
);
create index if not exists pending_lead_requests_token_idx on public.pending_lead_requests (token);

alter table public.pending_lead_requests enable row level security;

notify pgrst, 'reload schema';
