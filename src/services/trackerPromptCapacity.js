/**
 * AI Tracker active-prompt pool (px/SPEC.md T1, px/understand/promptcap.md §4).
 *
 * A paid plan caps the prompts an organization tracks AT THE SAME TIME, not
 * the prompts it creates per month (that counter stays as a churn guard).
 *
 * Unit: integer weekly units (WU). Daily = 5, Weekly / Bi-weekly / Monthly = 1.
 * Engines do not change units. Limits are configured in daily-equivalents
 * (TierConfig.maxAiTrackerDailyPrompts, read ONLY through
 * tierService.getOrgTierConfig so add-ons and trial caps apply, contract K2)
 * and compared as limitUnits = daily x 5.
 *
 * What counts: prompts with active !== false and locked !== true whose monitor
 * is in a workspace of the org with locked !== true. Client-locked workspaces
 * count (staff can still edit them). Paused, locked and deleted prompts count 0.
 *
 * Every change that can raise the count runs check + write inside
 * orgLock.withLock(`tracker-prompts:<org>`), so parallel adds cannot overfill
 * the pool. Lock order where nested: workspace-create, then tracker-prompts,
 * then sites-create.
 *
 * reconcile() clamps both directions (tier change, 03:00 cron, migration):
 *  - weekly-only plan: Daily becomes Weekly (cadenceBeforeClamp records it)
 *  - over the cap: pause newest first (pausedBy 'plan')
 *  - under the cap: resume plan-paused prompts oldest first while they fit,
 *    then restore clamped Daily cadences oldest first while they fit.
 * Nothing is ever deleted.
 */

const AiTracker = require('../models/AiTracker');
const AiTrackerPrompt = require('../models/AiTrackerPrompt');
const Workspace = require('../models/Workspace');
const tierService = require('./tierService');
const orgLock = require('./orgLock');

const UNITS_PER_DAILY = 5;
const UNITS = Object.freeze({ Daily: 5, Weekly: 1, 'Bi-weekly': 1, Monthly: 1 });
const FREQUENCIES = Object.freeze(['Daily', 'Weekly', 'Bi-weekly', 'Monthly']);
// Plan names as the pricing page prints them (the stored displayName of the
// professional tier is "Professional").
const PLAN_LABEL = Object.freeze({ free: 'Free', standard: 'Standard', professional: 'Pro', agency: 'Agency' });
const NEXT_PLAN = Object.freeze({ standard: 'professional', professional: 'agency' });

function lockKey(orgId) {
  return `tracker-prompts:${orgId}`;
}

/** Weekly units one prompt of this cadence uses (unknown/missing = Weekly). */
function unitsOf(frequency) {
  return UNITS[frequency] ?? 1;
}

/** One decimal, trailing ".0" dropped: 62 units -> 12.4 daily. */
function round1(n) {
  return Math.round(n * 10) / 10;
}

function dailyFromUnits(units) {
  return round1(units / UNITS_PER_DAILY);
}

function planLabel(tier, config) {
  return PLAN_LABEL[tier] || config?.displayName || tier;
}

/**
 * The plan side of the pool, from a getOrgTierConfig result.
 * limitUnits null = no pool (Free, or a config without the field): callers
 * then behave exactly as before this change.
 */
function limitsOf(tierInfo) {
  const tier = tierInfo?.tier || 'free';
  const config = tierInfo?.config || null;
  const raw = config?.maxAiTrackerDailyPrompts;
  const daily = raw == null ? null : Number(raw);
  const applies = tier !== 'free' && daily != null && Number.isFinite(daily);
  return {
    tier,
    planName: planLabel(tier, config),
    dailyAllowed: config?.aiTrackerRefreshInterval === 'daily',
    limitDaily: applies ? Math.max(0, daily) : null,
    limitUnits: applies ? Math.max(0, Math.round(daily * UNITS_PER_DAILY)) : null,
    perMonitorCap: config?.maxAiTrackerPromptsPerMonitor ?? null,
    extraClientDaily: config?.aiTrackerExtraClientDailyPrompts || 0,
    effective: config?.effective || null,
  };
}

/** Monitors whose prompts count for the org: in its unlocked workspaces. */
async function poolTrackerIds(orgId) {
  const wsIds = await Workspace.find({ organizationId: orgId, locked: { $ne: true } }).distinct('_id');
  if (!wsIds.length) return [];
  return AiTracker.find({ workspaceId: { $in: wsIds } }).distinct('_id');
}

/** Used units, per-cadence counts and plan-paused count for these monitors. */
async function usageOf(trackerIds) {
  const counts = { Daily: 0, Weekly: 0, 'Bi-weekly': 0, Monthly: 0 };
  let usedUnits = 0;
  let pausedByPlan = 0;
  if (!trackerIds || trackerIds.length === 0) return { usedUnits, counts, pausedByPlan };
  const rows = await AiTrackerPrompt.aggregate([
    { $match: { trackerId: { $in: trackerIds }, locked: { $ne: true } } },
    {
      $group: {
        _id: {
          f: '$frequency',
          on: { $ne: ['$active', false] },
          plan: { $eq: ['$pausedBy', 'plan'] },
        },
        n: { $sum: 1 },
      },
    },
  ]);
  for (const r of rows) {
    const freq = FREQUENCIES.includes(r._id.f) ? r._id.f : 'Weekly';
    if (r._id.on) {
      counts[freq] += r.n;
      usedUnits += unitsOf(freq) * r.n;
    } else if (r._id.plan) {
      pausedByPlan += r.n;
    }
  }
  return { usedUnits, counts, pausedByPlan };
}

/**
 * The org's pool right now.
 * @returns {{ orgId, tier, planName, dailyAllowed, limitDaily, limitUnits,
 *   usedUnits, counts, pausedByPlan, perMonitorCap, effective }}
 */
async function capacity(orgId, { tierInfo = null } = {}) {
  const info = tierInfo || await tierService.getOrgTierConfig(orgId);
  const lim = limitsOf(info);
  const trackerIds = await poolTrackerIds(orgId);
  const use = await usageOf(trackerIds);
  return { orgId: orgId ? String(orgId) : null, ...lim, ...use };
}

/** The unit the UI shows: daily-equivalents, or weekly on a weekly-only plan. */
function displayUnit(cap) {
  return cap.dailyAllowed ? 'daily' : 'weekly';
}

function shown(cap, units) {
  return displayUnit(cap) === 'daily' ? dailyFromUnits(units) : units;
}

/** "up to 50 daily prompts (or 250 weekly)" / "up to 25 weekly prompts". */
function limitPhrase(cap) {
  if (displayUnit(cap) === 'daily') {
    return `up to ${cap.limitDaily} daily prompts (or ${cap.limitUnits} weekly)`;
  }
  return `up to ${cap.limitUnits} weekly prompts`;
}

function upgradeHint(cap) {
  const next = NEXT_PLAN[cap.tier];
  if (next) return `Upgrade to ${PLAN_LABEL[next]} to track more prompts.`;
  if (cap.tier === 'agency' && cap.extraClientDaily > 0) {
    return `Each extra client adds ${cap.extraClientDaily} daily prompts.`;
  }
  return null;
}

/**
 * The 429 body (promptcap.md §4.5). code stays QUOTA_EXCEEDED so every
 * existing 429 handler keeps working; quota.limitKey tells this cap apart.
 */
function denyBody(cap, requestedUnits) {
  const unit = displayUnit(cap);
  const used = shown(cap, cap.usedUnits);
  const inUse = `${used} ${used === 1 ? 'is' : 'are'} in use.`;
  const advice = unit === 'daily'
    ? 'Pause a prompt or switch one to weekly to add another.'
    : 'Pause a prompt to add another.';
  return {
    error: `Your ${cap.planName} plan tracks ${limitPhrase(cap)}. ${inUse} ${advice}`,
    code: 'QUOTA_EXCEEDED',
    quota: {
      limitKey: 'maxAiTrackerDailyPrompts',
      limitType: 'active',
      unit,
      limit: unit === 'daily' ? cap.limitDaily : cap.limitUnits,
      used,
      requested: shown(cap, requestedUnits),
      limitUnits: cap.limitUnits,
      usedUnits: cap.usedUnits,
      requestedUnits,
      scope: 'org',
      tier: cap.tier,
      upgradeHint: upgradeHint(cap),
    },
  };
}

/**
 * The 409 body for a workspace move into a pool it would overfill (D6).
 * requestedUnits are counted the way the target plan counts them (Daily
 * prompts are 1 unit each on a weekly-only target), so "needs room for".
 */
function moveDenyBody(cap, requestedUnits) {
  const unit = displayUnit(cap);
  const free = Math.max(0, cap.limitUnits - cap.usedUnits);
  const adds = shown(cap, requestedUnits);
  const room = shown(cap, free);
  return {
    error: `This workspace needs room for ${adds} ${unit} prompt${adds === 1 ? '' : 's'}. The target plan has room for ${room}. Pause prompts in this workspace or upgrade the target plan first.`,
    code: 'PROMPT_LIMIT_ON_MOVE',
    quota: { ...denyBody(cap, requestedUnits).quota },
  };
}

function denyTelemetry(req, cap, action) {
  try {
    const { recordObservation } = require('../controllers/observeController');
    recordObservation('quota_denied', {
      action: action || 'aiTrackerPrompts',
      gate: '429_quota',
      tier: cap.tier || '',
      limitKey: 'maxAiTrackerDailyPrompts',
      limitType: 'active',
      scope: 'org',
      workspaceNumber: req?.workspace?.workspaceNumber,
      orgId: cap.orgId || null,
    }, req?.user?.userId, req?.user?.impersonatedBy);
  } catch { /* telemetry never breaks a deny */ }
}

/**
 * Pure read: null when `deltaUnits` more fit, else { status: 429, body }.
 */
async function check(orgId, deltaUnits, { tierInfo = null, cap = null } = {}) {
  const c = cap || await capacity(orgId, { tierInfo });
  if (c.limitUnits == null || !(deltaUnits > 0)) return null;
  if (c.usedUnits + deltaUnits <= c.limitUnits) return null;
  return { status: 429, body: denyBody(c, deltaUnits) };
}

const LOCK_BUSY_BODY = Object.freeze({
  error: 'Too many prompt changes at once. Try again in a moment.',
  code: 'LOCK_BUSY',
});

/**
 * Run `fn` only when `delta` more units fit, with the count and the write
 * serialized per org.
 *
 * @param {*} orgId
 * @param {number|function(cap):Promise<number>} delta - units the write adds.
 *   A function runs INSIDE the lock (read the prompt's current state there);
 *   it gets the fresh capacity, or null when the org has no pool.
 * @param {function(cap):Promise<*>} fn - the write
 * @param {{ tierInfo?, req?, action?, deny?: function(cap, units),
 *   freesOnly?: boolean, throwOnBusy?: boolean }} opts
 *   - freesOnly: the write can only free units (a pause): no lock, no
 *     check, so a pause never waits on a reconcile or a move.
 *   - throwOnBusy: a busy pool lock throws orgLock's LockBusyError for the
 *     caller to answer (the workspace move answers every busy lock the same
 *     way). By default it becomes a 503 LOCK_BUSY body.
 *   A LockBusyError thrown by `fn` itself (a nested lock) always propagates.
 * @returns {Promise<{ok:true, value, cap} | {ok:false, status, body, cap?}>}
 */
async function withCapacity(orgId, delta, fn, {
  tierInfo = null, req = null, action = null, deny = null, freesOnly = false, throwOnBusy = false,
} = {}) {
  const resolveDelta = async (cap) => (typeof delta === 'function' ? delta(cap) : delta);
  const unlocked = async () => {
    await resolveDelta(null);
    return { ok: true, value: await fn(null), cap: null };
  };
  if (!orgId || freesOnly) return unlocked();
  const info = tierInfo || await tierService.getOrgTierConfig(orgId);
  // No pool on this plan (Free): unchanged behavior, no lock.
  if (limitsOf(info).limitUnits == null) return unlocked();
  let entered = false;
  try {
    return await orgLock.withLock(lockKey(orgId), async () => {
      entered = true;
      const cap = await capacity(orgId, { tierInfo: info });
      const units = Number(await resolveDelta(cap)) || 0;
      if (units > 0 && cap.usedUnits + units > cap.limitUnits) {
        denyTelemetry(req, cap, action);
        if (deny) return { ok: false, cap, ...deny(cap, units) };
        return { ok: false, cap, status: 429, body: denyBody(cap, units) };
      }
      return { ok: true, value: await fn(cap), cap };
    });
  } catch (err) {
    // Only this function's own lock: a busy lock taken inside `fn` keeps its
    // caller's answer.
    if (!entered && !throwOnBusy && err && err.code === 'LOCK_BUSY') {
      return { ok: false, status: 503, body: { ...LOCK_BUSY_BODY } };
    }
    throw err;
  }
}

/**
 * Units the prompts of one workspace use (0 for a locked workspace).
 * weeklyOnly: every active prompt counts 1 unit, as on a weekly-only plan
 * (reconcile and the move clamp Daily to Weekly there).
 */
async function workspaceUnits(workspace, { weeklyOnly = false } = {}) {
  if (!workspace || workspace.locked === true) return 0;
  const trackerIds = await AiTracker.find({ workspaceId: workspace._id }).distinct('_id');
  const use = await usageOf(trackerIds);
  if (!weeklyOnly) return use.usedUnits;
  return Object.values(use.counts).reduce((s, k) => s + k, 0);
}

/**
 * A workspace that joined a weekly-only plan: its Daily prompts become
 * Weekly (active and paused, cadenceBeforeClamp 'Daily'), as reconcile's
 * step 1 does for the whole org. Locked workspaces are left as they are
 * (outside the pool, like reconcile). Returns the number converted.
 */
async function clampWorkspaceToWeekly(workspace) {
  if (!workspace || workspace.locked === true) return 0;
  const trackerIds = await AiTracker.find({ workspaceId: workspace._id }).distinct('_id');
  if (!trackerIds.length) return 0;
  const r = await AiTrackerPrompt.updateMany(
    { trackerId: { $in: trackerIds }, locked: { $ne: true }, frequency: 'Daily' },
    { $set: { frequency: 'Weekly', cadenceBeforeClamp: 'Daily' } },
  );
  return r?.modifiedCount ?? 0;
}

/**
 * Delta of a prompt update: what it uses after minus what it used before.
 * `before` and `after` are { active, frequency, locked }.
 */
function updateDelta(before, after) {
  const usedBy = (p) => (p && p.active !== false && p.locked !== true ? unitsOf(p.frequency) : 0);
  return usedBy(after) - usedBy(before);
}

async function kickTrackers(trackerIds) {
  if (!trackerIds.length) return;
  const now = new Date();
  // Same as the controller's scheduleNewPromptScan: a resumed prompt is
  // scanned by the next scheduled (free) run.
  await AiTracker.updateMany({ _id: { $in: trackerIds }, scanStatus: 'idle' }, { $set: { scanStatus: 'ready' } });
  await AiTracker.updateMany(
    { _id: { $in: trackerIds }, $or: [{ nextScanAt: null }, { nextScanAt: { $gt: now } }] },
    { $set: { nextScanAt: now } },
  );
}

async function notifyPaused(orgId, result, cap) {
  try {
    const Organization = require('../models/Organization');
    const notificationService = require('./notificationService');
    const org = await Organization.findById(orgId).select('ownerId').lean();
    if (!org?.ownerId) return;
    const n = result.paused;
    await notificationService.emit({
      userId: org.ownerId,
      type: 'tracker.prompts_paused',
      title: `${n} tracked prompt${n === 1 ? ' was' : 's were'} paused`,
      body: `Your ${cap.planName} plan tracks ${limitPhrase(cap)}. We paused the newest prompts to fit. Their history is kept. Upgrade or pause other prompts to resume them.`,
      link: '/settings/billing',
    });
  } catch (err) {
    console.error('[trackerPromptCapacity] paused notification failed (non-fatal):', err.message);
  }
}

function observeReconcile(orgId, result, reason) {
  try {
    const { recordObservation } = require('../controllers/observeController');
    recordObservation('tracker_prompts_reconciled', {
      orgId: String(orgId),
      reason: reason || '',
      tier: result.tier,
      paused: result.paused,
      resumed: result.resumed,
      converted: result.converted,
      restored: result.restored,
      usedUnits: result.usedUnits,
      limitUnits: result.limitUnits,
    });
  } catch { /* fire-and-forget */ }
}

/**
 * Clamp the org's prompts to its plan, both directions. Idempotent.
 * @returns {{ orgId, tier, paused, converted, resumed, restored, usedUnits,
 *   limitUnits, skipped }}
 */
async function reconcile(orgId, { reason = 'manual', notify = true, tierInfo = null, dryRun = false } = {}) {
  const info = tierInfo || await tierService.getOrgTierConfig(orgId);
  const lim = limitsOf(info);
  const result = {
    orgId: String(orgId),
    tier: lim.tier,
    paused: 0,
    converted: 0,
    resumed: 0,
    restored: 0,
    usedUnits: null,
    limitUnits: lim.limitUnits,
    skipped: null,
  };
  if (lim.limitUnits == null) {
    // Free (or no pool configured): the Free path is unchanged.
    result.skipped = 'no_limit';
    return result;
  }

  const run = async () => {
    const trackerIds = await poolTrackerIds(orgId);
    if (!trackerIds.length) {
      result.usedUnits = 0;
      return result;
    }
    const now = new Date();
    const inPool = { trackerId: { $in: trackerIds }, locked: { $ne: true } };

    // 1. Weekly-only plan: Daily becomes Weekly (active and paused alike, so
    //    a later resume cannot bring Daily back on this plan).
    if (!lim.dailyAllowed) {
      const filter = { ...inPool, frequency: 'Daily' };
      if (dryRun) {
        result.converted = await AiTrackerPrompt.countDocuments(filter);
      } else {
        const r = await AiTrackerPrompt.updateMany(filter, { $set: { frequency: 'Weekly', cadenceBeforeClamp: 'Daily' } });
        result.converted = r?.modifiedCount ?? 0;
      }
    }

    // Steps 2-4 are planned in memory, then written. The plan is a fixed
    // point: a second run over the written state finds nothing to do, also
    // with mixed cadences (review fix: pausing a Daily prompt in step 2 can
    // free more than needed; step 3 then fills that room in the SAME run
    // instead of the next 03:00 cron resuming what this run paused).
    // Units after step 1 (a dry run computes the conversion in memory).
    const active = await AiTrackerPrompt.find({ ...inPool, active: { $ne: false } })
      .select('_id trackerId frequency cadenceBeforeClamp createdAt')
      .sort({ createdAt: -1, _id: -1 })
      .lean();
    const freqOf = (p) => (!lim.dailyAllowed && p.frequency === 'Daily' ? 'Weekly' : p.frequency);
    const oldestFirst = (a, b) => (new Date(a.createdAt) - new Date(b.createdAt)) || String(a._id).localeCompare(String(b._id));
    let used = active.reduce((s, p) => s + unitsOf(freqOf(p)), 0);

    // 2. Over the cap: pause newest first until it fits.
    const pausing = new Map(); // String(_id) -> prompt
    if (used > lim.limitUnits) {
      for (const p of active) {
        if (used <= lim.limitUnits) break;
        pausing.set(String(p._id), p);
        used -= unitsOf(freqOf(p));
      }
    }

    // 3. Room left (under the cap, or step 2 freed more than needed):
    //    plan-paused prompts come back oldest first while they fit (first
    //    fit, per-monitor cap respected). Candidates are the prompts paused
    //    by earlier runs AND the ones step 2 just picked; picking one of
    //    those simply leaves it running.
    const resumed = [];
    const kicked = new Set();
    if (used < lim.limitUnits) {
      const earlier = await AiTrackerPrompt.find({ ...inPool, active: false, pausedBy: 'plan' })
        .select('_id trackerId frequency cadenceBeforeClamp createdAt')
        .lean();
      const candidates = [
        ...earlier.map((p) => ({ p, wasPaused: true })),
        ...[...pausing.values()].map((p) => ({ p, wasPaused: false })),
      ].sort((a, b) => oldestFirst(a.p, b.p));
      const perMonitor = new Map();
      for (const p of active) {
        if (pausing.has(String(p._id))) continue;
        perMonitor.set(String(p.trackerId), (perMonitor.get(String(p.trackerId)) || 0) + 1);
      }
      for (const { p, wasPaused } of candidates) {
        const u = unitsOf(freqOf(p));
        if (used + u > lim.limitUnits) continue;
        const t = String(p.trackerId);
        if (lim.perMonitorCap != null && (perMonitor.get(t) || 0) >= lim.perMonitorCap) continue;
        perMonitor.set(t, (perMonitor.get(t) || 0) + 1);
        used += u;
        if (wasPaused) {
          resumed.push(p);
          kicked.add(t);
        } else {
          pausing.delete(String(p._id));
        }
      }
    }

    // 4. Daily allowed again: restore cadences step 1 clamped, oldest
    //    first, while the extra 4 units each fit. Over every prompt that ends
    //    this run active (resumed ones included).
    const restoreIds = [];
    if (lim.dailyAllowed && used < lim.limitUnits) {
      const extra = UNITS.Daily - UNITS.Weekly;
      const clamped = [...active.filter((p) => !pausing.has(String(p._id))), ...resumed]
        .filter((p) => p.cadenceBeforeClamp === 'Daily' && p.frequency !== 'Daily')
        .sort(oldestFirst);
      for (const p of clamped) {
        if (used + extra > lim.limitUnits) break;
        restoreIds.push(p._id);
        used += extra;
        // Tracker review: the monitor's nextScanAt was computed under the
        // weekly cadence (up to 6 days out). Kick it so the restored Daily
        // prompts are asked at the next scheduled run, not the old weekly date.
        kicked.add(String(p.trackerId));
      }
    }

    const pauseIds = [...pausing.values()].map((p) => p._id);
    const resumeIds = resumed.map((p) => p._id);
    if (dryRun) {
      result.paused = pauseIds.length;
      result.resumed = resumeIds.length;
      result.restored = restoreIds.length;
    } else {
      if (pauseIds.length) {
        const r = await AiTrackerPrompt.updateMany(
          { _id: { $in: pauseIds }, active: { $ne: false } },
          { $set: { active: false, pausedBy: 'plan', pausedAt: now } },
        );
        result.paused = r?.modifiedCount ?? 0;
      }
      if (resumeIds.length) {
        const r = await AiTrackerPrompt.updateMany(
          { _id: { $in: resumeIds }, active: false, pausedBy: 'plan' },
          { $set: { active: true, pausedBy: null, pausedAt: null } },
        );
        result.resumed = r?.modifiedCount ?? 0;
      }
      if (restoreIds.length) {
        const r = await AiTrackerPrompt.updateMany(
          { _id: { $in: restoreIds }, cadenceBeforeClamp: 'Daily' },
          { $set: { frequency: 'Daily', cadenceBeforeClamp: null } },
        );
        result.restored = r?.modifiedCount ?? 0;
      }
      if (resumeIds.length || restoreIds.length) await kickTrackers([...kicked]);
    }
    result.usedUnits = used;
    return result;
  };

  try {
    if (dryRun) await run();
    else await orgLock.withLock(lockKey(orgId), run);
  } catch (err) {
    if (err && err.code === 'LOCK_BUSY') {
      result.skipped = 'lock_busy';
      return result;
    }
    throw err;
  }

  if (!dryRun) {
    if (result.paused || result.resumed || result.converted || result.restored) {
      console.log(`[trackerPromptCapacity] reconcile org ${orgId} (${reason}): paused ${result.paused}, resumed ${result.resumed}, converted ${result.converted}, restored ${result.restored}, ${result.usedUnits}/${result.limitUnits} units`);
      observeReconcile(orgId, result, reason);
    }
    if (notify && result.paused > 0) await notifyPaused(orgId, result, lim);
  }
  return result;
}

/**
 * 03:00 cron safety net: reconcile each distinct org of the due monitors once,
 * before their scans. Never throws (a failed org is logged and skipped).
 * @returns {Promise<Map<string, object>>} orgId -> reconcile result
 */
async function reconcileForTrackers(trackers, { reason = 'cron' } = {}) {
  const out = new Map();
  try {
    const wsIds = [...new Set((trackers || []).map((t) => String(t.workspaceId)).filter(Boolean))];
    if (!wsIds.length) return out;
    const orgIds = await Workspace.find({ _id: { $in: wsIds }, organizationId: { $ne: null } }).distinct('organizationId');
    for (const orgId of orgIds) {
      try {
        out.set(String(orgId), await reconcile(orgId, { reason }));
      } catch (err) {
        console.error(`[trackerPromptCapacity] cron reconcile failed for org ${orgId}:`, err.message);
      }
    }
  } catch (err) {
    console.error('[trackerPromptCapacity] cron reconcile lookup failed:', err.message);
  }
  return out;
}

/** usage.trackedPrompts for GET /api/org/tier-info (contract K4). */
function usageEntry(cap) {
  const unit = displayUnit(cap);
  return {
    used: shown(cap, cap.usedUnits),
    limit: unit === 'daily' ? cap.limitDaily : cap.limitUnits,
    limitType: 'active',
    unit,
    usedUnits: cap.usedUnits,
    limitUnits: cap.limitUnits,
    unitsPerDaily: UNITS_PER_DAILY,
    counts: { ...cap.counts },
    pausedByPlan: cap.pausedByPlan,
  };
}

/**
 * D10: a paid plan cannot spend Free lifetime slots on tracker prompts
 * (quotaSource 'free' let it create prompts outside the monthly churn guard).
 * Route middleware placed before requireQuota.
 */
async function ignoreFreeQuotaSourceOnPaid(req, res, next) {
  try {
    if (req.body && req.body.quotaSource !== undefined && req.workspace?.organizationId) {
      const { tier } = await tierService.getOrgTierConfig(req.workspace.organizationId);
      if (tier !== 'free') delete req.body.quotaSource;
    }
  } catch { /* fail open, like requireQuota */ }
  next();
}

module.exports = {
  UNITS,
  UNITS_PER_DAILY,
  FREQUENCIES,
  unitsOf,
  dailyFromUnits,
  limitsOf,
  capacity,
  check,
  withCapacity,
  reconcile,
  reconcileForTrackers,
  usageEntry,
  denyBody,
  moveDenyBody,
  updateDelta,
  workspaceUnits,
  clampWorkspaceToWeekly,
  poolTrackerIds,
  ignoreFreeQuotaSourceOnPaid,
  lockKey,
};
