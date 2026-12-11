/**
 * Tenant restore service (Phase 18D) — bring a SUSPENDED (not yet purged) agency
 * org back to 'active', reversing the teardown that lifecycleService.suspend did.
 * See docs/tenant-restore-runbook.md for the operator runbook.
 *
 * What suspend() did → what restore reverses:
 *   _deactivateDomains     → verified suspended domains go to pending_ssl and are
 *                            re-verified. The Cloudflare hostname was kept (D5),
 *                            so no new TXT proof is needed. A legacy row whose
 *                            hostname was deleted gets a new one from the
 *                            normal verifyDomain flow.
 *   _revertBrand           → clear the brand cache; branding re-applies AUTOMATICALLY
 *                            once the org is active AND entitled again
 *   _lockClientWorkspaces  → NOT reversed here. Client subs were cancelled, so the
 *                            workspaces stay locked (unlocking would grant unbilled
 *                            access). Each client unlocks their workspace by
 *                            re-subscribing THROUGH it — the checkout binds the new
 *                            sub and reconcileWorkspaceLock unlocks it, reusing the
 *                            same workspace (no duplicate, no unbilled access).
 *   _cancelClientSubs      → NOT auto-reversible. Stripe subscriptions were
 *                            cancelled; each client must re-subscribe. Restore
 *                            collects the ones this suspension cancelled into a
 *                            report for manual outreach.
 *
 * Trigger paths:
 *   - reconcile() auto-restores when a suspended org regains entitlement (re-subscribe)
 *   - operators can run scripts/restoreOrg.js for support-initiated restores
 *
 * A PURGED org (past retention, client workspaces deleted in Phase 18C) can still
 * be reactivated as a fresh shell, but its client data is gone — restore reports
 * purged:true and unlocks/collects nothing. Recovering purged data requires
 * importing an export archive (Phase 18B), which is out of scope here.
 *
 * Self-gates on saasMode; inert while the flag is dark.
 */

const Organization = require('../models/Organization');
const Domain = require('../models/Domain');
const ClientSubscription = require('../models/ClientSubscription');
const flagService = require('./flagService');
const brandService = require('./brandService');
const domainService = require('./domainService');
const auditService = require('./auditService');

const STALE_RESTORE_MS = 60 * 60 * 1000; // resume a 'restoring' org stuck > 1h

async function _step(label, fn) {
  try {
    await fn();
  } catch (err) {
    console.error(`[restore] step "${label}" failed:`, err.message);
  }
}

/**
 * Reverse _deactivateDomains and attempt an immediate re-verify.
 *
 * BE-DOM: a suspended row that passed the TXT proof before (verifiedAt set)
 * goes back to 'pending_ssl', so verifyDomain checks routing only and does not
 * ask for the TXT record again (many agencies delete it after setup). Its
 * Cloudflare hostname is kept and reused: _advance re-reads it, and re-creates
 * it only when Cloudflare no longer has it. A row never verified goes back to
 * 'pending_dns'. A failed re-verify leaves the row for the agency (or the
 * daily cron) to finish.
 *
 * 'suspended' still claims the hostname (D24), so nobody else can have
 * verified it meanwhile. A displaced row is no longer 'suspended' and is not
 * picked up here. The 11000 fallback covers a race anyway.
 */
async function _restoreDomains(orgId, report) {
  const domains = await Domain.find({ organizationId: orgId, status: 'suspended' });
  report.domainsReset = 0;
  for (const d of domains) {
    const verified = Boolean(d.verifiedAt);
    d.status = verified ? 'pending_ssl' : 'pending_dns';
    d.statusDetail = verified
      ? 'Restored. Reconnecting the branded address.'
      : 'Restored. Add the verification record to reconnect this address.';
    try {
      await d.save();
    } catch (err) {
      if (err?.code !== 11000) throw err;
      // Another org holds the hostname now: this org has to prove it again.
      d.status = 'pending_dns';
      d.cloudflareId = ''; // the holder adopted the hostname (same as _claimHostname)
      d.statusDetail = 'This address is in use by another organization. Add the verification record to reconnect it.';
      await d.save();
    }
    report.domainsReset += 1;
    try {
      await domainService.verifyDomain(d._id);
    } catch (err) {
      console.error(`[restore] re-verify failed for ${d.hostname} (agency can re-verify manually):`, err.message);
    }
  }
  domainService.clearDomainCache();
}

/** Collect the client subs THIS suspension cancelled — they cannot be un-cancelled
 *  on Stripe, so each client must re-subscribe. Scoped to canceledAt >= the
 *  wind-down start (R2-12) so long-departed clients aren't listed for
 *  re-subscription. Surfaced for manual outreach. */
async function _collectCanceledSubs(orgId, since, report) {
  const filter = { organizationId: orgId, status: 'canceled' };
  if (since) filter.canceledAt = { $gte: since };
  const subs = await ClientSubscription.find(filter).select('clientEmail workspaceId').lean();
  report.clientSubsNeedingResubscribe = subs.map((s) => ({
    clientEmail: s.clientEmail || null,
    workspaceId: s.workspaceId ? String(s.workspaceId) : null,
  }));
}

/**
 * Restore a suspended org. Returns a report (never throws for expected states).
 */
async function restoreSuspendedOrg(orgId, { allowSuspending = false } = {}) {
  if (!orgId) return { restored: false, reason: 'no_org' };

  const current = await Organization.findById(orgId).select('lifecycleStatus purgedAt').lean();
  if (!current) return { restored: false, reason: 'not_found' };
  // LIFE-6: an operator may take over an org held in 'suspending' (a client
  // sub cancel that keeps failing). Only on explicit request (restoreOrg.js
  // --from-suspending): the automatic paths go through lifecycle.suspend(),
  // which parks an entitled 'suspending' org as 'suspended' first.
  const startable = allowSuspending ? ['suspended', 'restoring', 'suspending'] : ['suspended', 'restoring'];
  if (!startable.includes(current.lifecycleStatus)) {
    return { restored: false, reason: 'not_suspended', lifecycleStatus: current.lifecycleStatus };
  }

  // STARTING a new restore (from 'suspended') requires the flag. FINISHING an
  // in-flight 'restoring' is deliberately NOT flag-gated: darking saasMode must
  // never strand an org in a transient state (recovery to 'active' is always
  // possible). Dark-safe: while dark no org can ever ENTER 'restoring'. An
  // operator takeover of 'suspending' is not flag-gated either (it only
  // un-wedges an org).
  if (current.lifecycleStatus === 'suspended' && !(await flagService.isFlagLive('saasMode'))) {
    return { restored: false, skipped: 'dark' };
  }

  // Atomic claim suspended→restoring BEFORE any reversal work, so the retention
  // purge (which targets 'suspended') cannot fire mid-restore. LEASE semantics:
  // an in-flight 'restoring' (fresh updatedAt) is NOT re-claimable — that would
  // let two live restores run the reversal concurrently and clobber each other's
  // cloudflareId writes. Only a STALE 'restoring' (crashed; > STALE_RESTORE_MS)
  // can be re-claimed; the claim's own $set bumps updatedAt, renewing the lease.
  const claimed = await Organization.findOneAndUpdate(
    {
      _id: orgId,
      $or: [
        { lifecycleStatus: 'suspended' },
        { lifecycleStatus: 'restoring', updatedAt: { $lt: new Date(Date.now() - STALE_RESTORE_MS) } },
        ...(allowSuspending ? [{ lifecycleStatus: 'suspending' }] : []),
      ],
    },
    { $set: { lifecycleStatus: 'restoring' } },
    { new: true }
  );
  if (!claimed) return { restored: false, reason: 'claim_lost' };

  const purged = !!claimed.purgedAt;
  const report = { purged, clientSubsNeedingResubscribe: [] };
  if (current.lifecycleStatus === 'suspending') report.interruptedSuspension = true;

  // Reactivate the agency's own infrastructure (domains + branding) in both cases.
  await _step('restore domains', () => _restoreDomains(orgId, report));
  await _step('reapply brand', () => brandService.clearBrandCache(orgId));
  if (!purged) {
    // Data is intact. Client workspaces stay LOCKED (subs cancelled) — clients
    // unlock them by re-subscribing. Collect those subs for manual outreach.
    // R2-12: suspend() cancels the client subs BEFORE it stamps suspendedAt
    // (and the LIFE-5 parked and retry-exhausted paths stamp it even later),
    // so suspendedAt as the lower bound missed every sub this suspension
    // cancelled. The wind-down start precedes every cancel of this
    // suspension, the same bound _notifySuspended uses.
    const since = claimed.windDownStartedAt || claimed.suspendAt || claimed.suspendedAt || null;
    await _step('collect cancelled client subs', () => _collectCanceledSubs(orgId, since, report));
  }
  // (purged: client workspaces + subs are gone — nothing to collect.)

  // Finalize restoring→active, clearing every lifecycle field (incl. purgedAt).
  const done = await Organization.findOneAndUpdate(
    { _id: orgId, lifecycleStatus: 'restoring' },
    {
      $set: {
        lifecycleStatus: 'active',
        lifecycleReason: null,
        windDownStartedAt: null,
        suspendAt: null,
        suspendedAt: null,
        purgeAt: null,
        purgedAt: null,
      },
    },
    { new: true }
  );
  if (!done) return { restored: false, reason: 'finalize_lost' };

  auditService.record({
    organizationId: orgId,
    action: 'lifecycle.restored',
    resourceId: orgId,
    meta: report,
  });
  return { restored: true, ...report };
}

/**
 * Cron/boot sweep: re-drive orgs stuck in 'restoring' (a crash between the claim
 * and the finalize would otherwise strand them — no other sweep targets
 * 'restoring', and the tenant surface stays down while non-active). Only picks
 * orgs stale > STALE_RESTORE_MS so it never collides with an in-flight restore.
 * Deliberately NOT flag-gated: it only FINISHES in-flight restores (none can
 * exist unless saasMode was live), and darking the flag must not strand them.
 */
async function resumeStuckRestores(now = new Date()) {
  const cutoff = new Date(now.getTime() - STALE_RESTORE_MS);
  const stuck = await Organization.find({ lifecycleStatus: 'restoring', updatedAt: { $lt: cutoff } })
    .select('_id').lean();
  let resumed = 0;
  for (const o of stuck) {
    try {
      const r = await restoreSuspendedOrg(o._id);
      if (r.restored) resumed++;
    } catch (err) {
      console.error(`[restore] resume failed for org ${o._id}:`, err.message);
    }
  }
  return { resumed, stuck: stuck.length };
}

/**
 * Cron sweep: restore any SUSPENDED org that is entitled again. Closes the
 * lost-wakeup: reconcile() has no branch for the transient 'suspending'/'purging'
 * states, so a re-subscribe landing mid-teardown/mid-purge is silently dropped —
 * and nothing re-fires reconcile until the next subscription webhook (~a billing
 * cycle away). This sweep picks the org up within the hour of it settling to
 * 'suspended'. Self-gates on saasMode (it STARTS new restores). Cheap: suspended
 * orgs are rare, and the entitlement check is one query each.
 */
async function restoreEntitledSuspended() {
  if (!(await flagService.isFlagLive('saasMode'))) return { restored: 0, skipped: 'dark' };
  const suspended = await Organization.find({ lifecycleStatus: 'suspended' }).select('_id').lean();
  let restored = 0;
  for (const o of suspended) {
    try {
      if (!(await brandService.isSaasModeEntitled(o._id))) continue;
      const r = await restoreSuspendedOrg(o._id);
      if (r.restored) restored++;
    } catch (err) {
      console.error(`[restore] entitled-suspended sweep failed for org ${o._id}:`, err.message);
    }
  }
  return { restored, checked: suspended.length };
}

module.exports = { restoreSuspendedOrg, resumeStuckRestores, restoreEntitledSuspended };
