# Tenant Restore Runbook (Phase 18D)

How to bring a **suspended** agency tenant back to active. Pairs with the
offboarding state machine (`services/lifecycleService.js`), data export
(Phase 18B), and data deletion (Phase 18C). Dark behind the `saasMode` flag —
inert until SaaS mode launches.

## Lifecycle recap

```
active ──entitlement lost──▶ winding_down ──30d grace──▶ suspending ──▶ suspended ──90d retention──▶ (purged)
  ▲             recover │(re-subscribe)                                     │ restore (re-subscribe / operator)
  └──────────────────────────────────────────────────────────────────────┘
```

- **winding_down → active** is `recover()` (automatic on re-subscribe). Nothing was
  torn down yet, so it's a clean flip.
- **suspended → active** is `restoreSuspendedOrg()` — this runbook. Teardown already
  ran, so restore has to reverse it.
- After **purge** (retention elapsed, Phase 18C) client workspaces are **gone**.
  Restore can reactivate the org shell but not the client data — that needs an
  export-archive import (not yet built).

## When to use

| Situation | Action |
|-----------|--------|
| Agency re-subscribed after suspension | Automatic — `reconcile()` calls restore on the billing webhook. Verify, don't act. |
| Support-initiated restore (agency contacted us) | Confirm they've re-subscribed, then run `node src/scripts/restoreOrg.js <orgId>`. |
| Org still `winding_down` (grace not elapsed) | Not this runbook — a re-subscribe auto-`recover()`s it. |
| Org already `purged` | Restore reactivates the shell only; client data is unrecoverable without an export import. |

> **Precondition — entitlement first.** Restore flips the org to `active`. If the
> agency is **not** entitled again (no active platform subscription), the next
> billing reconcile will wind it right back down, and branding won't apply
> (branding is entitlement-gated). Always confirm re-subscription before a manual
> restore.

## What restore does (automatically)

| suspend() did | restore does |
|---------------|--------------|
| Deactivated verified custom domains (status `suspended`). The Cloudflare hostname is **kept** (D5: the host keeps its certificate and shows the neutral "This address is not available" page). Unverified `pending_dns` rows are left as they were. | A row that passed the TXT proof before (`verifiedAt` set) goes to **`pending_ssl`** and is re-verified at once. That checks routing only (no new TXT record, which many agencies delete after setup) and reuses the kept Cloudflare hostname, so the host goes `active` again. A legacy row whose hostname was deleted by an older suspend gets a new one from the same flow. A row never verified goes back to `pending_dns`. If another org verified the hostname meanwhile, the row falls back to `pending_dns`. |
| Reverted branding (cache cleared; entitlement gate hid it) | **Clears the brand cache** — branding re-applies automatically now the org is active **and** entitled. |
| Locked client workspaces (`clientLocked=true`) | **Left locked on purpose.** The client subs were cancelled, so unlocking would grant unbilled access. Each client's workspace unlocks when the client re-subscribes through it (see below). |
| Cancelled client subscriptions on Stripe | **Cannot be reversed.** Stripe cancellations are final. Restore **collects** the subs this suspension cancelled into a report for manual outreach. |

Restore claims an intermediate `restoring` status before doing any of this. Purge
claims a `purging` status before it deletes. The two claims exclude each other's
transient state, so a restore and a retention purge can never run on the same org
at once — no half-purged restore, no purge of a just-restored org. Restore is
idempotent; a crashed `restoring` org is re-driven by an hourly sweep (or by
re-running the script). Two live restores can't overlap either: an in-flight
`restoring` claim acts as a 1-hour lease that only a crashed (stale) restore
relinquishes.

Two hourly sweeps (`:20`) keep the machine self-healing:

- **`resumeStuckRestores`** finishes restores stranded mid-flight by a crash. It is
  deliberately **not** flag-gated — darking `saasMode` never strands a `restoring` org.
- **`restoreEntitledSuspended`** restores any suspended org that is entitled again.
  This closes the lost-wakeup: a re-subscribe that lands *during* teardown or purge
  is silently dropped by `reconcile` (no transient-state branch), and the next
  billing webhook may be a month away — the sweep picks it up within the hour.

Kill-switch semantics: the auto-purge requires **both** `dataErasure` *and*
`saasMode` — darking either pauses destruction, and the purge sweep rolls any org
stranded in `purging` back to `suspended` (restorable). A merely `past_due`
platform subscription (dunning) never triggers wind-down — offboarding starts only
once the subscription actually cancels.

## What you must do manually

1. **Client re-subscription (the big one).** Every client whose subscription was
   cancelled must re-subscribe. The restore result lists them under
   `clientSubsNeedingResubscribe` (`clientEmail` + `workspaceId`).
   > **Send each client the checkout link for their EXISTING workspace** (the
   > normal client-checkout carrying that `workspaceId`). That binds the new
   > subscription to the existing workspace and unlocks it — content intact. Do
   > **not** have them start a fresh/self-serve checkout with no workspace: that
   > provisions a **second, empty** workspace and strands their content.
   Until a client re-subscribes, their workspace stays locked.
2. **DNS re-verification (only if auto re-verify failed).** A domain left at
   `pending_ssl` is retried by the daily domain cron. A domain at `pending_dns`
   (never verified, or taken by another org) needs the agency to publish the TXT
   record again and re-verify from the domain settings page.
3. **Confirm branding renders** on the agency's custom host. The kept hostname
   usually serves at once; a re-created one can take a few minutes for SSL.

## Running a manual restore

```bash
node src/scripts/restoreOrg.js <orgId>
```

### An org stuck in `suspending` (wl-fix LIFE-6)

A suspension holds in `suspending` while a client subscription cancel keeps
failing. It can no longer wedge forever:

- If the agency is **entitled again** (re-subscribed, or comped by an admin
  plan override), the next `reconcile` or the nightly suspension run stops the
  teardown, parks the org as `suspended` and restores it (audit
  `lifecycle.suspend_aborted_entitled`).
- If the platform **lost access to the agency's Stripe account** (a 403 or
  `account_invalid`, confirmed by a failing `accounts.retrieve`), the account
  is detached like the deauthorize webhook does. Its subscriptions are left
  for the agency to cancel in its own Stripe dashboard (status `detached`).
- Any other failure is retried nightly for 7 days after the deadline, then the
  suspension finalizes anyway: the subs that could not be cancelled keep their
  status and get `endedReason: 'manual_cancel_required'`, ops get an alert,
  and the audit log has `lifecycle.suspend_retry_exhausted`. Cancel those subs
  by hand in the agency's Stripe account.
- An operator can take the org over at any time:

```bash
node src/scripts/restoreOrg.js <orgId> --from-suspending
```

The report then carries `"interruptedSuspension": true`.

### A partial purge (wl-fix LIFE-13)

The retention purge never certifies a partial delete. When any step fails (a
collection delete, or a Stripe cancel other than "already gone"), the org goes
back to `suspended` with `purgeAt` kept, the audit log gets
`lifecycle.purge_incomplete` with the failing steps, and the next nightly run
retries. A workspace whose erasure failed keeps its `Workspace` row (and a
failed-to-cancel `ClientSubscription` keeps its row) so the retry can reach it.
The same holds for the manual erase routes: they answer `500 partial` and the
owner retries.

The script prints the restore report, including any client subs needing
re-subscription. It is safe to re-run.

Example result:

```json
{
  "restored": true,
  "purged": false,
  "domainsReset": 1,
  "clientSubsNeedingResubscribe": [
    { "clientEmail": "client@acme.co", "workspaceId": "…" }
  ]
}
```

## Verifying success

- `Organization.lifecycleStatus === 'active'` and all lifecycle fields
  (`suspendAt`, `suspendedAt`, `purgeAt`, `purgedAt`, `lifecycleReason`) cleared.
- Client workspaces remain `clientLocked === true` until each client re-subscribes
  (then their workspace unlocks automatically).
- Domains reach `active` (or are `pending_dns` awaiting the agency's re-verify).
- An audit entry `lifecycle.restored` records the report.
- Clients from `clientSubsNeedingResubscribe` have re-subscribed.

## Not recoverable here

- **Purged client data** (workspaces deleted after retention). Reactivating a
  purged org gives a working but empty shell. Full data recovery needs the
  single-tenant restore below, or importing the tenant's export archive
  (Phase 18B), a separate, not-yet-built pipeline.
- **Cancelled Stripe subscriptions.** Always re-created by the client, never by us.

## Single-tenant data restore from a backup (wl-fix LIFE-16)

Use this when one org's data was erased or purged by mistake and the rest of
the database must stay as it is. It is a manual, two-person procedure.

**Before you start.** Backups (`backupService`, admin "Backups") are
`mongodump` archives written to local disk (the directory set in admin
Settings, default `<cwd>/backups`). A container restart can lose them. Copy every backup off the
server (object storage or another host) on a schedule, or this procedure has
nothing to restore from.

1. **Find the backup.** Pick the newest dump taken before the deletion. The
   audit log row `data.org_erased`, `data.workspace_erased` or
   `lifecycle.purged` has the time and the org id.
2. **Restore into a scratch database, never into production:**
   ```bash
   mongorestore --uri "$SCRATCH_URI" --nsFrom 'suparank.*' --nsTo 'scratch.*' --gzip --archive=<dump>
   ```
3. **Collect the org's ids** in the scratch database: the `organizations`
   document, its `workspaces` (`organizationId`), their `aitrackers` and
   `sitemaps` ids, and their `aithreads` ids.
4. **Export the org's documents** from scratch with `mongoexport --query`,
   collection by collection, using the scoping map in
   `src/services/deletionService.js` (it lists every collection and its scope
   field: `workspaceId`, `workspace` for brand voices and avatars, `trackerId`,
   `sitemapId`, `threadId`, `organizationId`). Skip `auditlogs` (production
   kept them) and anything the agency re-created since.
5. **Check for collisions** in production: unique keys (`domains.hostname`,
   `workspaces.workspaceNumber`, `invites` org+email, `reportshares.tokenHash`).
   Drop or rename what collides, and never restore `sessions`, `resettokens`
   or `verificationcodes`.
6. **Import into production** with `mongoimport --mode=insert` (never upsert
   over live documents), workspaces and the org last so nothing is reachable
   half-imported.
7. **External state is not in the dump.** Stored files (B2 `images/<ws>/`,
   `brand-voice/<ws>/`) were deleted by a manual erasure: restore them from
   the bucket's version history if it still has them. Cloudflare hostnames and
   the Brevo sender domain are re-created by re-verifying from the agency's
   settings. Stripe subscriptions cannot be restored.
8. **Record it**: an audit note on the org and a support ticket with the
   backup name, the collections and the counts imported.
