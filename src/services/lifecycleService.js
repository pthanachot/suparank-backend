/**
 * Tenant lifecycle service (Phase 18A) — agency offboarding state machine.
 *
 * When an agency cancels or downgrades off the agency tier it loses its
 * white-label / SaaS entitlement. Rather than yank the rug on the agency's own
 * paying clients, we run a graceful offboarding:
 *
 *   active ──(entitlement lost, has live clients)──▶ winding_down
 *   winding_down ──(re-subscribes within grace)────▶ active        (recover)
 *   winding_down ──(GRACE_DAYS elapse)─────────────▶ suspended     (teardown)
 *
 * On suspend the tenant surface is torn down — custom domains deactivated (so a
 * suspended agency's branded host stops resolving), brand reverts to the platform
 * default, client workspaces are locked, and client subscriptions on the agency's
 * connected account are cancelled — but DATA IS RETAINED (RETENTION_DAYS) for
 * export/restore before it becomes purge-eligible (Phase 18C).
 *
 * DARK-SAFE: every entry point (reconcile / startWindDown / runDueSuspensions)
 * short-circuits unless `saasMode` is live. With the flag dark no org ever leaves
 * 'active', so every lifecycle gate elsewhere (signup blocking, access) is inert
 * and the system is byte-identical to pre-Phase-18. Recovery is deliberately NOT
 * flag-gated (restoring a stuck org to 'active' must always be possible).
 *
 * wl-fix:
 *  - LIFE-5: suspend() re-checks entitlement from a fresh tier read first. An
 *    org that is entitled again (comp, re-subscribe, a lost reconcile) is
 *    recovered instead of suspended, and a held 'suspending' org stops tearing
 *    down and is handed to restore. reconcileMismatched() is the daily sweep
 *    that re-runs reconcile for every org whose state may disagree with its
 *    entitlement (wire it before the 03:15 suspension run).
 *  - LIFE-6: a cancel that fails because the platform lost access to the
 *    agency's Stripe account (confirmed by a failing accounts.retrieve) is not
 *    retried: the account is detached like the deauthorize webhook does, and
 *    its subs are left for the agency to cancel in Stripe. Other failures are
 *    retried for at most SUSPEND_RETRY_DAYS, then the suspension finalizes,
 *    the subs are flagged (endedReason 'manual_cancel_required') and ops are
 *    alerted. A 401 (the platform's own key) stays transient.
 *  - LIFE-12 / BIL-6 / EML-5 / RBR-12 / BRD-14: wind-down, suspension and
 *    pre-purge notices. Clients (client subscriptions AND client-role members)
 *    get the agency's own name from its stored BrandConfig (never the resolved
 *    brand, never "Your provider"), with Reply-To the agency's support email
 *    or owner email. The agency owner gets a platform-branded notice (D14:
 *    SupaRank's own plan emails) with the deadline and the export prompt.
 */

const Organization = require('../models/Organization');
const ClientSubscription = require('../models/ClientSubscription');
const Workspace = require('../models/Workspace');
const Domain = require('../models/Domain');
const Subscription = require('../models/Subscription');
const User = require('../models/User');
const OrgMember = require('../models/OrgMember');
const WorkspaceMember = require('../models/WorkspaceMember');
const flagService = require('./flagService');
const tierService = require('./tierService');
const brandService = require('./brandService');
const domainService = require('./domainService');
const auditService = require('./auditService');
const stripeService = require('./stripeService');
const emailService = require('../utils/emailService');
const { htmlEscape, subjectSafe } = require('../utils/htmlEscape');

const DAY_MS = 24 * 60 * 60 * 1000;
const GRACE_DAYS = 30; // winding_down → suspended
const RETENTION_DAYS = 90; // suspended → purge-eligible (Phase 18C)
const SUSPEND_RETRY_DAYS = 7; // LIFE-6: stop holding 'suspending' after this many days past suspendAt
const PRE_PURGE_NOTICE_DAYS = 7; // LIFE-12: warn the agency this long before the purge

// Client subs in one of these statuses are the ones worth cancelling on suspend.
// Same list as clientBilling.LIVE_STATUSES: Connect 'unpaid' is its own status
// now and a Stripe sub in it still exists (BE-SAAS).
const CANCELABLE_SUB_STATUSES = ['active', 'trialing', 'past_due', 'incomplete', 'paused', 'unpaid'];
// A sub in one of these statuses is a genuinely LIVE client (used by the trigger).
const LIVE_SUB_STATUSES = ['active', 'trialing', 'past_due'];

// ─── Predicate: does this agency actually have clients to offboard? ──

/**
 * True if the org has at least one client subscription OR one client-provisioned
 * workspace. Trigger scope decision (2026-07-06): an agency that subscribed but
 * never onboarded a client just loses entitlement quietly — no grace ceremony.
 */
async function hasLiveClientAssets(orgId) {
  const sub = await ClientSubscription.findOne({
    organizationId: orgId,
    status: { $in: LIVE_SUB_STATUSES },
  }).select('_id').lean();
  if (sub) return true;
  const ws = await Workspace.findOne({
    organizationId: orgId,
    clientProvisionedSubId: { $type: 'string' },
  }).select('_id').lean();
  return !!ws;
}

// ─── Transitions ────────────────────────────────────────────────────

/**
 * active → winding_down. Idempotent; no-ops when the flag is dark, the org is
 * already past 'active', or the agency has no live client assets.
 */
async function startWindDown(orgId, reason = 'entitlement_lost') {
  if (!(await flagService.isFlagLive('saasMode'))) return null;
  if (!(await hasLiveClientAssets(orgId))) return null; // nothing to offboard

  // Atomic claim active→winding_down. The conditional filter makes this
  // idempotent under concurrent webhooks: only the caller that flips the status
  // gets a non-null result and therefore notifies clients + audits exactly once.
  const now = new Date();
  const org = await Organization.findOneAndUpdate(
    { _id: orgId, lifecycleStatus: 'active' },
    {
      $set: {
        lifecycleStatus: 'winding_down',
        lifecycleReason: reason,
        windDownStartedAt: now,
        suspendAt: new Date(now.getTime() + GRACE_DAYS * DAY_MS),
        suspendedAt: null,
        purgeAt: null,
      },
    },
    { new: true }
  );
  if (!org) return null; // already offboarding, or a concurrent caller won the claim

  // BRD-14: the brand cache holds the org meta for 60 s. Drop it so the grace
  // (D5: winding_down keeps the white-label) applies at once, before the
  // notices below resolve the sender identity.
  _clearBrandCache(orgId);

  auditService.record({
    organizationId: orgId,
    action: 'lifecycle.wind_down_started',
    resourceId: orgId,
    meta: { reason, graceDays: GRACE_DAYS, suspendAt: org.suspendAt },
  });

  // Best-effort: tell the agency + their clients. Never blocks the transition.
  _notifyWindDown(org).catch((err) =>
    console.error('[lifecycle] wind-down notification failed:', err.message)
  );

  return org;
}

/**
 * winding_down → active. The agency re-subscribed within grace. Not flag-gated —
 * recovering a stuck org must always work.
 */
async function recover(orgId) {
  // Atomic claim winding_down→active (idempotent under concurrency).
  const org = await Organization.findOneAndUpdate(
    { _id: orgId, lifecycleStatus: 'winding_down' },
    { $set: { lifecycleStatus: 'active', lifecycleReason: null, windDownStartedAt: null, suspendAt: null } },
    { new: true }
  );
  if (!org) return null;
  _clearBrandCache(orgId);

  auditService.record({
    organizationId: orgId,
    action: 'lifecycle.recovered',
    resourceId: orgId,
  });
  return org;
}

function _clearBrandCache(orgId) {
  try {
    brandService.clearBrandCache(orgId);
  } catch (err) {
    console.error('[lifecycle] brand cache clear failed:', err.message);
  }
}

/**
 * winding_down → suspended. Grace expired: tear down the tenant surface but keep
 * the data. Each teardown step is isolated (one failure never blocks the others
 * or the status transition).
 */
/** LIFE-5: entitlement from a FRESH tier read. Dunning (past_due) counts as
 *  entitled, the same rule reconcile uses. */
async function _entitledNow(orgId) {
  try {
    tierService.clearTierCache();
  } catch (err) {
    console.error('[lifecycle] tier cache clear failed:', err.message);
  }
  if (await brandService.isSaasModeEntitled(orgId)) return true;
  return _inDunningGrace(orgId);
}

/**
 * True while a platform subscription of the org is past_due AND still inside
 * the bounded dunning grace (the D4 paid rule, tierService.paidStatusQuery /
 * isPaidSubscription). A subscription Stripe leaves past_due forever stops
 * counting once the grace ends, so wind-down still starts.
 */
async function _inDunningGrace(orgId, now = new Date()) {
  // paidStatusQuery is (active|trialing) OR (past_due within the grace); the
  // top-level status narrows it to the dunning branch only.
  return !!(await Subscription.exists({ organizationId: orgId, ...tierService.paidStatusQuery(now), status: 'past_due' }));
}

async function suspend(orgId) {
  // LIFE-5: never suspend an org that is entitled again (an admin comp, a
  // re-subscribe whose fire-and-forget reconcile was lost). The cancellations
  // below cannot be undone.
  if (await _entitledNow(orgId)) {
    if (await recover(orgId)) return null; // winding_down → active
    // A held 'suspending' org: stop tearing down (its remaining client subs
    // may keep billing, which is right for an entitled agency) and hand it to
    // restore, which reverses what the teardown already did.
    const now = new Date();
    const parked = await Organization.findOneAndUpdate(
      { _id: orgId, lifecycleStatus: 'suspending' },
      { $set: { lifecycleStatus: 'suspended', suspendAt: null, suspendedAt: now, purgeAt: new Date(now.getTime() + RETENTION_DAYS * DAY_MS) } },
      { new: true }
    );
    if (parked) {
      auditService.record({ organizationId: orgId, action: 'lifecycle.suspend_aborted_entitled', resourceId: orgId });
      try {
        await require('./restoreService').restoreSuspendedOrg(orgId);
      } catch (err) {
        console.error(`[lifecycle] restore after aborted suspension failed for ${orgId}:`, err.message);
      }
    }
    return null;
  }

  // Atomically claim the org into the transient 'suspending' state BEFORE any
  // teardown. Because recover() requires 'winding_down', once we hold 'suspending'
  // a concurrent re-subscribe can no longer flip the org back to 'active'
  // mid-teardown and strand cancelled subs / dead domains under an active org.
  // The {$in: [winding_down, suspending]} filter also re-claims a crashed
  // 'suspending' org so the cron can re-drive it.
  const claimed = await Organization.findOneAndUpdate(
    { _id: orgId, lifecycleStatus: { $in: ['winding_down', 'suspending'] } },
    { $set: { lifecycleStatus: 'suspending' } },
    { new: true }
  );
  if (!claimed) return null; // active / already suspended / gone → nothing to do

  // Teardown runs while 'suspending', and every step is idempotent, so a crash
  // leaves the org 'suspending' and the next runDueSuspensions re-drives it — a
  // partial teardown is never stranded. (Order-independent, each best-effort.)
  // Pessimistic default: if the cancel step THROWS we don't know what remains,
  // so hold 'suspending' and let the daily re-drive retry.
  let cancelsPendingRetry = 1;
  await _step('cancel client subscriptions', async () => { cancelsPendingRetry = await _cancelClientSubs(claimed); });
  await _step('lock client workspaces', () => _lockClientWorkspaces(orgId));
  // LIFE-1 (BE-BIL): client-billed workspaces and client logins are exempt
  // from capacity locks while their client sub is live. The subs were just
  // canceled, so re-run the lock pass: the agency's lower tier now applies.
  await _step('apply capacity locks', () => require('./downgradeService').applyLocksForOrg(orgId));
  await _step('deactivate custom domains', () => _deactivateDomains(orgId));
  await _step('revert brand', () => _revertBrand(orgId));

  // A transiently-failed Stripe cancel means a client sub is STILL BILLING. Do
  // not finalize — staying 'suspending' keeps the org in the daily re-drive,
  // which is the only thing that actually retries the cancel. (Everything else
  // is already torn down; the retry re-runs idempotent steps.)
  if (cancelsPendingRetry > 0) {
    // LIFE-6: cap the hold. After SUSPEND_RETRY_DAYS past the deadline the
    // suspension finalizes, the still-live subs are flagged for manual
    // cancellation and ops are alerted, so the org can never wedge here.
    const deadline = claimed.suspendAt ? new Date(claimed.suspendAt).getTime() : null;
    const exhausted = deadline !== null && Date.now() - deadline > SUSPEND_RETRY_DAYS * DAY_MS;
    if (!exhausted) {
      console.error(`[lifecycle] suspend for org ${orgId} held in 'suspending': ${cancelsPendingRetry} client sub cancel(s) pending retry`);
      return null;
    }
    await _step('flag uncancelled client subscriptions', () => _flagManualCancel(orgId));
    auditService.record({
      organizationId: orgId,
      action: 'lifecycle.suspend_retry_exhausted',
      resourceId: orgId,
      meta: { pendingCancels: cancelsPendingRetry, retryDays: SUSPEND_RETRY_DAYS },
    });
    _alertOps('suspend_retry_exhausted', `org=${orgId} pending=${cancelsPendingRetry}`);
  }

  // Finalize suspending→suspended. Under a concurrent suspend both run the
  // (idempotent) teardown but only the winner finalizes + audits. suspendAt is
  // cleared as hygiene (it has served its purpose; a stale past deadline on a
  // suspended org is a trap for any future sweep that forgets the status filter).
  const now = new Date();
  const done = await Organization.findOneAndUpdate(
    { _id: orgId, lifecycleStatus: 'suspending' },
    { $set: { lifecycleStatus: 'suspended', suspendAt: null, suspendedAt: now, purgeAt: new Date(now.getTime() + RETENTION_DAYS * DAY_MS) } },
    { new: true }
  );
  if (!done) return null;

  auditService.record({
    organizationId: orgId,
    action: 'lifecycle.suspended',
    resourceId: orgId,
    meta: { retentionDays: RETENTION_DAYS, purgeAt: done.purgeAt },
  });
  // LIFE-12: tell the agency and its clients. Never blocks.
  _notifySuspended(done).catch((err) =>
    console.error('[lifecycle] suspension notification failed:', err.message)
  );
  return done;
}

// ─── Reconcile-from-state (called after platform-billing changes) ───

/**
 * Reconcile an org's lifecycle from its CURRENT entitlement — the codebase's
 * preferred pattern over event deltas (mirrors reconcileWorkspaceLock). Called
 * after a platform subscription change re-evaluates the tier:
 *   entitled again while winding_down → recover
 *   entitled again while suspended    → restore (Phase 18D; reverses teardown)
 *   not entitled while active         → startWindDown (which self-gates on assets)
 */
async function reconcile(orgId) {
  if (!orgId) return;
  if (!(await flagService.isFlagLive('saasMode'))) return;

  const org = await Organization.findById(orgId).select('lifecycleStatus').lean();
  if (!org) return;

  const entitled = await brandService.isSaasModeEntitled(orgId);
  if (entitled && org.lifecycleStatus === 'winding_down') return recover(orgId);
  if (entitled && org.lifecycleStatus === 'suspended') {
    // A re-subscribe after suspension auto-restores the tenant (lazy-required to
    // avoid a load-order cycle). Purged orgs reactivate as a fresh shell.
    return require('./restoreService').restoreSuspendedOrg(orgId);
  }
  if (!entitled && org.lifecycleStatus === 'active') {
    // Dunning grace: a merely past_due platform sub (card declined, Stripe is
    // retrying) must NOT trigger offboarding — startWindDown emails every client
    // a "your provider is winding down" notice, and recover() sends no
    // retraction. Wind down only once the sub actually cancels (or is gone);
    // Stripe's dunning either recovers the payment or moves the sub to
    // canceled/unpaid, which lands back here without the past_due guard.
    // The grace is bounded (BE-BIL): past it, the org winds down.
    if (await _inDunningGrace(orgId)) return;
    return startWindDown(orgId, 'entitlement_lost');
  }
  // LIFE-6: a held 'suspending' org that is entitled again is handed to
  // suspend(), which stops the teardown and restores it.
  if (entitled && org.lifecycleStatus === 'suspending') return suspend(orgId);
  // 'purging' / 'restoring' (and an unentitled 'suspending'): transient. A
  // re-subscribe landing mid-transient is picked up by the hourly
  // restoreEntitledSuspended sweep once the org settles to 'suspended'.
}

/**
 * Cron/boot sweep: suspend every org whose grace has elapsed. Returns a count.
 */
async function runDueSuspensions(now = new Date()) {
  if (!(await flagService.isFlagLive('saasMode'))) return { suspended: 0, skipped: 'dark' };

  const due = await Organization.find({
    // 'suspending' too: re-drive an org whose teardown was interrupted by a crash.
    lifecycleStatus: { $in: ['winding_down', 'suspending'] },
    suspendAt: { $lte: now },
  }).select('_id').lean();

  let suspended = 0;
  for (const o of due) {
    try {
      if (await suspend(o._id)) suspended++; // null = held for retry / lost claim
    } catch (err) {
      console.error(`[lifecycle] suspend failed for org ${o._id}:`, err.message);
    }
  }
  return { suspended, due: due.length };
}

/**
 * LIFE-5 daily sweep (run it BEFORE runDueSuspensions): re-run reconcile for
 * every org whose lifecycle may disagree with its entitlement. Covers a lost
 * fire-and-forget reconcile and admin plan changes. Flag-gated by reconcile.
 */
async function reconcileMismatched() {
  if (!(await flagService.isFlagLive('saasMode'))) return { checked: 0, skipped: 'dark' };
  const offboarding = await Organization.find({
    lifecycleStatus: { $in: ['winding_down', 'suspending', 'suspended'] },
  }).select('_id').lean();
  // Active orgs that still have live clients: a lost wind-down trigger.
  const withClients = await ClientSubscription.distinct('organizationId', { status: { $in: LIVE_SUB_STATUSES } });
  const ids = new Map();
  for (const o of offboarding) ids.set(String(o._id), o._id);
  for (const id of withClients || []) if (id) ids.set(String(id), id);
  let checked = 0;
  for (const id of ids.values()) {
    try {
      tierService.clearTierCache();
      await reconcile(id);
      checked++;
    } catch (err) {
      console.error(`[lifecycle] reconcile sweep failed for org ${id}:`, err.message);
    }
  }
  return { checked };
}

/**
 * LIFE-12 daily: warn the agency owner PRE_PURGE_NOTICE_DAYS before the
 * retention purge erases its client workspaces. Runs only when the purge
 * itself can run (dataErasure AND saasMode). One notice per suspension
 * (tracked in the audit log, which outlives the window).
 */
async function runPrePurgeNotices(now = new Date()) {
  const live = (await flagService.isFlagLive('dataErasure')) && (await flagService.isFlagLive('saasMode'));
  if (!live) return { notified: 0, skipped: 'dark' };
  const AuditLog = require('../models/AuditLog');
  const soon = new Date(now.getTime() + PRE_PURGE_NOTICE_DAYS * DAY_MS);
  const due = await Organization.find({
    lifecycleStatus: 'suspended',
    purgeAt: { $ne: null, $gt: now, $lte: soon },
  }).select('_id name ownerId purgeAt suspendedAt').lean();
  let notified = 0;
  for (const org of due) {
    try {
      const since = org.suspendedAt || new Date(now.getTime() - RETENTION_DAYS * DAY_MS);
      const sent = await AuditLog.exists({ organizationId: org._id, action: 'lifecycle.pre_purge_notice', createdAt: { $gte: since } });
      if (sent) continue;
      await _sendOwnerNotice(org, {
        subject: 'Your client workspace data will be deleted soon',
        paragraphs: [
          `Your client workspace data will be deleted on ${_date(org.purgeAt)}.`,
          'Export your data before then if you want to keep it.',
          'Renew your plan before that date to keep everything.',
        ],
      });
      auditService.record({ organizationId: org._id, action: 'lifecycle.pre_purge_notice', resourceId: org._id, meta: { purgeAt: org.purgeAt } });
      notified++;
    } catch (err) {
      console.error(`[lifecycle] pre-purge notice failed for org ${org._id}:`, err.message);
    }
  }
  return { notified, due: due.length };
}

// ─── Teardown steps (internal, best-effort) ─────────────────────────

async function _step(label, fn) {
  try {
    await fn();
  } catch (err) {
    console.error(`[lifecycle] suspend step "${label}" failed:`, err.message);
  }
}

/** Cancel the agency's client subscriptions on ITS connected account.
 *  Returns the number of subs left cancelable due to a TRANSIENT Stripe failure —
 *  the caller must NOT finalize the suspension while any remain (staying
 *  'suspending' is what makes the daily re-drive actually retry the cancel). */
async function _cancelClientSubs(org) {
  const subs = await ClientSubscription.find({
    organizationId: org._id,
    status: { $in: CANCELABLE_SUB_STATUSES },
  });
  let retryLater = 0;
  const lostAccounts = new Set();
  for (const cs of subs) {
    if (cs.stripeSubscriptionId) {
      const acct = cs.connectedAccountId || org.stripeConnectAccountId;
      if (!acct) {
        // We have a live Stripe sub but no connected account to route the cancel
        // through — do NOT mark it canceled locally (that would strand a
        // still-billing sub outside the retry set). Leave it for manual handling;
        // this does not block the finalize (it would never succeed on retry).
        console.error(`[lifecycle] no connected account to cancel sub ${cs.stripeSubscriptionId}; left cancelable for manual handling`);
        continue;
      }
      if (lostAccounts.has(acct)) continue; // detached below: the agency cancels in Stripe
      try {
        await stripeService.stripe.subscriptions.cancel(
          cs.stripeSubscriptionId,
          stripeService.connectedAccountOptions(acct)
        );
      } catch (err) {
        // resource_missing / 404 = already gone on Stripe → safe to finalize
        // locally. Any OTHER error (network / 5xx / rate-limit) is TRANSIENT:
        // leave the sub cancelable so the re-drive retries; do NOT mark canceled.
        if (err?.code !== 'resource_missing' && err?.statusCode !== 404) {
          // LIFE-6: the platform lost access to this connected account. That
          // never heals by retrying: detach the account (same as the
          // deauthorize webhook) and leave its subs to the agency.
          if (_isAccountRefusal(err) && (await _accountUnreachable(acct))) {
            lostAccounts.add(acct);
            console.error(`[lifecycle] connected account ${acct} is no longer reachable; detaching it (subs left for manual handling)`);
            continue;
          }
          console.error(`[lifecycle] Stripe cancel failed (will retry) for sub ${cs.stripeSubscriptionId}:`, err.message);
          retryLater++;
          continue;
        }
      }
    }
    cs.status = 'canceled';
    cs.canceledAt = new Date();
    await cs.save();
  }
  if (lostAccounts.size) {
    try {
      await require('./clientBilling').handleAccountDeauthorized(org, { source: 'lifecycle_suspend' });
    } catch (err) {
      console.error('[lifecycle] detaching the unreachable connected account failed:', err.message);
      retryLater++; // could not record the detach: keep holding and retry
    }
  }
  return retryLater;
}

/** A per-account refusal (403 / permission / account_invalid). A 401 is the
 *  PLATFORM key failing for every org at once: that stays transient. */
function _isAccountRefusal(err) {
  if (!err) return false;
  if (err.statusCode === 401 || err.type === 'StripeAuthenticationError') return false;
  return err.statusCode === 403 || err.type === 'StripePermissionError' || err.code === 'account_invalid';
}

/** Confirm the refusal: the account itself can no longer be read. */
async function _accountUnreachable(acct) {
  try {
    await stripeService.stripe.accounts.retrieve(acct);
    return false;
  } catch (err) {
    if (err?.statusCode === 401 || err?.type === 'StripeAuthenticationError') return false;
    return true;
  }
}

/** LIFE-6: subs still live after the retry cap. Status is left as is (they
 *  may still bill on the agency's account); the reason is recorded. */
async function _flagManualCancel(orgId) {
  await ClientSubscription.updateMany(
    { organizationId: orgId, status: { $in: CANCELABLE_SUB_STATUSES } },
    { $set: { endedReason: 'manual_cancel_required' } }
  );
}

function _alertOps(cause, detail) {
  try {
    return require('./clientBilling').alertOps(cause, detail);
  } catch (err) {
    console.error('[lifecycle] ops alert failed:', err.message);
    return null;
  }
}

/** Lock every client-provisioned workspace (suspend-not-delete). */
async function _lockClientWorkspaces(orgId) {
  await Workspace.updateMany(
    { organizationId: orgId, clientProvisionedSubId: { $type: 'string' }, clientLocked: { $ne: true } },
    { $set: { clientLocked: true, clientLockedAt: new Date() } }
  );
}

/**
 * Deactivate custom domains so the agency's branded host stops resolving.
 *
 * D5 (BE-DOM): the Cloudflare hostname is KEPT. The host must keep its SSL
 * certificate to show the neutral "This address is not available" page, and
 * restore re-activates the same hostname without a new TXT proof. The
 * retention purge keeps it as well (R2-11: it erases client data only and
 * restore works after it). Only a full org deletion (C6 teardownOrganization,
 * C3 removeAllForOrg) deletes it.
 *
 * Only verified rows (pending_ssl, active, failed) become 'suspended'. A
 * pending_dns row never resolved and cannot verify while unentitled; it is
 * left alone (the daily cron purges stale pending claims). Suspending it
 * would also make it claim a hostname another org may hold.
 */
const SUSPENDABLE_DOMAIN_STATUSES = ['pending_ssl', 'active', 'failed'];

async function _deactivateDomains(orgId) {
  const domains = await Domain.find({
    organizationId: orgId,
    status: { $in: SUSPENDABLE_DOMAIN_STATUSES },
  });
  for (const d of domains) {
    // Stop host→org resolution (resolveOrgByHost only matches 'active').
    d.status = 'suspended';
    d.statusDetail = 'Agency offboarded: domain deactivated';
    await d.save();
  }
  domainService.clearDomainCache();
}

/** Brand reverts automatically via the entitlement gate; just drop the cache. */
async function _revertBrand(orgId) {
  brandService.clearBrandCache(orgId);
}

// ─── Notifications (best-effort) ────────────────────────────────────

// Injectable for tests: with no database the lookups would hang on mongoose's
// command buffer, so notifications are skipped when not connected.
const notifier = {
  connected: () => require('mongoose').connection.readyState === 1,
};

const _date = (d) => (d ? new Date(d).toDateString() : 'soon');

/**
 * The agency as its clients know it, read from the STORED BrandConfig (the
 * resolved brand may already be the platform's). Never "SupaRank", never
 * "Your provider": falls back to the org name.
 */
async function _agencyIdentity(org) {
  let config = null;
  try {
    ({ config } = await brandService.getBrandForOrg(org._id));
  } catch (err) {
    console.error('[lifecycle] brand lookup failed:', err.message);
  }
  const name = String((config && config.productName) || org.name || '').replace(/[\r\n]+/g, ' ').trim() || 'your provider';
  let replyTo = String((config && config.supportEmail) || '').trim();
  if (!replyTo && org.ownerId) {
    const owner = await User.findById(org.ownerId).select('email').lean();
    replyTo = owner?.email || '';
  }
  return { name, replyTo };
}

/** Every client of the org: client-subscription emails plus client-role
 *  members (org-level or per-workspace). The owner is never included. */
async function _clientEmails(org, { canceledSince = null } = {}) {
  const emails = new Set();
  // Only CURRENT clients, not long-departed ones. The suspension notice also
  // reaches the clients whose subscription this offboarding just canceled.
  const statusFilter = canceledSince
    ? { $or: [{ status: { $in: LIVE_SUB_STATUSES } }, { status: 'canceled', canceledAt: { $gte: canceledSince } }] }
    : { status: { $in: LIVE_SUB_STATUSES } };
  const subs = await ClientSubscription.find({
    organizationId: org._id,
    ...statusFilter,
    clientEmail: { $ne: null },
  }).select('clientEmail').lean();
  for (const s of subs) if (s.clientEmail) emails.add(String(s.clientEmail).toLowerCase());

  const wsIds = (await Workspace.find({ organizationId: org._id }).select('_id').lean()).map((w) => w._id);
  const [orgClients, wsClients] = await Promise.all([
    OrgMember.find({ organizationId: org._id, role: 'client', status: 'active' }).select('userId').lean(),
    wsIds.length ? WorkspaceMember.find({ workspaceId: { $in: wsIds }, role: 'client' }).select('userId email').lean() : [],
  ]);
  const userIds = [...orgClients, ...wsClients].map((m) => m.userId).filter(Boolean);
  if (userIds.length) {
    const users = await User.find({ _id: { $in: userIds }, status: 'active' }).select('email').lean();
    for (const u of users) if (u.email) emails.add(String(u.email).toLowerCase());
  }
  if (org.ownerId) {
    const owner = await User.findById(org.ownerId).select('email').lean();
    if (owner?.email) emails.delete(String(owner.email).toLowerCase());
  }
  return [...emails];
}

function _html(paragraphs) {
  return paragraphs.map((p) => `<p>${htmlEscape(p)}</p>`).join('');
}

/** Platform-branded notice to the agency owner (D14: their SupaRank plan). */
async function _sendOwnerNotice(org, { subject, paragraphs }) {
  if (!org.ownerId) return;
  const owner = await User.findById(org.ownerId).select('email').lean();
  if (!owner?.email) return;
  const link = `${require('../config/appUrl').appUrl()}/settings/billing`;
  await emailService.sendEmail({
    to: owner.email,
    subject: subjectSafe(subject),
    html: `${_html(paragraphs)}<p><a href="${htmlEscape(link)}">Open billing settings</a></p>`,
  });
}

/**
 * Client notice in the agency's own name, replies to the agency.
 * `replyParagraph` ("Reply to this email...") is added only when there is a
 * Reply-To address (the agency's support email, else the owner's email).
 * Without one the reply would reach a no-reply sender (BE-EML, EML-10).
 */
async function _sendClientNotices(org, { subject, paragraphs, replyParagraph = null, canceledSince = null }) {
  const { name, replyTo } = await _agencyIdentity(org);
  const recipients = await _clientEmails(org, { canceledSince });
  const fill = (t) => t.split('{name}').join(name);
  if (replyParagraph && replyTo) paragraphs = [...paragraphs, replyParagraph];
  for (const to of recipients) {
    try {
      await emailService.sendEmail({
        to,
        // The tenant sender identity applies while the org is still entitled
        // (D5 keeps it during winding_down); otherwise the agency name on the
        // platform address.
        orgId: org._id,
        fromName: name,
        ...(replyTo && { replyTo }),
        subject: subjectSafe(fill(subject)),
        html: _html(paragraphs.map(fill)),
      });
    } catch (err) {
      console.error('[lifecycle] client notice failed for one recipient:', err.message);
    }
  }
  return recipients.length;
}

async function _notifyWindDown(org) {
  if (!notifier.connected()) return;
  const graceEnds = _date(org.suspendAt);
  await _sendClientNotices(org, {
    subject: 'Important: changes to your {name} account',
    paragraphs: [
      `Your {name} workspace stays available until ${graceEnds}.`,
      'Save a copy of any content you want to keep before then.',
    ],
    // BE-EML: only when the email carries a Reply-To the agency reads.
    replyParagraph: 'Reply to this email if you want a full export of your workspace.',
  });
  await _sendOwnerNotice(org, {
    subject: `Your client workspaces close on ${graceEnds}`,
    paragraphs: [
      'Your plan no longer includes client billing and white-label.',
      `Your clients keep access until ${graceEnds}. After that date their subscriptions are canceled and their workspaces are locked.`,
      `Export your data before then. We keep it for ${RETENTION_DAYS} days after that date.`,
      `Renew your plan before ${graceEnds} to keep everything running.`,
    ],
  });
}

async function _notifySuspended(org) {
  if (!notifier.connected()) return;
  await _sendClientNotices(org, {
    canceledSince: org.windDownStartedAt || new Date(Date.now() - (GRACE_DAYS + SUSPEND_RETRY_DAYS + 1) * DAY_MS),
    subject: 'Your {name} workspace is now closed',
    paragraphs: [
      'Your {name} workspace is now closed.',
    ],
    replyParagraph: 'Reply to this email if you need a copy of your data.',
  });
  await _sendOwnerNotice(org, {
    subject: 'Your client workspaces are now locked',
    paragraphs: [
      'Your client workspaces are now locked and their subscriptions are canceled.',
      `Your data is kept until ${_date(org.purgeAt)}. Export it before then if you want to keep it.`,
      'Renew your plan to restore your custom domains and branding.',
    ],
  });
}

module.exports = {
  DAY_MS,
  GRACE_DAYS,
  RETENTION_DAYS,
  SUSPEND_RETRY_DAYS,
  notifier,
  reconcileMismatched,
  runPrePurgeNotices,
  _notifyWindDown,
  _notifySuspended,
  hasLiveClientAssets,
  startWindDown,
  recover,
  suspend,
  reconcile,
  runDueSuspensions,
};
