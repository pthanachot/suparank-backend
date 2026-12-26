'use strict';

/**
 * AI Audits: who pays for an audit (aud/SPEC.md D1).
 *
 * One audit takes one unit of the plan's allowance. When that is used up, a
 * paid plan can pay 50 credits instead, but only when an agency user asks for
 * it (`useCredits`). A visitor never spends credits.
 *
 * Money rules:
 *  - The unit or the hold is taken BEFORE the first paid call and written on
 *    the audit row (`funding`), with the exact period and counter it came from.
 *  - `funding.state` moves reserved -> settled (report delivered) or
 *    reserved -> released (no report, or a report without a score), each with
 *    one compare-and-set. Calling settle or release again does nothing.
 *  - A report without a score is free. The frozen result on the row decides
 *    it (NO_SCORE), so settle, reconcile and the credit sweep always agree.
 *  - A missing limit is 0. `null` is the only "no limit".
 *  - Free counts per user for life, on the ORGANIZATION OWNER's counter, so
 *    the answer never depends on who asks. Paid plans count per organization
 *    and calendar month, like the other meters.
 *  - Any lookup error throws: when we cannot tell, nothing runs.
 */

const config = require('./config');

const LOG = '[visibility-audit]';
const RECONCILE_AFTER_MS = 10 * 60 * 1000;

// ─── Dependencies (lazy, replaceable in tests) ──────────────────────────────
const loaders = {
  tierService: () => require('../tierService'),
  creditService: () => require('../creditService'),
  publicTools: () => require('../publicToolsService'),
  freeBundle: () => require('../freeBundle'),
  VisibilityAudit: () => require('../../models/VisibilityAudit'),
  Organization: () => require('../../models/Organization'),
  UsageTracker: () => require('../../models/UsageTracker'),
  UserUsageTracker: () => require('../../models/UserUsageTracker'),
  CreditTransaction: () => require('../../models/CreditTransaction'),
};
let overrides = {};
const dep = (name) => overrides[name] || loaders[name]();

function codedError(code, message) {
  const e = new Error(message || code);
  e.code = code;
  return e;
}

// ─── Plan ───────────────────────────────────────────────────────────────────

/** null stays "no limit"; anything that is not a number of 0 or more is 0. */
function readLimit(value) {
  if (value === null) return null;
  const n = Number(value);
  return value !== undefined && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** The org's limit and where its count lives. Throws when it cannot be read. */
async function readPlan(orgId) {
  const tierService = dep('tierService');
  const [{ tier, config: base }, org] = await Promise.all([
    tierService.getOrgTierConfig(orgId),
    dep('Organization').findById(orgId).select('ownerId').lean(),
  ]);
  const ownerId = (org && org.ownerId) || null;
  let cfg = base || {};
  if (tier === 'free' && base) cfg = await dep('freeBundle').applyToFreeConfig(base, { userId: ownerId });

  const lifetime = cfg[config.LIMIT_TYPE_KEY] === 'lifetime';
  return {
    orgId,
    tier,
    limit: org ? readLimit(cfg[config.LIMIT_KEY]) : 0,
    lifetime,
    period: tierService.getPeriod(lifetime ? 'lifetime' : 'monthly'),
    counterUserId: lifetime ? ownerId : null,
    canBuy: tier !== 'free' && !!base,
  };
}

/** The argument tierService's counters take, for a plan or a stored funding. */
function quotaOf({ orgId, period, counterUserId, limit }) {
  return {
    orgId,
    userId: counterUserId || null,
    isUserLevel: !!counterUserId,
    counterKey: config.COUNTER_KEY,
    period,
    ...(limit === undefined ? {} : { limit }),
  };
}

async function countUsed(plan) {
  const used = plan.counterUserId
    ? await dep('UserUsageTracker').getCount(plan.counterUserId, config.COUNTER_KEY)
    : await dep('UsageTracker').getCount(plan.orgId, config.COUNTER_KEY, plan.period);
  return Math.max(0, Number(used) || 0);
}

/** First moment of the next calendar month, in the zone getPeriod counts in. */
function nextMonthStart(now = new Date()) {
  return new Date(now.getFullYear(), now.getMonth() + 1, 1);
}

async function usageOf(plan) {
  return {
    used: await countUsed(plan),
    limit: plan.limit,
    period: plan.lifetime ? 'lifetime' : 'monthly',
    resetsAt: plan.lifetime ? null : nextMonthStart().toISOString(),
    overflowCredits: plan.canBuy && plan.limit !== null ? config.CREDITS_PER_AUDIT : null,
  };
}

/** @returns {Promise<object>} AuditUsage (types.ts) */
async function getUsage(orgId) {
  return usageOf(await readPlan(orgId));
}

// ─── Credits ────────────────────────────────────────────────────────────────

// Read per call so tests can zero the backoff, like the cluster runner.
function creditBackoffMs(attempt) {
  const own = process.env.CREDIT_RETRY_BACKOFF_MS;
  if (own != null && own !== '') return Number(own);
  return [2000, 10000][attempt] ?? 10000;
}
const CREDIT_ATTEMPTS = 3;

/** A credit call with retries. Never throws; false when every try failed. */
async function withCreditRetry(label, fn) {
  for (let attempt = 0; attempt < CREDIT_ATTEMPTS; attempt++) {
    try {
      await fn();
      return true;
    } catch (e) {
      const last = attempt === CREDIT_ATTEMPTS - 1;
      console.error(`${LOG} ${label} failed (attempt ${attempt + 1}/${CREDIT_ATTEMPTS})${last ? '; the credit orphan sweep closes it' : ''}:`, e && e.message);
      if (last) return false;
      const wait = creditBackoffMs(attempt);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }
  }
  return false;
}

/** The credit hold as a funding, or null when the balance is too low. */
async function holdCredits({ orgId, userId, auditId }) {
  const creditService = dep('creditService');
  const amount = config.CREDITS_PER_AUDIT;
  try {
    // No workspaceId on purpose: an audit is the agency's own cost, so no
    // client's plan cap applies to it.
    const hold = await creditService.preDeduct(orgId, userId || null, amount, 'visibilityAudit', {
      feature: 'visibilityAudit',
      ...(auditId ? { auditId: String(auditId) } : {}),
    });
    if (!hold || !hold.transactionId) {
      console.error(`${LOG} a credit hold has no ledger row (org ${orgId}): it cannot be given back by itself`);
    }
    return {
      kind: 'credits', period: null, credits: amount,
      transactionId: (hold && hold.transactionId) || null, counterUserId: null, state: 'reserved',
    };
  } catch (e) {
    if (creditService.isInsufficientCreditsError(e)) return null;
    throw e;
  }
}

// ─── Reserve ────────────────────────────────────────────────────────────────

/** A delivered report that has no score. Only a score that IS null counts, not a missing one. */
const NO_SCORE = { status: 'done', 'result.score.value': { $type: 'null' } };

const isFunded = (f) => !!f && (f.state === 'reserved' || f.state === 'settled');

/** Put a unit or a hold back. Throws only when the counter write failed. */
async function giveBack(orgId, funding) {
  if (funding.kind === 'credits') {
    if (funding.transactionId) {
      const txId = String(funding.transactionId);
      await withCreditRetry(`refund of hold ${txId}`, () => dep('creditService').refund(txId));
    }
    return;
  }
  if (funding.kind === 'allowance') {
    await dep('tierService').decrementQuota(quotaOf({
      orgId, period: funding.period, counterUserId: funding.counterUserId,
    }));
  }
}

/**
 * The audits a person may start on one day. An audit that fails or has no score
 * gives its unit back, but the AI services were paid for it, so without this
 * one account could start such audits all day. Visitors have their own caps.
 */
function startsPerDay(plan) {
  const { free, paidLeast, noLimit } = config.OWN_STARTS_PER_DAY;
  if (plan.tier === 'free') return free;
  return plan.limit === null ? noLimit : Math.max(paidLeast, 2 * plan.limit);
}

/** Count one start. Throws, with the funding given back, when the day is used up or cannot be counted. */
async function countStart(plan, funding) {
  const who = plan.counterUserId ? `user:${plan.counterUserId}` : `org:${plan.orgId}`;
  let allowed;
  try {
    ({ allowed } = await dep('publicTools').consumeRateLimit(who, 'visibility-audit-own', startsPerDay(plan)));
  } catch (e) {
    await giveBack(plan.orgId, funding);
    throw e;
  }
  if (allowed) return;
  await giveBack(plan.orgId, funding);
  throw Object.assign(codedError('TOO_MANY_TODAY', 'You started many audits today. Please try again tomorrow.'), { status: 429 });
}

/**
 * Take what one audit costs. The allowance first; credits only when it is used
 * up, the plan is paid and `useCredits` is true.
 *
 * With `auditId` of a saved row, `funding` and `tier` are written on it before
 * this returns, and a second call returns the same funding. Without one, or
 * when the row does not exist yet, insert the returned `funding` and `tier`
 * with the row; if that insert fails, call release(auditId, { orgId, funding }).
 *
 * @returns {Promise<{ ok: true, funding: object, tier: string }
 *   | { ok: false, reason: 'allowance'|'credits'|'plan', usage: object, tier: string }>}
 *   allowance: used up (usage.overflowCredits says if credits can pay).
 *   credits: the balance is too low. plan: this plan has no audits at all.
 * @throws when the plan, the counter or the credit store cannot be read or
 *   written. Nothing is held then.
 */
async function reserve({ orgId, userId = null, useCredits = false, auditId = null } = {}) {
  if (!orgId) throw codedError('ORG_REQUIRED');
  const VisibilityAudit = dep('VisibilityAudit');
  if (auditId) {
    const row = await VisibilityAudit.findById(auditId).select('funding tier').lean();
    if (row && isFunded(row.funding)) return { ok: true, funding: row.funding, tier: row.tier };
  }

  const plan = await readPlan(orgId);
  let funding = null;
  if (plan.limit === null || plan.limit > 0) {
    if (await dep('tierService').reserveQuota(quotaOf(plan))) {
      funding = {
        kind: 'allowance', period: plan.period, credits: 0,
        transactionId: null, counterUserId: plan.counterUserId, state: 'reserved',
      };
    }
  }
  if (!funding) {
    if (!plan.canBuy || useCredits !== true) {
      const reason = plan.limit === 0 && !plan.canBuy ? 'plan' : 'allowance';
      return { ok: false, reason, usage: await usageOf(plan), tier: plan.tier };
    }
    funding = await holdCredits({ orgId, userId, auditId });
    if (!funding) return { ok: false, reason: 'credits', usage: await usageOf(plan), tier: plan.tier };
  }

  if (userId) await countStart(plan, funding);

  if (!auditId) return { ok: true, funding, tier: plan.tier };

  let written;
  try {
    written = await VisibilityAudit.updateOne(
      { _id: auditId, 'funding.state': 'none' },
      { $set: { funding, tier: plan.tier } },
    );
  } catch (e) {
    // The write may have landed: release() closes the row's own funding then.
    const r = await release(auditId).catch(() => null);
    if (!r || !r.released) await giveBack(orgId, funding);
    throw e;
  }
  if (written.matchedCount === 0) {
    const row = await VisibilityAudit.findById(auditId).select('funding tier').lean();
    if (row) {
      // Another call funded this audit first, or it is closed already.
      await giveBack(orgId, funding);
      if (isFunded(row.funding)) return { ok: true, funding: row.funding, tier: row.tier };
      throw codedError('FUNDING_CLOSED', 'This audit was already closed');
    }
  }
  return { ok: true, funding, tier: plan.tier };
}

// ─── Settle and release ─────────────────────────────────────────────────────

/**
 * Close the funding of a saved row as released and give it back, once.
 * @param {object} which only when the row looks like this
 * @returns {Promise<{ found: boolean, released: boolean }>}
 */
async function releaseRow(auditId, which) {
  const VisibilityAudit = dep('VisibilityAudit');
  const row = await VisibilityAudit.findOneAndUpdate(
    { _id: auditId, 'funding.state': 'reserved', ...which },
    { $set: { 'funding.state': 'released' } },
    { new: true },
  ).select('organizationId funding').lean();
  if (!row) return { found: false, released: false };
  try {
    await giveBack(row.organizationId, row.funding);
    return { found: true, released: true };
  } catch (e) {
    // Open it again, so reconcile() tries once more: a counter that could not
    // be written must not cost the agency an audit.
    console.error(`${LOG} could not give the allowance back for audit ${auditId}:`, e && e.message);
    await VisibilityAudit.updateOne(
      { _id: auditId, 'funding.state': 'released' },
      { $set: { 'funding.state': 'reserved' } },
    );
    return { found: true, released: false };
  }
}

/**
 * The report is delivered: the unit or the credits are spent for good. When it
 * has no score they are given back instead. Call it after the done write. Safe
 * to repeat.
 * @returns {Promise<{ settled: boolean, credits: number, released?: true }>}
 */
async function settle(auditId) {
  const row = await dep('VisibilityAudit').findOneAndUpdate(
    { _id: auditId, 'funding.state': 'reserved', $nor: [NO_SCORE] },
    { $set: { 'funding.state': 'settled' } },
    { new: true },
  ).select('funding').lean();
  if (!row) {
    const { released } = await releaseRow(auditId, NO_SCORE);
    return { settled: false, credits: 0, ...(released ? { released } : {}) };
  }
  const { kind, transactionId, credits } = row.funding;
  if (kind !== 'credits') return { settled: true, credits: 0 };
  if (transactionId) {
    // When every try fails the hold stays pending and the credit orphan sweep
    // settles it (resolveOrphanHold), never refunds it.
    await withCreditRetry(`settle of audit ${auditId}`, () => dep('creditService').settle(String(transactionId), credits));
  }
  return { settled: true, credits };
}

/**
 * No report came out: give back the unit (to the month it came from) or the
 * credits. Once per audit, never for a delivered one. Safe to repeat.
 *
 * `reservation` is for a row that was never saved (the insert lost a race):
 * the { orgId, funding } that reserve() returned.
 * @returns {Promise<{ released: boolean }>}
 */
async function release(auditId, { orgId = null, funding = null } = {}) {
  if (auditId) {
    const { found, released } = await releaseRow(auditId, { status: { $ne: 'done' } });
    if (found) return { released };
  }
  if (!funding || funding.state !== 'reserved' || !orgId) return { released: false };
  if (auditId && await dep('VisibilityAudit').exists({ _id: auditId })) return { released: false };
  funding.state = 'released'; // the caller's object is the only record here
  await giveBack(orgId, funding);
  return { released: true };
}

/**
 * Safety net, every minute: an audit that ended but whose funding was not
 * closed (the process died in between, or the counter write failed).
 * @returns {Promise<{ settled: number, released: number }>}
 */
async function reconcile({ now = new Date(), olderThanMs = RECONCILE_AFTER_MS, limit = 100 } = {}) {
  const rows = await dep('VisibilityAudit').find({
    'funding.state': 'reserved',
    finishedAt: { $lte: new Date(now.getTime() - olderThanMs) },
    status: { $in: ['done', 'failed'] },
  }).select('_id status').sort({ finishedAt: 1 }).limit(limit).lean();
  const out = { settled: 0, released: 0 };
  for (const row of rows) {
    try {
      if (row.status === 'done') {
        const r = await settle(row._id);
        if (r.settled) out.settled++;
        else if (r.released) out.released++;
      } else if ((await release(row._id)).released) out.released++;
    } catch (e) {
      console.error(`${LOG} reconcile failed for audit ${row._id}:`, e && e.message);
    }
  }
  return out;
}

/**
 * creditService.sweepOrphanedPendingCredits asks what a hold of ours that is
 * older than 30 minutes stands for. An audit can wait in the queue longer than
 * that, and a delivered one can still have its hold open.
 *
 * @param {object} orphan a pending CreditTransaction (lean), any pool of the hold
 * @returns {Promise<'settled'|'live'|'refund'>} settled: done here. live: leave
 *   it alone. refund: nobody will use it.
 */
async function resolveOrphanHold(orphan) {
  const VisibilityAudit = dep('VisibilityAudit');
  const groupId = orphan.metadata && orphan.metadata.groupId;
  // One hold can be several rows (one per credit pool) and the audit knows one.
  const ids = groupId
    ? await dep('CreditTransaction').find({ 'metadata.groupId': groupId }).distinct('_id')
    : [orphan._id];
  const row = await VisibilityAudit.findOne({ 'funding.kind': 'credits', 'funding.transactionId': { $in: ids } })
    .select('status funding').lean();
  if (!row) return 'refund';

  const { state, credits } = row.funding;
  if (state === 'released') return 'refund';
  // Delivered without a score: free, like settle() does it.
  const free = await VisibilityAudit.findOneAndUpdate(
    { _id: row._id, 'funding.state': 'reserved', ...NO_SCORE }, { $set: { 'funding.state': 'released' } },
  ).select('_id').lean();
  if (free) return 'refund';
  if (state === 'settled' || row.status === 'done') {
    await dep('creditService').settle(String(orphan._id), credits);
    await VisibilityAudit.updateOne({ _id: row._id, 'funding.state': 'reserved' }, { $set: { 'funding.state': 'settled' } });
    return 'settled';
  }
  if (row.status === 'failed') {
    await VisibilityAudit.updateOne({ _id: row._id, 'funding.state': 'reserved' }, { $set: { 'funding.state': 'released' } });
    return 'refund';
  }
  return 'live';
}

module.exports = {
  getUsage,
  reserve,
  settle,
  release,
  reconcile,
  resolveOrphanHold,
  __test: {
    setDeps: (d) => { overrides = { ...overrides, ...d }; },
    resetDeps: () => { overrides = {}; },
    readLimit,
    nextMonthStart,
  },
};
