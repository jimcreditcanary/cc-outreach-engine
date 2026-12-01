-- ============================================================================
-- HubSpot backend cutover — DB id remap
-- Run in the Supabase SQL editor during the cutover window (step B.3/B.4 of
-- docs/hubspot-backend-cutover.md), AFTER the final hubspot-clone sync and
-- together with the HUBSPOT_TOKEN env swap.
--
-- Rewrites every stored OLD HubSpot id to its NEW id via hs_clone_idmap.
--   Owners:   old Jim 86510668 -> new Jim 103743908; all other owners -> NULL.
--   Deals / customer companies: fully mapped (deals all kept; customers are
--             deal-linked, so protected from the Accountant/GoS exclusion).
--   Unmapped (excluded Accountant/GoS) CONTACT ids — null-and-self-heal:
--       · nullable column -> NULL  (recreated on next interaction via upsert-by-email)
--       · NOT NULL column -> old id kept as a harmless historical reference
--         (getContact resolves to null gracefully). Purge alternative noted inline.
--       · PK-keyed (intent_signals) -> unmapped rows deleted (rebuildable cache).
--
-- REVERSIBLE: wrapped in one transaction and snapshots every touched table to
-- *_pre_cutover first. Review the counts (section 0, read-only) before running
-- the transaction. To roll back after commit, restore from the snapshots.
-- ============================================================================

-- ── 0. PREVIEW (read-only — run this block FIRST, on its own) ───────────────
-- Mapped vs unmapped per contact table, so you can see the self-heal impact.
-- select 'hs_sends' t, count(*) total,
--   count(*) filter (where exists (select 1 from hs_clone_idmap m where m.object_type='contacts' and m.old_id=s.hs_contact_id)) mapped,
--   count(*) filter (where not exists (select 1 from hs_clone_idmap m where m.object_type='contacts' and m.old_id=s.hs_contact_id)) unmapped
-- from public.hs_sends s
-- union all select 'inbound_followups', count(*),
--   count(*) filter (where exists (select 1 from hs_clone_idmap m where m.object_type='contacts' and m.old_id=s.hs_contact_id)),
--   count(*) filter (where not exists (select 1 from hs_clone_idmap m where m.object_type='contacts' and m.old_id=s.hs_contact_id))
-- from public.inbound_followups s
-- union all select 'outreach_dispositions', count(*),
--   count(*) filter (where exists (select 1 from hs_clone_idmap m where m.object_type='contacts' and m.old_id=s.hs_contact_id)),
--   count(*) filter (where not exists (select 1 from hs_clone_idmap m where m.object_type='contacts' and m.old_id=s.hs_contact_id))
-- from public.outreach_dispositions s
-- union all select 'intent_signals', count(*),
--   count(*) filter (where exists (select 1 from hs_clone_idmap m where m.object_type='contacts' and m.old_id=s.hs_contact_id)),
--   count(*) filter (where not exists (select 1 from hs_clone_idmap m where m.object_type='contacts' and m.old_id=s.hs_contact_id))
-- from public.intent_signals s;

begin;

-- ── 1. Backups (drop prior snapshots if re-running) ─────────────────────────
drop table if exists hs_sends_pre_cutover;             create table hs_sends_pre_cutover             as select * from public.hs_sends;
drop table if exists deal_appraisals_pre_cutover;      create table deal_appraisals_pre_cutover      as select * from public.deal_appraisals;
drop table if exists inbound_followups_pre_cutover;    create table inbound_followups_pre_cutover    as select * from public.inbound_followups;
drop table if exists intent_signals_pre_cutover;       create table intent_signals_pre_cutover       as select * from public.intent_signals;
drop table if exists onboarding_cases_pre_cutover;     create table onboarding_cases_pre_cutover     as select * from public.onboarding_cases;
drop table if exists onboarding_stakeholders_pre_cutover; create table onboarding_stakeholders_pre_cutover as select * from public.onboarding_stakeholders;
drop table if exists lead_call_invites_pre_cutover;    create table lead_call_invites_pre_cutover    as select * from public.lead_call_invites;
drop table if exists billing_accounts_pre_cutover;     create table billing_accounts_pre_cutover     as select * from public.billing_accounts;
drop table if exists crm_customer_flags_pre_cutover;   create table crm_customer_flags_pre_cutover   as select * from public.crm_customer_flags;
drop table if exists outreach_dispositions_pre_cutover; create table outreach_dispositions_pre_cutover as select * from public.outreach_dispositions;
drop table if exists meetings_pre_cutover;             create table meetings_pre_cutover             as select * from public.meetings;
drop table if exists user_settings_pre_cutover;        create table user_settings_pre_cutover        as select * from public.user_settings;

-- ── 2. DEAL id remaps (all deals kept → fully mapped) ───────────────────────
update public.deal_appraisals s set hs_deal_id      = m.new_id from hs_clone_idmap m where m.object_type='deals' and s.hs_deal_id      = m.old_id;
update public.onboarding_cases s set hubspot_deal_id = m.new_id from hs_clone_idmap m where m.object_type='deals' and s.hubspot_deal_id = m.old_id;
update public.billing_accounts s set hubspot_deal_id = m.new_id from hs_clone_idmap m where m.object_type='deals' and s.hubspot_deal_id = m.old_id;
update public.meetings         s set hs_deal_id      = m.new_id from hs_clone_idmap m where m.object_type='deals' and s.hs_deal_id      = m.old_id;

-- ── 3. COMPANY id remaps (customers deal-linked → mapped) ───────────────────
update public.onboarding_cases s set hubspot_company_id = m.new_id from hs_clone_idmap m where m.object_type='companies' and s.hubspot_company_id = m.old_id;
update public.billing_accounts s set hubspot_company_id = m.new_id from hs_clone_idmap m where m.object_type='companies' and s.hubspot_company_id = m.old_id;
update public.meetings         s set hs_company_id      = m.new_id from hs_clone_idmap m where m.object_type='companies' and s.hs_company_id      = m.old_id;

-- crm_customer_flags: company id is the PK → re-key (insert new-id rows, drop the rest)
insert into public.crm_customer_flags (hubspot_company_id, is_customer, customer_since, marked_by, updated_at)
select m.new_id, f.is_customer, f.customer_since, f.marked_by, f.updated_at
from public.crm_customer_flags f
join hs_clone_idmap m on m.object_type='companies' and m.old_id = f.hubspot_company_id
on conflict (hubspot_company_id) do nothing;
delete from public.crm_customer_flags f
where not exists (select 1 from hs_clone_idmap m where m.object_type='companies' and m.new_id = f.hubspot_company_id);

-- ── 4. CONTACT id remaps (unmapped = excluded Accountant/GoS) ───────────────
-- 4a. Nullable columns → remap mapped, NULL the unmapped (self-heal).
update public.lead_call_invites s set hs_contact_id = m.new_id from hs_clone_idmap m where m.object_type='contacts' and s.hs_contact_id = m.old_id;
update public.lead_call_invites set hs_contact_id = null
  where hs_contact_id is not null and not exists (select 1 from hs_clone_idmap m where m.object_type='contacts' and m.new_id = hs_contact_id);

update public.meetings s set hs_contact_id = m.new_id from hs_clone_idmap m where m.object_type='contacts' and s.hs_contact_id = m.old_id;
update public.meetings set hs_contact_id = null
  where hs_contact_id is not null and not exists (select 1 from hs_clone_idmap m where m.object_type='contacts' and m.new_id = hs_contact_id);

-- 4b. NOT NULL columns → remap mapped; unmapped keep old id (historical ref).
--     To purge instead, run the commented DELETE for each.
update public.hs_sends s set hs_contact_id = m.new_id from hs_clone_idmap m where m.object_type='contacts' and s.hs_contact_id = m.old_id;
-- delete from public.hs_sends s where not exists (select 1 from hs_clone_idmap m where m.object_type='contacts' and m.new_id = s.hs_contact_id);

update public.inbound_followups s set hs_contact_id = m.new_id from hs_clone_idmap m where m.object_type='contacts' and s.hs_contact_id = m.old_id;
-- delete from public.inbound_followups s where not exists (select 1 from hs_clone_idmap m where m.object_type='contacts' and m.new_id = s.hs_contact_id);

update public.outreach_dispositions s set hs_contact_id = m.new_id from hs_clone_idmap m where m.object_type='contacts' and s.hs_contact_id = m.old_id;
-- delete from public.outreach_dispositions s where not exists (select 1 from hs_clone_idmap m where m.object_type='contacts' and m.new_id = s.hs_contact_id);

update public.onboarding_stakeholders s set hubspot_contact_id = m.new_id from hs_clone_idmap m where m.object_type='contacts' and s.hubspot_contact_id = m.old_id;
-- delete from public.onboarding_stakeholders s where not exists (select 1 from hs_clone_idmap m where m.object_type='contacts' and m.new_id = s.hubspot_contact_id);

-- 4c. intent_signals: contact id is the PK → re-key; unmapped rows dropped (rebuildable).
insert into public.intent_signals (hs_contact_id, pageviews, window_days, tasked_at, updated_at)
select m.new_id, s.pageviews, s.window_days, s.tasked_at, s.updated_at
from public.intent_signals s
join hs_clone_idmap m on m.object_type='contacts' and m.old_id = s.hs_contact_id
on conflict (hs_contact_id) do nothing;
delete from public.intent_signals s
where not exists (select 1 from hs_clone_idmap m where m.object_type='contacts' and m.new_id = s.hs_contact_id);

-- ── 5. Owners → all to Jim, else unassigned ─────────────────────────────────
update public.user_settings set hubspot_owner_id = '103743908' where hubspot_owner_id = '86510668';
update public.user_settings set hubspot_owner_id = null
  where hubspot_owner_id is not null and hubspot_owner_id <> '103743908';

-- Review the row counts above, then:
commit;
-- rollback;  -- (use instead of commit to abort)

-- ── Rollback after commit (if needed) ───────────────────────────────────────
-- truncate the live table and reinsert from its *_pre_cutover snapshot, e.g.:
--   begin;
--   truncate public.hs_sends;  insert into public.hs_sends  select * from hs_sends_pre_cutover;
--   ... (repeat per table) ...
--   commit;
-- Drop the *_pre_cutover snapshots once the cutover is confirmed stable.
