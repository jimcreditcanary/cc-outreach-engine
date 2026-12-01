# HubSpot account migration — cutover playbook

Moving veepveep from the **old** HubSpot account (portal `9175484`) to the **new** one.
Four steps: clone schema → import records → remap stored IDs → swap env vars.

Reads use `HUBSPOT_TOKEN` (old). Writes use `HUBSPOT_TOKEN_NEW` (new-account token).

---

## Step 1 — Schema clone  ✅ built, ⏳ waiting on new-account token
`npx tsx scripts/hs-clone-schema.ts --apply`

Clones custom property groups, custom properties (with enum options) and the 3 deal
pipelines into the new account. Idempotent. Dry-run verified:
- Companies 22 props · Contacts 31 (2 skipped) · Deals 38 (27 calculated skipped) · Tasks 0
- Pipelines: Enterprise (7 stages), GoS (6), Partners (5)

**Blocker:** new-account token not minted yet → add as `HUBSPOT_TOKEN_NEW` in `.env.local`.

---

## Step 2 — Records import (to build)
Order matters (associations): **companies → contacts → deals → tasks**.
Each pass writes an **old→new ID map** (one JSON per object type) — the map drives Step 3.
Owners don't migrate with the schema; they're created when users are invited to the new
account, so an **owner map** (old owner id → new owner id) is built by hand once users exist.

---

## Step 3 — Remap stored HubSpot IDs in our DB
After import, every veepveep table below holds **old-account** IDs and must be rewritten
from the Step-2 maps. (text columns unless noted.)

| Table | Column(s) | Maps from |
|---|---|---|
| `hs_sends` | `hs_contact_id` | contact map |
| `deal_appraisals` | `hs_deal_id` | deal map |
| `inbound_followups` | `hs_contact_id` | contact map |
| `user_settings` | `hubspot_owner_id` | **owner map** |
| `intent_signals` | `hs_contact_id` **(PK)** | contact map — PK, so re-key (insert-new + delete-old), not UPDATE |
| `onboarding_cases` | `hubspot_deal_id`, `hubspot_company_id` | deal + company map |
| `onboarding_stakeholders` | `hubspot_contact_id` | contact map |
| `lead_call_invites` | `hs_contact_id` | contact map |
| `billing_accounts` | `hubspot_company_id`, `hubspot_deal_id` | company + deal map |
| `crm_customer_flags` | `hubspot_company_id` **(PK)** | company map — PK, re-key not UPDATE |
| `outreach_dispositions` | `hs_contact_id` | contact map |
| `meetings` | `hs_company_id`, `hs_contact_id`, `hs_deal_id` | company + contact + deal map |

12 tables. Two (`intent_signals`, `crm_customer_flags`) key on the HubSpot ID itself →
re-key rather than in-place update. Run as one SQL transaction (applied via SQL editor —
direct DB host is IPv6-only / pooler password stale; see [[supabase-db-access]]).

---

## Step 4 — Env-var cutover (`src/lib/hubspot/client.ts` reads these)
Swap on the Vercel project `credit-canary1/cc-outreach-engine`, then redeploy.

| Env var | Old / default | Cutover action |
|---|---|---|
| `HUBSPOT_TOKEN` | old `pat-eu1-…` | → new-account token (promote `HUBSPOT_TOKEN_NEW`) |
| `HUBSPOT_ACCESS_TOKEN` | fallback alias (client.ts line 20: `HUBSPOT_TOKEN ?? HUBSPOT_ACCESS_TOKEN`) | retire, or set equal to new token |
| `HUBSPOT_PORTAL_ID` | `9175484` (hard-coded default!) | → new portal id (drives record-link URLs) |
| `HUBSPOT_LEAD_OWNER_ID` | old owner id | → new owner id (from owner map) |
| `HUBSPOT_TRANSACTIONAL_EMAIL_ID` | old template id | **recreate the transactional email in the new account**, use its new id |
| `HUBSPOT_UI_DOMAIN` | `https://app-eu1.hubspot.com` | unchanged (same EU region) |
| `HUBSPOT_TRANSACTIONAL_SEND_PATH` | path | unchanged |
| `HUBSPOT_CACHE_TTL_MS` | — | unchanged |

**Gotchas:**
- `HUBSPOT_PORTAL_ID` defaults to the OLD portal in code — if left unset after cutover,
  every HubSpot deep-link in veepveep points at the old account. Must be set explicitly.
- `HUBSPOT_TRANSACTIONAL_EMAIL_ID` is an account-scoped template; it does **not** clone with
  the schema. Recreate it in the new account before cutover or transactional sends break.
- Owners are account-scoped; nothing carries them over. Build the owner map after inviting
  users to the new account.

---

## Suggested run order on the day
1. `scripts/hs-clone-schema.ts --apply` → verify prop counts match old.
2. Invite users to new account → build owner map.
3. Import script (companies→contacts→deals→tasks) → produce 3 ID maps.
4. Recreate transactional email in new account.
5. Remap SQL (Step 3) in one transaction.
6. Swap env vars (Step 4) on Vercel → redeploy → smoke-test a deal page + a lead capture.
