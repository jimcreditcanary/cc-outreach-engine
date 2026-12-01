# HubSpot backend cutover (veepveep) — runbook

Step 4 of the account migration: flip **veepveep's backend** from the old HubSpot
account (`9175484`) to the new one (`149755899`). The website demo scheduler is
already repointed; everything else public-facing routes through veepveep's
`/api/leads`, so it follows this cutover. Builds on [hubspot-migration-cutover.md](./hubspot-migration-cutover.md).

**State going in:** new account live, schema cloned, ~12k records synced (Services =
Accountants + Game of Skill excluded), nightly `hubspot-clone` cron keeping new
current, `hs_clone_idmap` (old→new) populated. veepveep still reads/writes old.

**Principle:** the only code that knows which account it talks to is env vars
(`src/lib/hubspot/client.ts`) — no hardcoded pipeline/stage ids (closed-won uses
`hs_is_closed_won`). So the cutover is **env + DB-id remap**, fully reversible via env.

---

## A. Pre-cutover prep (do ahead — no downtime, no user impact)

1. **Invite the operators to the new account** → each gets a new HubSpot owner id.
   Build the **owner map** (old owner id → new owner id). Find Jim's new owner id —
   it replaces the hardcoded fallback `86510668` in `HUBSPOT_LEAD_OWNER_ID`
   (`src/lib/leads/captureHubspot.ts`, `src/lib/hubspot/owner.ts`, `src/lib/booking/book.ts`).

2. **Private App scopes on the new token** — confirm it covers everything veepveep
   does, not just the clone: `crm.objects.{companies,contacts,deals,line_items}` read+write,
   `crm.schemas.*` read, `crm.objects.owners.read`, associations, **e-commerce** (line
   items drive the deal revenue view), and **`transactional-email`** if §A.4 applies.

3. **Standard-enum option parity.** The clone self-heals dropped props, but veepveep's
   *live* writes don't. Any standard-but-customised option veepveep sets must already
   exist in the new account or writes 400: `dealstage`/`pipeline` (cloned ✓),
   `lifecyclestage`, `hs_lead_status`, `dealtype`, `deal_currency_code` (GBP set ✓).
   Spot-check these option sets match old before cutover.

4. **Transactional email (only if enabled in prod).** Check whether
   `HUBSPOT_TRANSACTIONAL_EMAIL_ID` is set on Vercel. If yes, veepveep sends some mail
   through HubSpot's Single-Send API (`src/lib/hubspot/transactional.ts`) — that email
   **asset does not clone**. Recreate it in the new account, add the `transactional-email`
   scope, and capture the new content id. If unset (Postmark-only), skip this entirely.

5. **Stage the new env values** in Vercel (don't promote yet): `HUBSPOT_TOKEN`,
   `HUBSPOT_PORTAL_ID=149755899`, `HUBSPOT_LEAD_OWNER_ID=<new>`,
   `HUBSPOT_TRANSACTIONAL_EMAIL_ID=<new or leave>`.

6. **Back up the 12 remap tables** (snapshot to `*_pre_cutover`) so the DB remap is
   reversible independently of env.

---

## B. Cutover window (short, sequenced)

1. **Final `hubspot-clone` run** (old→new) to capture last-minute old-account changes:
   `npm run hubspot-clone` (or hit the cron). Confirm `hs_clone_runs` clean.

2. **Stop the old→new clone** so it can't later overwrite new with stale old data:
   remove `/api/cron/hubspot-clone` from `vercel.json` (and the watchdog's clone check).
   Note: once `HUBSPOT_TOKEN` flips in step 5, the existing **`hubspot-mirror` cron
   automatically starts backing up new → Supabase** — which is the desired end state.

3. **Remap veepveep's stored HubSpot ids** — one SQL transaction, sourced from
   `hs_clone_idmap`. The 12 tables (see §C). Re-key the 2 PK tables; apply the
   unmapped-id policy for excluded (accountant/GoS) contacts.

4. **Remap owners:** `UPDATE user_settings SET hubspot_owner_id = <map>` from the owner
   map; set `HUBSPOT_LEAD_OWNER_ID` env to Jim's new owner id.

5. **Promote the env swap** (§D) on Vercel and redeploy.

6. **Smoke test** (§E). If green, done. If not, roll back (§F).

---

## C. DB id remap — the 12 tables

All columns are `text` unless noted. Source map: `hs_clone_idmap` filtered by
`object_type`.

| Table | Column(s) | Object | Note |
|---|---|---|---|
| `hs_sends` | `hs_contact_id` | contact | outreach send log |
| `deal_appraisals` | `hs_deal_id` | deal | all deals mapped |
| `inbound_followups` | `hs_contact_id` | contact | |
| `intent_signals` | `hs_contact_id` **(PK)** | contact | re-key, not UPDATE |
| `onboarding_cases` | `hubspot_deal_id`, `hubspot_company_id` | deal + company | deal-linked → mapped |
| `onboarding_stakeholders` | `hubspot_contact_id` | contact | |
| `lead_call_invites` | `hs_contact_id` | contact | |
| `billing_accounts` | `hubspot_company_id`, `hubspot_deal_id` | company + deal | customers = deal-linked → mapped |
| `crm_customer_flags` | `hubspot_company_id` **(PK)** | company | re-key; customers → mapped |
| `outreach_dispositions` | `hs_contact_id` | contact | |
| `meetings` | `hs_company_id`, `hs_contact_id`, `hs_deal_id` | company+contact+deal | |
| `user_settings` | `hubspot_owner_id` | **owner** | from the owner map (§A.1) |

**Unmapped ids (the exclusion gap).** `hs_clone_idmap` only maps the ~12k kept
records. Deals (all kept) and customer/deal-linked companies remap cleanly. The gap
is **contact-id rows pointing at excluded accountant/GoS contacts** — mostly in the
outreach tables (`hs_sends`, `outreach_dispositions`, `inbound_followups`,
`intent_signals`, `lead_call_invites`). **Decision needed** (§G): recommended policy is
**null the unmapped hs id** — veepveep still has the contact in its own Supabase
`contacts`, and the next interaction re-creates it in new via `captureLeadHubspot`
(upsert-by-email), so it self-heals without bloating the 25k cap up front.

Mechanics: UPDATE via a join to `hs_clone_idmap`; for the two PK tables re-key
(insert-new + delete-old) rather than UPDATE; run the whole thing in one transaction
in the Supabase SQL editor (direct DB host is IPv6-only — see [[supabase-db-access]]).

---

## D. Env swap (`src/lib/hubspot/client.ts` reads these)

| Env var | New value | Note |
|---|---|---|
| `HUBSPOT_TOKEN` | new-account token | promote `HUBSPOT_TOKEN_NEW`'s value |
| `HUBSPOT_ACCESS_TOKEN` | = new token, or retire | code is `HUBSPOT_TOKEN ?? HUBSPOT_ACCESS_TOKEN` |
| `HUBSPOT_PORTAL_ID` | `149755899` | **must set** — code defaults to old `9175484`, so deep-links break if left unset |
| `HUBSPOT_LEAD_OWNER_ID` | Jim's new owner id | default `86510668` is old |
| `HUBSPOT_TRANSACTIONAL_EMAIL_ID` | new content id | only if §A.4 applies |
| `HUBSPOT_UI_DOMAIN` | unchanged (`app-eu1`) | same region |
| `HUBSPOT_TRANSACTIONAL_SEND_PATH` | unchanged | |
| `HUBSPOT_CACHE_TTL_MS` | unchanged | cache clears on redeploy |

Also set `HUBSPOT_TOKEN_NEW` → unset/retire after (no longer needed once promoted).

---

## E. Post-cutover smoke tests

1. **Lead capture:** POST a test lead to `/api/leads` → search the **new** account and
   confirm the contact/company/deal were created and assigned to the new owner.
2. **Deal read:** open a veepveep deal page (`/hot/<id>` or `/companies/<id>`) → line
   items pull, revenue renders, and the HubSpot deep-link opens portal `149755899`.
3. **Website forms:** submit the likuid lead-form + CC docs-request → both land in new
   (they route through `/api/leads`).
4. **Booking:** a `/book` booking assigns the right owner.
5. **Backup:** next `hubspot-mirror` run writes new → Supabase (check `hs_mirror_runs`).
6. **Transactional (if §A.4):** trigger one HubSpot-channel send; confirm delivery + timeline log.

---

## F. Rollback

- **Fast path (code/env):** revert the §D env vars to the old values and redeploy —
  veepveep is back on old instantly, no code change.
- **DB:** restore the 12 tables from the `*_pre_cutover` snapshots (§A.6). Because
  `hs_clone_idmap` holds both directions, a reverse remap (new→old) is also possible.
- Re-enable the `hubspot-clone` cron if rolling back mid-transition.

---

## G. Open decisions before we run this

1. **Owner map** — need the new owner ids once operators are invited (esp. Jim's, to
   replace `86510668`).
2. **Unmapped excluded-contact ids** — null-and-self-heal (recommended) vs leave vs
   re-include those contacts in new (watch the 25k cap).
3. **HubSpot transactional email** — is the channel actually enabled in prod? (recreate
   the asset vs skip).
4. **Timing** — pick a low-traffic window; the DB remap + redeploy is the only
   brief-inconsistency moment.
5. **Old account** — downgrade/retain window after cutover (keep read-only for a bit as
   a safety net before cancelling).
