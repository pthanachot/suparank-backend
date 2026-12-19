# Stripe test → live cutover (launch pricing, v2 catalog)

Goal: charge real customers. The end-to-end chain that must work is
**checkout → webhook → subscription record → monthly credit grant → tier entitlements**,
and a charge must be refundable.

Most of this is Stripe-account + prod-env work (your side). The repo ships tooling
to make it safe and repeatable:

| Tool | What it does |
|---|---|
| `src/config/stripeCatalog.js` | SSOT v2 price manifest, **derived** from `configTiers.js` + `creditPacks.js` (amounts can't drift). Lookup keys `suparank_v2_<key>`. |
| `src/services/billing/priceCatalog.js` | Resolves every price at boot: env override `STRIPE_<KEY>_PRICE_ID` (ignored when its amount does not match), else the lookup key, else (test mode only) creates it. Keeps the last good map in Mongo. The webhook answers 503 until it is ready. |
| `scripts/createStripePrices.js` | Idempotently creates the products/prices in the current key's mode. `--archive-legacy` lists (and with `--apply-archive` archives) the old SupaRank prices. |
| `scripts/verifyStripePrices.js` | Read-only preflight: every manifest price resolves exactly as the backend would, and matches amount, currency, interval, livemode and active. |
| `src/config/validateStripeConfig.js` | Boot check: a live key without a webhook secret, or with a TEST price id in a price var, is **fatal**. |

All amounts come from the tier configs, so they always match what the app entitles:
Standard $29 / $290·yr · Pro $129 / $1,290·yr · Agency $299 monthly only (no annual) ·
extra client $19/mo (Agency) · extra seat $10/mo (Pro, Agency) and $120/yr (Pro yearly) ·
credit packs 1,000 / $25, 3,000 / $69, 10,000 / $219 (paid plans only).

**No price ids need pasting any more.** The backend finds the prices by lookup key.
Env vars are optional overrides only.

---

## Before the release deploy (production still on the TEST key)

Production runs a TEST Stripe key until the live cutover. Do these BEFORE deploying this release:

1. **Test-mode platform endpoint**: in the Stripe TEST dashboard, add these events to the
   production platform endpoint (`https://<api-host>/api/billing/webhooks`), or trial-ending
   emails, pack refund clawback, refund rows, dispute holds and early-fraud handling never run:
   `checkout.session.async_payment_succeeded`, `customer.subscription.trial_will_end`,
   `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`,
   `radar.early_fraud_warning.created`.
2. **Customer portal**: the backend now creates and uses its own portal configuration
   (metadata `suparank_portal=v2`, plan switching OFF; card update, invoices, customer details and
   cancel ON) on every portal session. No portal opens on the Dashboard default. Still turn off
   "Customers can switch plans" in the test portal default (belt and braces). To use a
   configuration you made yourself, set `STRIPE_PORTAL_CONFIGURATION_ID`.
3. **Who may pay on the test key**: in production on a TEST key, checkout, credit packs, extra
   clients, extra seats and upgrades answer 503 `BILLING_TEST_MODE` ("Checkout is not open yet").
   Allow your QA accounts with `BILLING_TEST_CHECKOUT_ALLOWLIST=you@example.com,<orgId>,...`
   (`*` lifts the guard for everyone: do not). A live key lifts it by itself.
4. **LLM Scraper switched off until the billed smoke passes** (owner actions O1/O2: DataForSEO
   AI Optimization access and balance). Set `TRACKER_SCRAPER_ENGINES=off` (backend) and
   `AISEARCH_GEMINI_SOURCE=api` (SEO engine). Run the approved smoke
   (`SMOKE=1 node scripts/smokeVendors.js`, about $0.008) to save real fixtures, then unset both.
   (The SEO engine now rests the scraper after 3 billed-empty answers in a row, so a changed
   response shape no longer pays scraper + API on every call.)
5. **Tier names and tracker data**: run `node src/scripts/configTiers.js` (syncTiers) so the Pro
   display name and the launch numbers land in `TierConfig`. Run
   `node src/scripts/migrateActivePromptCap.js --apply` BEFORE
   `node scripts/migrations/2026-12-tracker2-engine-state.js --apply` (the other order leaves
   Standard orgs' clamped Weekly prompts with Daily-era engine phases; the scan engine now
   realigns them on their next answer, this order avoids the extra scan days).
6. **Other new env** (all optional): `SIGNUP_HASH_SECRET` (set it: without it the signup hashes
   use a key derived from the token secret, and rotating that secret breaks repeat matching),
   `AUTOCOMPLETE_DAILY_CAP` (default 2000 ghost-text calls per user per day, 0 = off),
   `TRIAL_CARD_GUARD_TEST=on` (run the trial card-fingerprint guard on a test key; off by default
   because test card 4242 has one fingerprint). Make sure `TURNSTILE_SECRET_KEY` is the REAL
   secret: a Cloudflare dummy test secret counts as not configured in production
   (`/health` turnstileTestSecretInProduction).

## 0. Prerequisites — your side (Stripe Dashboard)

1. **Activate the Stripe account** for live payments: business details, bank account,
   identity/verification. Until this is done, live charges are rejected.
2. Grab the **live secret key** (`sk_live_…`) from Developers → API keys (live mode toggle ON).
   A **restricted live key** (`rk_live_…`) also works. There is **no publishable key to
   switch**: checkout is redirect-only.

## 1. Create the live products & prices (and archive the old ones)

From `backend/` with the **live** key exported in your shell (never commit it). Dry run first:

```bash
STRIPE_SECRET_KEY=sk_live_xxx node scripts/createStripePrices.js --dry-run
STRIPE_SECRET_KEY=sk_live_xxx node scripts/createStripePrices.js
STRIPE_SECRET_KEY=sk_live_xxx node scripts/createStripePrices.js --archive-legacy                  # list old prices
STRIPE_SECRET_KEY=sk_live_xxx node scripts/createStripePrices.js --archive-legacy --apply-archive  # archive them
```

It creates (or reuses: idempotent via `lookup_key` and Stripe idempotency keys) 12 prices across
6 products. Archive the old prices ($99 / $948 Pro, $276 Standard yearly, $2,868 Agency yearly, the
old packs) so they can never be sold again. Existing subscriptions on them keep working.

Test mode (staging, and production while it runs a test key): the backend creates any missing v2
price at boot by itself. Running the script once in test mode is still a good check.

## 2. Configure the live webhook endpoints (Stripe Dashboard → Developers → Webhooks, live mode)

Add **two** endpoints (both must exist; each has its own signing secret):

1. **Platform:** `https://<api-host>/api/billing/webhooks`
   Events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
   `customer.subscription.created`, `customer.subscription.updated`,
   `customer.subscription.deleted`, `customer.subscription.trial_will_end`,
   `invoice.payment_succeeded`, `invoice.payment_failed`,
   `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`,
   `radar.early_fraud_warning.created`.
   → copy its signing secret to **`STRIPE_WEBHOOK_SECRET`**.
2. **Connect** (SaaS mode; keep even if dark): `https://<api-host>/api/billing/connect-webhooks`
   - Create it as a **Connect** endpoint ("Events on connected accounts"), not an account
     endpoint. The handler resolves the agency only from `event.account` (D27).
   - Pin its API version to **`2026-02-25.clover`** (the same version as
     `src/config/stripeApiVersion.js`).
   - Events: `checkout.session.completed`, `customer.subscription.updated`,
     `customer.subscription.deleted`, `invoice.payment_failed`, `invoice.payment_succeeded`,
     `account.updated`, `account.application.deauthorized`.
   → copy its signing secret to **`STRIPE_CONNECT_WEBHOOK_SECRET`**.

## 3. Customer portal, Radar

- **Customer portal**: the backend finds or creates its own live configuration at the first
  portal session (plan switching off), so nothing is required here. Belt and braces: in Settings →
  Billing → Customer portal, also turn **off** "Customers can switch
  plans". Every plan change happens in the app (`POST /api/billing/change-plan`), which charges
  first and applies the change only once paid; the app no longer opens Stripe's plan picker
  (`flow: subscription_update` answers 409 `USE_CHANGE_PLAN`). If you keep switching on, list
  only the **v2** prices (Stripe refuses two prices of the same product and interval in one
  configuration) and set "Trial update behavior" to **continue trial**. A plan moved to a price
  the app does not sell raises the `plan_change_to_unsold_price` billing alert. Keep card update,
  invoice history and cancel on.
- **Radar**: subscription and customer metadata carry `tier`, `plan`, `interval`, `trial`,
  `founding`. Suggested rules: review `:metadata.tier: = 'agency'` charges from high-risk cards;
  block when the card country differs from the IP country on Agency. 3DS is requested on the
  initial Agency checkout only.

## 4. Set the production environment

```
STRIPE_SECRET_KEY=sk_live_xxx
STRIPE_WEBHOOK_SECRET=whsec_xxx            # platform endpoint (step 2.1)
STRIPE_CONNECT_WEBHOOK_SECRET=whsec_xxx    # connect endpoint (step 2.2)
# Optional: STRIPE_CATALOG_AUTOCREATE=on lets the backend create missing LIVE prices at boot.
# Optional overrides: STRIPE_<KEY>_PRICE_ID (e.g. STRIPE_PRO_MONTHLY_PRICE_ID).
```

Remove any old price vars that point at the v4.1 prices AFTER one boot with them (they are ignored
for selling when the amount does not match, and a TEST id on a live key aborts the boot). That boot
records their ids in the persisted retired map (`StripePriceCatalog.retired`), so subscriptions
still on them keep their plan once the vars are gone. A v2 price you archive and replace is kept
there the same way. Deploy the backend before the frontend: the old frontend's `priceId` checkout
still works for v2 plan prices.

`GET /health` shows `stripePricesReady` and `stripePricesResolved` (booleans only).

## 5. Preflight

```bash
node scripts/verifyStripePrices.js
```

Exit 0 only when config is clean AND every manifest price resolves, is active, matches the manifest
amount/currency/interval, and its `livemode` matches the key. Use it as a deploy gate.

## 6. Live smoke test (the acceptance test)

With a **real** card (or your own), on the live site:

1. Check out a plan (e.g. Standard monthly) → completes and redirects back.
2. Confirm the chain landed: `Subscription` row created (`status: active`, correct `planId`),
   tier entitlements unlocked, and the monthly credit pool granted.
3. Start a Pro trial with another card → `trialing`, 1,000 credits, 3 workspaces; "end trial now"
   converts it to the full month.
4. Buy a credit pack on a paid org → GENERAL credits added. Refund it in the Dashboard → the
   unspent credits are removed (`charge.refunded`).
5. **Refund by usage**: `POST /api/admin/subscriptions/:subId/refund` without a body shows the
   preview; with `{ "confirm": true }` it refunds the last invoice and cancels.

If checkout succeeds but no subscription appears, check the webhook delivery log (a 503 means the
price catalog was not ready yet: Stripe retries) and re-run `verifyStripePrices`.

---

## Notes

- **Legacy price ids.** The old test-mode ids live in a static legacy map in
  `stripeCatalog.js` (`LEGACY_PRICE_IDS`). They resolve old subscriptions to their plan and seat
  items, and are never sellable.
- **Agency yearly** is not sold. Old Agency yearly subscriptions keep their plan.
- **Founding offer**: the first 50 Agency subscriptions get a `FoundingSlot` and a 24-month
  `Subscription.foundingLock`. Leave them out of any future price migration until `lockedUntil`.
- **Test-mode leftovers at the live cutover.** Founding slots, trial markers, trial card
  fingerprints and subscriptions now carry their Stripe mode: on a live key, test-mode rows never
  use up the 50 founding spots or refuse a real trial, and a live founding claim replaces the org's
  test claim. Cleanup is still tidy: after the cutover, delete `FoundingSlot` and
  `TrialFingerprint` rows whose `livemode` is not true, set `trialUsedAt: null` on users and orgs
  whose `trialUsedLive` is not true, and clear `foundingLock` on test-mode subscriptions.
- **A plan moved to an unsold price** (a portal or Dashboard change to a v4.1 or closed price)
  that raises the tier keeps the previous plan and grants no credits until a human reviews the
  `plan_change_to_unsold_price` alert (`held: true`).
- **API version — pinned everywhere** to `2026-02-25.clover` (`src/config/stripeApiVersion.js`).

## Rollback

Revert `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_CONNECT_WEBHOOK_SECRET` to their
test values and redeploy. In test mode the backend resolves (or creates) the v2 test prices by
lookup key. Test-mode subscriptions are unaffected by live-mode objects.

### Rolling the CODE back below this release (pre-release backend e574639)

1. **v2 prices on the old backend.** It maps only env or hardcoded price ids: a
   `checkout.session.completed` for a v2 price is logged "Unknown price ID", acknowledged, and the
   subscription is lost. BEFORE rolling back, set `STRIPE_{STANDARD,PRO}_{MONTHLY,YEARLY}_PRICE_ID`,
   `STRIPE_AGENCY_MONTHLY_PRICE_ID` and the two monthly seat price vars to the v2 ids stored in the
   `stripepricecatalogs` document for the current mode (`prices.<key>.priceId`).
2. **Tracker prompts.** The old code does not know the plan clamp: resume prompts with
   `pausedBy: 'plan'` (`active: true, pausedBy: null`) and restore `frequency: 'Daily'` where
   `cadenceBeforeClamp` is `'Daily'`.
3. **Writing engine.** Roll it back only with `MODEL_WRITER` set to a live model: the pre-release
   default `google/gemini-2.5-flash` is retired.
4. **Article counters.** Paid article counts now live on billing-cycle keys (`cYYYY-MM-DD`). The
   old code reads calendar keys (`YYYY-MM`), so a rollback gives paid orgs a fresh count for the
   rest of the month (no data loss; it only under-counts once).
