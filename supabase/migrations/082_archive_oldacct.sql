-- 082_archive_oldacct.sql
-- Durable snapshot of the OLD HubSpot account (portal 9175484) as it stands in
-- the mirror right now, BEFORE the nightly hubspot-mirror cron (now pointed at
-- the NEW account) overwrites hs_mirror_*. This preserves the full old base —
-- including the ~9.4k Services (Accountants) + ~655 Game-of-Skill records that
-- were deliberately excluded from the new account — so they can be "added back
-- later" via scripts/reinclude-companies.ts even after the live mirror rolls over.
-- Snapshot date: 2026-12-01. One-time, idempotent (IF NOT EXISTS = re-run is a no-op).

create table if not exists hs_archive_oldacct_companies as select * from hs_mirror_companies;
create table if not exists hs_archive_oldacct_contacts  as select * from hs_mirror_contacts;
create table if not exists hs_archive_oldacct_deals     as select * from hs_mirror_deals;

comment on table hs_archive_oldacct_companies is 'Frozen snapshot of old HubSpot account companies (portal 9175484), taken 2026-12-01 pre-mirror-rollover. Cold archive; source for re-including excluded records.';
comment on table hs_archive_oldacct_contacts  is 'Frozen snapshot of old HubSpot account contacts (portal 9175484), taken 2026-12-01 pre-mirror-rollover.';
comment on table hs_archive_oldacct_deals     is 'Frozen snapshot of old HubSpot account deals (portal 9175484), taken 2026-12-01 pre-mirror-rollover.';

-- Make the archive readable by the service client (PostgREST) so the reinclude
-- flow can read it later; these are cold tables, no RLS needed.
grant select on hs_archive_oldacct_companies to service_role, authenticated;
grant select on hs_archive_oldacct_contacts  to service_role, authenticated;
grant select on hs_archive_oldacct_deals     to service_role, authenticated;
notify pgrst, 'reload schema';

-- Verify (row counts should match the live mirror at snapshot time):
select 'companies' as t, count(*) from hs_archive_oldacct_companies
union all select 'contacts', count(*) from hs_archive_oldacct_contacts
union all select 'deals',    count(*) from hs_archive_oldacct_deals;
