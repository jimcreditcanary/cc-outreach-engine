-- Old → new HubSpot account clone (account migration).
-- The nightly mirror (047) snapshots the OLD account into hs_mirror_*. This clone
-- reads that snapshot and pushes it into the NEW account, keeping an old→new id
-- map so re-runs update the same record instead of duplicating. The id map is
-- also the source of truth for the cutover remap of veepveep's stored HubSpot ids
-- (see docs/hubspot-migration-cutover.md, step 3).

create table if not exists public.hs_clone_idmap (
  object_type text not null,              -- companies | contacts | deals
  old_id      text not null,              -- id in the OLD account
  new_id      text not null,              -- id in the NEW account
  synced_at   timestamptz not null default now(),
  primary key (object_type, old_id)
);
create unique index if not exists hs_clone_idmap_new_idx
  on public.hs_clone_idmap (object_type, new_id);

-- One row per object per run, for observability + the staleness watchdog.
create table if not exists public.hs_clone_runs (
  id          bigint generated always as identity primary key,
  object_type text not null,
  mode        text not null,              -- backfill | incremental
  source      int  default 0,             -- source rows considered
  created     int  default 0,
  updated     int  default 0,
  associated  int  default 0,
  failed      int  default 0,
  ok          boolean not null,
  error       text,
  started_at  timestamptz not null default now(),
  finished_at timestamptz
);
create index if not exists hs_clone_runs_started_idx
  on public.hs_clone_runs (started_at desc);

-- Service-role only (these hold CRM ids). The service client bypasses RLS;
-- enabling it with no policy denies anon/auth, matching the mirror tables' intent.
alter table public.hs_clone_idmap enable row level security;
alter table public.hs_clone_runs  enable row level security;
