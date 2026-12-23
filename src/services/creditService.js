/**
 * Credit service — central credit management for SupaRank.
 *
 * Three credit pools, two levels:
 *
 *   USER-LEVEL (personal, shared across all orgs the user belongs to):
 *     - UserCredit.freeCredits: granted once on account creation, never expire.
 *
 *   ORG-LEVEL (shared by all members of the org):
 *     - Credit.subscriptionCredits: expire at billing cycle end.
 *     - Credit.generalCredits: purchased credits, promos — never expire.
 *
 * Deduction priority: org subscription → user free → org purchased.
 * Refunds go back to whichever pool they came from.
 *
 * 1 credit = 50 words of AI-generated content.
 */

const mongoose = require('mongoose');
const crypto = require('crypto');
const Credit = require('../models/Credit');
const UserCredit = require('../models/UserCredit');
const CreditTransaction = require('../models/CreditTransaction');
const UsageTracker = require('../models/UsageTracker');
const WorkspaceUsageTracker = require('../models/WorkspaceUsageTracker');
const tierService = require('./tierService');
const workspaceQuotaService = require('./workspaceQuotaService');
const { resolveCredits } = require('../config/creditRules');

// ─── Helpers ─────────────────────────────────────────────────

/**
 * Convert word count to credit cost.
 * @param {number} wordCount
 * @returns {number} credits (minimum 1 if wordCount > 0)
 */
function wordsToCredits(wordCount) {
  if (!wordCount || wordCount <= 0) return 0;
  return Math.ceil(wordCount / 50);
}

/**
 * Check if credit deduction is enabled for a feature on this tier.
 * @param {object} tierConfig - TierConfig document (with .custom field)
 * @param {string} featureKey - e.g. 'aiChat', 'contentAudit'
 * @returns {boolean} true if deduction is enabled (defaults true if flag undefined)
 */
function isFeatureEnabled(tierConfig, featureKey) {
  if (!tierConfig?.custom?.creditDeductionFlags) return true;
  const flag = tierConfig.custom.creditDeductionFlags[featureKey];
  return flag !== false; // undefined or true → enabled
}

// ─── Core operations ─────────────────────────────────────────

/**
 * Get or create a Credit document for an organization.
 */
async function getOrCreateCredit(orgId) {
  return Credit.getOrCreateForOrg(orgId);
}

/**
 * Get combined credit balance (org + user free credits).
 *
 * @param {string} orgId
 * @param {string} [userId] - if provided, includes user's free credits in total
 * @returns {{ subscription: number, general: number, userFree: number, total: number, expiresAt: Date|null }}
 */
async function getBalance(orgId, userId = null) {
  const credit = await getOrCreateCredit(orgId);

  // Auto-expire subscription credits if past expiration date
  if (credit.subscriptionCreditsExpireAt && new Date() > credit.subscriptionCreditsExpireAt) {
    const expired = credit.subscriptionCredits;
    if (expired > 0) {
      credit.subscriptionCredits = 0;
      credit.subscriptionCreditsExpireAt = null;
      await credit.save();

      await CreditTransaction.logTransaction({
        orgId,
        type: 'expiration',
        amount: -expired,
        pool: 'subscription',
        description: 'Subscription credits expired (auto)',
        balanceAfter: 0,
      });
    }
  }

  // Fetch user free credits if userId provided
  let userFree = 0;
  if (userId) {
    const userCredit = await UserCredit.findOne({ userId }).lean();
    userFree = userCredit?.freeCredits || 0;
  }

  return {
    subscription: credit.subscriptionCredits,
    general: credit.generalCredits,
    userFree,
    total: credit.subscriptionCredits + userFree + credit.generalCredits,
    expiresAt: credit.subscriptionCreditsExpireAt,
  };
}

/**
 * QA B112 (R6): credits a running operation holds (its preDeduct reservation,
 * rows still `pending`), per pool. preDeduct takes them out of the pools at
 * the start, so the pool balances read lower for the whole run, including the
 * minutes an AI run waits for the writer's answer, and the run then settles
 * (or refunds) them at its end. The balance a writer sees adds these back: a
 * hold is not a charge until settle() decides it. Spending checks keep using
 * getBalance (the pools), so a hold still cannot be spent twice.
 *
 * Org pools are counted for the org; the personal free pool for the user,
 * whichever org the hold was taken in (that pool is the user's, like
 * getBalance's userFree).
 *
 * @param {string} orgId
 * @param {string} [userId]
 * @param {{ orgPools?: boolean }} [opts] orgPools:false counts only the user's own pool
 * @returns {Promise<{ subscription: number, general: number, userFree: number, total: number }>}
 */
async function getHeld(orgId, userId = null, { orgPools = true } = {}) {
  const or = [];
  if (orgPools && orgId) or.push({ organizationId: orgId, pool: { $in: ['subscription', 'general'] } });
  if (userId) or.push({ userId, pool: 'user_free' });
  const held = { subscription: 0, general: 0, userFree: 0, total: 0 };
  if (or.length === 0) return held;
  const rows = await CreditTransaction.find({ type: 'deduction', status: 'pending', $or: or })
    .select('amount pool')
    .lean();
  for (const r of rows) {
    const n = Math.max(0, -(Number(r.amount) || 0));
    const key = r.pool === 'user_free' ? 'userFree' : r.pool;
    if (!Object.prototype.hasOwnProperty.call(held, key)) continue;
    held[key] += n;
    held.total += n;
  }
  return held;
}

/**
 * Check if organization + user can afford a credit cost.
 */
async function canAfford(orgId, amount, userId = null) {
  const { total } = await getBalance(orgId, userId);
  return total >= amount;
}

// ─── User free credit grants ────────────────────────────────

/**
 * Grant free credits to a user. Sets grantedAt on first grant.
 *
 * @param {string} userId
 * @param {number} amount
 * @param {string} [description]
 */
async function grantFreeCredits(userId, amount, description = 'Free-tier initial credits') {
  if (!amount || amount <= 0) return;

  const updated = await UserCredit.findOneAndUpdate(
    { userId },
    {
      $inc: { freeCredits: amount },
      $setOnInsert: { grantedAt: new Date() },
    },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );

  // If grantedAt wasn't set by $setOnInsert (doc already existed), set it now if null
  if (!updated.grantedAt) {
    updated.grantedAt = new Date();
    await updated.save();
  }

  await CreditTransaction.logTransaction({
    orgId: null,
    userId,
    type: 'general_grant',
    amount,
    pool: 'user_free',
    description,
    balanceAfter: updated.freeCredits,
  });

  console.log(`[creditService] Granted ${amount} free credits to user ${userId}`);
}

/**
 * Idempotent free credit grant — only grants if user has never received free credits.
 *
 * @param {string} userId
 * @param {number} amount
 */
async function grantFreeCreditsIfNew(userId, amount) {
  const existing = await UserCredit.findOne({ userId }).lean();
  if (existing?.grantedAt) return; // already granted
  await grantFreeCredits(userId, amount);
}

// ─── Pre-deduction (three-way split) ────────────────────────

// QA D2 (live test 2026-11-22): every member of an org reserves against the
// SAME UsageTracker{org, period} row (and, on org pools, the same Credit row),
// so runs started together (a team, two tabs, three runs at once) collide
// inside their transactions. Mongo answers the loser with WriteConflict (112,
// TransientTransactionError) and expects the transaction to be run again.
// Pre-fix: 3 immediate retries, then the raw Mongo error, which every caller
// answered as "402 insufficient credits" to a writer holding ~50,000 credits.
// Now: jittered exponential backoff, then a typed CREDITS_BUSY (503).
const RESERVE_MAX_ATTEMPTS = 6;
const RESERVE_BASE_DELAY_MS = 15;
const RESERVE_MAX_DELAY_MS = 250;
const RESERVE_DEADLINE_MS = 1500; // never hold a request longer than this on conflicts
const COMMIT_MAX_RETRIES = 3;     // re-sends of an unacknowledged COMMIT (same transaction)

const INSUFFICIENT_CREDITS = 'INSUFFICIENT_CREDITS';
const CREDITS_BUSY = 'CREDITS_BUSY';
const CREDITS_UNCONFIRMED = 'CREDITS_UNCONFIRMED';
const CREDITS_BUSY_MESSAGE = 'Your credits could not be checked just now. Nothing was charged. Please try again.';

/** The one genuine shortfall: the pools cannot cover the amount (or a client plan cap). */
function insufficientCreditsError(message = 'Insufficient credits') {
  const e = new Error(message);
  e.code = INSUFFICIENT_CREDITS;
  e.status = 402;
  e.retryable = false;
  return e;
}

/** Only this answers 402. Untyped throwers (older paths, test doubles) word it the same way. */
function isInsufficientCreditsError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.code === INSUFFICIENT_CREDITS) return true;
  return typeof err.message === 'string' && /^(insufficient credits|not enough credits)\b/i.test(err.message.trim());
}

/** Conflicts outlasted the retries. No transaction committed, so nothing was charged. */
function creditsBusyError(cause, attempts) {
  const e = new Error(CREDITS_BUSY_MESSAGE);
  e.code = CREDITS_BUSY;
  e.clientCode = 'credits_busy'; // clientPresenter copy: 503, retryable
  e.status = 503;
  e.retryable = true;
  e.attempts = attempts;
  if (cause) e.cause = cause;
  return e;
}

function isCreditsBusyError(err) {
  return !!err && err.code === CREDITS_BUSY;
}

/** A COMMIT that was sent but never acknowledged, even after re-sending it. */
function creditsUnconfirmedError(cause) {
  const e = new Error('Credit reservation outcome unknown');
  e.code = CREDITS_UNCONFIRMED;
  e.retryable = false;
  if (cause) e.cause = cause;
  return e;
}

function hasMongoLabel(err, label) {
  if (!err || typeof err !== 'object') return false;
  try {
    if (typeof err.hasErrorLabel === 'function' && err.hasErrorLabel(label)) return true;
  } catch { /* fall through to the plain array */ }
  return Array.isArray(err.errorLabels) && err.errorLabels.includes(label);
}

function isWriteConflict(err) {
  if (!err || typeof err !== 'object') return false;
  return err.code === 112 || err.codeName === 'WriteConflict' ||
    (typeof err.message === 'string' && /write conflict during plan execution/i.test(err.message));
}

// The usage counters a reservation upserts, as the sorted field list of their
// unique index: UsageTracker{organizationId, period} and
// WorkspaceUsageTracker{workspaceId, period}.
const COUNTER_UPSERT_KEYS = new Set(['organizationId,period', 'period,workspaceId']);

/** Sorted field list of the unique index a duplicate-key error names, or null. */
function duplicateKeyFields(err) {
  const kp = err?.keyPattern ?? err?.errorResponse?.keyPattern;
  if (kp && typeof kp === 'object') return Object.keys(kp).sort().join(',');
  const m = typeof err?.message === 'string' ? /index: (\S+) dup key/.exec(err.message) : null;
  // Default index names are field_direction pairs: organizationId_1_period_1.
  return m ? m[1].split('_').filter((_, i) => i % 2 === 0).sort().join(',') : null;
}

/**
 * D2 review: 11000 is the first-of-period upsert race ONLY on a counter's own
 * key. Running the transaction again is safe there (nothing applied; the next
 * attempt finds the row). Inside a transaction the server reports that race as
 * WriteConflict 112 (probed on the test replica set, both interleavings), so
 * any other 11000 here is a real unique-index violation. Retrying it for 1.5 s
 * and then answering "busy, nothing charged, try again" hid a permanent fault
 * behind a retry prompt.
 */
function isCounterUpsertRace(err) {
  return err?.code === 11000 && COUNTER_UPSERT_KEYS.has(duplicateKeyFields(err));
}

/**
 * An error raised BEFORE the commit was sent. Nothing of the transaction can be
 * applied then, so running it again can never charge twice.
 */
function isTransientReserveError(err) {
  // A duplicate key is transient only as the counter-upsert race, whatever its labels.
  if (err?.code === 11000) return isCounterUpsertRace(err);
  return isWriteConflict(err) ||
    hasMongoLabel(err, 'TransientTransactionError') ||
    hasMongoLabel(err, 'UnknownTransactionCommitResult');
}

// Database errors whose message can quote document values (a duplicate key's
// message prints the key's values; a validation message prints the field's).
const DB_ERROR_NAME = /^Mongo|Mongoose|ValidationError|CastError|DocumentNotFoundError|VersionError|ParallelSaveError/;

/**
 * D2 review: one-line, log-safe description of a reservation error. Name,
 * codes, labels, the index of a duplicate key, attempts, elapsed ms and the
 * group id; never the error object and never a database message. Our own
 * typed errors and plain runtime errors keep their (truncated) message.
 */
function describeReserveError(err, depth = 0) {
  if (!err || typeof err !== 'object') return String(err);
  const out = [err.name || 'Error'];
  if (err.code != null) out.push(`code=${err.code}${err.codeName ? `/${err.codeName}` : ''}`);
  let labels = [];
  try { labels = Array.isArray(err.errorLabels) ? err.errorLabels : []; } catch { /* ignore */ }
  if (labels.length) out.push(`labels=${labels.join('+')}`);
  if (err.code === 11000) out.push(`index=${duplicateKeyFields(err) || 'unknown'}`);
  if (err.attempts) out.push(`attempts=${err.attempts}`);
  if (Number.isFinite(err.elapsedMs)) out.push(`ms=${err.elapsedMs}`);
  if (err.groupId) out.push(`group=${err.groupId}`);
  if (!DB_ERROR_NAME.test(err.name || '') && typeof err.message === 'string') {
    out.push(JSON.stringify(err.message.slice(0, 160)));
  }
  if (err.cause && depth < 1) out.push(`cause=(${describeReserveError(err.cause, depth + 1)})`);
  return out.join(' ');
}

const READ_BACK_MAX_MS = 2000;

/**
 * D2 review: the CREDITS_UNCONFIRMED mitigation. The pending rows are written
 * only after a confirmed commit (the best-effort audit design, unchanged), so a
 * commit that applied but was never acknowledged left credits gone with no row
 * for settle, refund or the orphan sweep to reach. It takes every re-send of
 * the COMMIT failing without an answer (each re-send also retried once by the
 * driver, waiting for a primary): a long primary outage, a partition, or lost
 * majority (then the commit has usually APPLIED on the primary). Rare, but
 * then credits were lost silently.
 *
 * So the rows the transaction wrote are read back ONCE (primary, read concern
 * local, so a commit applied but not yet replicated counts; outside the
 * session) and compared with the before and after pictures taken inside it.
 * A transaction is all or nothing:
 *  - every row shows the after picture  -> 'applied': recorded as a normal
 *    pending reservation, so settle, refund and the sweep reach it;
 *  - every row shows the before picture -> 'not_applied': answered busy,
 *    nothing was charged, and NOT run again (no new transaction races it);
 *  - anything else (a concurrent change, a failed read) -> 'unknown'.
 * Accepted edges, never an overcharge: an identical concurrent reservation that
 * landed while ours did not reads as 'applied', and an applied commit later
 * rolled back by a failover leaves a pending row with nothing behind it; both
 * favour the writer by at most `amount`.
 *
 * OPERATOR, verdict 'unknown' (the only case left to a person). The one
 * `[credit-reconcile]` line holds the group id, org, user, amount, the split
 * per pool, the period(s) and both pictures; the caller's failure line carries
 * the same group id and the reference the writer quotes. No CreditTransaction
 * row carries this group id, by design.
 *  1. Did it apply? UsageTracker{organizationId, period}.creditsUsed exceeds
 *     what the period's ledger rows explain (deductions, pending or settled,
 *     net of their refunds) by exactly `amount` if it did, by 0 if it did not.
 *  2. If it applied, reverse it: add split.subscription back to
 *     Credit.subscriptionCredits, split.general to Credit.generalCredits and
 *     split.userFree to UserCredit.freeCredits; lower creditsUsed by `amount`
 *     on UsageTracker (and on WorkspaceUsageTracker{workspaceId, wsPeriod} when
 *     wsPeriod is set); log one 'refund' CreditTransaction per pool with
 *     metadata.groupId. split.subscriptionExpired went to expiry, not to the
 *     charge: never add it back.
 *  3. If it did not apply, nothing is owed.
 */
async function readBackReservation(plan) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const judge = (now, pic) => (same(now, pic.after) ? 'after' : same(now, pic.before) ? 'before' : 'other');
  const one = (q) => q.read('primary').readConcern('local').maxTimeMS(READ_BACK_MAX_MS).lean();
  try {
    if (!Number.isFinite(plan.used?.after)) return { verdict: 'unknown', observed: null, readError: 'no counter picture' };
    const reads = [];
    if (plan.credit) {
      reads.push(one(Credit.findOne({ organizationId: plan.orgId }).select('subscriptionCredits generalCredits'))
        .then((d) => ['credit', judge([d?.subscriptionCredits ?? 0, d?.generalCredits ?? 0], plan.credit)]));
    }
    if (plan.userFree) {
      reads.push(one(UserCredit.findOne({ userId: plan.userId }).select('freeCredits'))
        .then((d) => ['userFree', judge(d?.freeCredits ?? 0, plan.userFree)]));
    }
    reads.push(one(UsageTracker.findOne({ organizationId: plan.orgId, period: plan.period }).select('creditsUsed'))
      .then((d) => ['used', judge(d?.creditsUsed ?? 0, plan.used)]));
    if (plan.wsUsed) {
      reads.push(one(WorkspaceUsageTracker.findOne({ workspaceId: plan.wsWorkspaceId, period: plan.wsPeriod }).select('creditsUsed'))
        .then((d) => ['wsUsed', judge(d?.creditsUsed ?? 0, plan.wsUsed)]));
    }
    const observed = Object.fromEntries(await Promise.all(reads));
    const states = Object.values(observed);
    const verdict = states.every((s) => s === 'after') ? 'applied'
      : states.every((s) => s === 'before') ? 'not_applied' : 'unknown';
    return { verdict, observed };
  } catch (e) {
    return { verdict: 'unknown', observed: null, readError: describeReserveError(e) };
  }
}

const RECONCILE_ACTION = {
  applied: 'recorded as a normal pending reservation',
  not_applied: 'answered credits_busy, nothing charged',
  unknown: 'answered CREDITS_UNCONFIRMED, operator must reconcile (creditService.js readBackReservation)',
};
const RECONCILE_ID_KEYS = ['contentId', 'trackerId', 'avatarId'];

/** The one structured line an unacknowledged commit produces (ids and numbers only). */
function logReconcile(fields, metadata) {
  try {
    const ids = {};
    for (const k of RECONCILE_ID_KEYS) if (metadata?.[k] != null) ids[k] = String(metadata[k]);
    console.error(`[credit-reconcile] ${JSON.stringify({
      event: 'reservation_commit_unacknowledged',
      at: new Date().toISOString(),
      action: RECONCILE_ACTION[fields.verdict],
      ...fields,
      ...ids,
    })}`);
  } catch { /* a log line must never break the money path */ }
}

/** A COMMIT that definitely did not apply (the server aborted the transaction). */
function isFailedCommit(err) {
  return !hasMongoLabel(err, 'UnknownTransactionCommitResult') &&
    (hasMongoLabel(err, 'TransientTransactionError') || isWriteConflict(err));
}

/**
 * Exponential ceiling (15, 30, 60, 120, 240 ms; capped at 250) with full jitter
 * over [5 ms, ceiling]: the widest spread for a herd of contenders, with a small
 * floor so a retry never lands on the winner still committing. Worst case over
 * 6 attempts: 465 ms of waiting.
 */
function reserveBackoffMs(retry) {
  const ceiling = Math.min(RESERVE_MAX_DELAY_MS, RESERVE_BASE_DELAY_MS * 2 ** retry);
  const floor = Math.min(5, ceiling);
  return Math.round(floor + Math.random() * (ceiling - floor));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function abortQuietly(session) {
  // The server aborts an unfinished transaction on its own; never let the
  // abort hide the error that caused it.
  try { await session.abortTransaction(); } catch { /* ignore */ }
}

function endQuietly(session) {
  try {
    const p = session.endSession();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch { /* ignore */ }
}

/**
 * Commit once; if the answer is lost (UnknownTransactionCommitResult), re-send
 * the COMMIT of the SAME transaction. The server applies a transaction once
 * and answers a repeated commit with the first outcome, so this can never
 * charge twice. Re-running the transaction instead could (a fresh transaction
 * would deduct again). Throws the commit error when the commit definitely
 * failed, or CREDITS_UNCONFIRMED when its outcome stays unknown.
 */
async function commitReservation(session) {
  for (let retry = 0; ; retry++) {
    try {
      await session.commitTransaction();
      return;
    } catch (err) {
      if (!hasMongoLabel(err, 'UnknownTransactionCommitResult')) throw err;
      if (retry >= COMMIT_MAX_RETRIES) throw creditsUnconfirmedError(err);
      await sleep(reserveBackoffMs(retry));
    }
  }
}

/**
 * Pre-deduct credits (reserve for a pending operation).
 *
 * Deduction order: org subscription → org purchased → user free.
 * Uses a MongoDB transaction for cross-collection atomicity.
 *
 * @param {string} orgId
 * @param {string} userId - user who triggered the operation
 * @param {number} amount - credits to deduct
 * @param {string} feature - feature key (e.g. 'aiChat')
 * @param {object} [metadata] - extra context
 * @returns {{ transactionId: string, deducted: number, balanceAfter: object }}
 * @throws INSUFFICIENT_CREDITS (402, isInsufficientCreditsError): a genuine shortfall.
 * @throws CREDITS_BUSY (503, retryable, isCreditsBusyError): write conflicts outlasted
 *   the retries; no transaction committed, nothing was charged.
 * @throws CREDITS_UNCONFIRMED: a commit was sent and never acknowledged, and the
 *   read-back could not tell whether it applied (readBackReservation: 'applied'
 *   returns normally, 'not_applied' throws CREDITS_BUSY). Never re-run (that
 *   could charge twice); err.groupId names the [credit-reconcile] line.
 * Anything else is rethrown as is.
 */
async function preDeduct(orgId, userId, amount, feature, metadata = {}) {
  if (amount <= 0) {
    return { transactionId: null, deducted: 0, balanceAfter: { subscription: 0, general: 0, userFree: 0 } };
  }

  // F10-01: stable group identifier so settle/refund can find ALL pending txs
  // from this deduction across pools, regardless of their (slightly different)
  // createdAt timestamps. Pre-fix the related-tx query used `createdAt: tx.createdAt`
  // (exact equality), which only matched the queried tx because each sequential
  // logTransaction call produced a different timestamp.
  const groupId = crypto.randomUUID();

  // Phase 17 (DARK): resolve client-billing BEFORE the transaction (read-only
  // reference data, not session-bound). Returns null unless saasMode is live AND
  // metadata.workspaceId names a client-billed workspace — so with the flag dark
  // wsBilled is always null and every branch below is byte-identical to pre-P17.
  let wsBilled = null;
  if (metadata.workspaceId) {
    // WSP-5: only the charged org's client billing counts (a workspace moved
    // away from another org is never capped by that org's plan).
    const limits = await workspaceQuotaService.resolveWorkspacePlanLimits(
      metadata.workspaceId,
      orgId ? { organizationId: orgId } : {}
    );
    if (limits) {
      wsBilled = {
        workspaceId: metadata.workspaceId,
        creditsLimit: limits.creditsPerMonth ?? null, // null = unlimited on the plan
        period: tierService.getPeriod('monthly'),
      };
    }
  }

  let lastConflict = null;
  let attempts = 0;
  const startedAt = Date.now();
  for (let attempt = 0; attempt < RESERVE_MAX_ATTEMPTS; attempt++) {
    attempts = attempt + 1;
    const session = await mongoose.startSession();
    // D2: how far this attempt got. Until the COMMIT is sent nothing can be
    // applied, so the attempt may run again; once sent, only the commit itself
    // is re-sent (commitReservation); once committed, never abort or re-run.
    let commitSent = false;
    let committed = false;
    try {
      session.startTransaction();

      const credit = await Credit.findOne({ organizationId: orgId }).session(session);
      const userCredit = userId
        ? await UserCredit.findOne({ userId }).session(session)
        : null;

      const subAvail = credit?.subscriptionCredits || 0;
      const userFreeAvail = userCredit?.freeCredits || 0;
      const orgGeneralAvail = credit?.generalCredits || 0;

      // Auto-expire subscription credits
      let subEffective = subAvail;
      if (credit?.subscriptionCreditsExpireAt && new Date() > credit.subscriptionCreditsExpireAt) {
        subEffective = 0;
      }

      // Phase 17 (DARK): hard-cap a client-billed workspace at its plan's monthly
      // credit allocation. Checked INSIDE the txn against the committed counter so
      // concurrent generations can't race past the cap. Throws the typed
      // shortfall → callers answer 402. Inert when wsBilled is null (flag dark).
      if (wsBilled?.creditsLimit != null) {
        const wsRow = await WorkspaceUsageTracker.findOne(
          { workspaceId: wsBilled.workspaceId, period: wsBilled.period }
        ).session(session);
        const wsUsed = wsRow?.creditsUsed || 0;
        if (wsUsed + amount > wsBilled.creditsLimit) {
          throw insufficientCreditsError('Insufficient credits: client plan monthly limit reached');
        }
      }

      // Three-way split: subscription → org purchased → user free (personal
      // credits last). B1: a client-billed workspace draws ONLY from the agency's
      // org pool — never a member's personal free credits (the agency is billing
      // a client for this work), so user_free is excluded from the overflow.
      const fromSubscription = Math.min(subEffective, amount);
      let remaining = amount - fromSubscription;
      const fromOrgGeneral = Math.min(orgGeneralAvail, remaining);
      remaining -= fromOrgGeneral;
      const fromUserFree = wsBilled ? 0 : Math.min(userFreeAvail, remaining);
      const totalDeducted = fromSubscription + fromUserFree + fromOrgGeneral;

      if (totalDeducted < amount) {
        throw insufficientCreditsError();
      }

      // Atomic decrements within the transaction
      const wroteCredit = !!credit && (fromSubscription > 0 || fromOrgGeneral > 0);
      const subExpired = wroteCredit ? subAvail - subEffective : 0; // credits lost to expiry
      if (wroteCredit) {
        await Credit.findOneAndUpdate(
          { organizationId: orgId },
          {
            $inc: {
              subscriptionCredits: -(fromSubscription + subExpired),
              generalCredits: -fromOrgGeneral,
            },
            ...(subExpired > 0 ? { $set: { subscriptionCreditsExpireAt: null } } : {}),
          },
          { session }
        );
      }

      if (fromUserFree > 0 && userId) {
        await UserCredit.findOneAndUpdate(
          { userId },
          { $inc: { freeCredits: -fromUserFree } },
          { session }
        );
      }

      // F10-03: include UsageTracker.creditsUsed increment INSIDE the same
      // transaction so a deduction and its usage entry commit-or-fail together.
      // Pre-fix the increment ran AFTER session.commitTransaction(); a DB blip on
      // the increment left credits deducted but usage counter never raised, and
      // the eventual orphan refund (line 487) then DECREMENTED a never-raised
      // counter, driving creditsUsed NEGATIVE and silently letting users
      // exceed their monthly quota until the period rolled over.
      const { config } = await tierService.getOrgTierConfig(orgId);
      const limitType = config?.creditLimitType || 'monthly';
      const period = tierService.getPeriod(limitType);
      const usageRow = await UsageTracker.findOneAndUpdate(
        { organizationId: orgId, period },
        { $inc: { creditsUsed: totalDeducted } },
        { upsert: true, new: true, setDefaultsOnInsert: true, session }
      );

      // Phase 17 (DARK): mirror the consumption onto the client-billed workspace's
      // own counter, in the SAME transaction, so the monthly cap stays accurate.
      let wsUsageRow = null;
      if (wsBilled) {
        wsUsageRow = await WorkspaceUsageTracker.findOneAndUpdate(
          { workspaceId: wsBilled.workspaceId, period: wsBilled.period },
          { $inc: { creditsUsed: totalDeducted } },
          { upsert: true, new: true, setDefaultsOnInsert: true, session }
        );
      }

      // D2 review: the before/after picture of every row this transaction
      // wrote, for the one read-back an unacknowledged COMMIT gets.
      const counterPicture = (row) => (Number.isFinite(row?.creditsUsed)
        ? { before: row.creditsUsed - totalDeducted, after: row.creditsUsed } : null);
      const readBackPlan = {
        orgId, userId, period,
        wsWorkspaceId: wsBilled?.workspaceId ?? null,
        wsPeriod: wsBilled?.period ?? null,
        credit: wroteCredit ? {
          before: [subAvail, orgGeneralAvail],
          after: [subAvail - fromSubscription - subExpired, orgGeneralAvail - fromOrgGeneral],
        } : null,
        userFree: fromUserFree > 0 && userId ? { before: userFreeAvail, after: userFreeAvail - fromUserFree } : null,
        used: counterPicture(usageRow),
        wsUsed: wsBilled ? counterPicture(wsUsageRow) : null,
      };

      commitSent = true;
      try {
        await commitReservation(session);
      } catch (commitErr) {
        if (commitErr?.code !== CREDITS_UNCONFIRMED) throw commitErr;
        // D2 review: never re-run (a fresh transaction could charge twice) and
        // never guess. Read the outcome back once and answer from it.
        const { verdict, observed, readError } = await readBackReservation(readBackPlan);
        logReconcile({
          verdict, groupId, orgId: String(orgId), userId: userId ? String(userId) : null,
          workspaceId: metadata.workspaceId ? String(metadata.workspaceId) : null,
          feature, amount, attempts,
          split: { subscription: fromSubscription, general: fromOrgGeneral, userFree: fromUserFree, subscriptionExpired: subExpired },
          period, wsPeriod: readBackPlan.wsPeriod,
          expected: { credit: readBackPlan.credit, userFree: readBackPlan.userFree, used: readBackPlan.used, wsUsed: readBackPlan.wsUsed },
          observed, ...(readError ? { readError } : {}),
          cause: describeReserveError(commitErr.cause || commitErr),
        }, metadata);
        if (verdict === 'not_applied') {
          const busy = creditsBusyError(commitErr.cause || commitErr, attempts);
          busy.elapsedMs = Date.now() - startedAt;
          busy.groupId = groupId;
          busy.commitUnacknowledged = true; // answered from the read-back: never run again
          throw busy;
        }
        if (verdict !== 'applied') {
          commitErr.groupId = groupId;
          throw commitErr;
        }
        // 'applied': charged exactly once. Record it like any committed reservation.
      }
      committed = true;
      endQuietly(session);
      if (attempts > 1) {
        console.log(`[creditService] reservation committed on attempt ${attempts} (write conflicts) org=${orgId} group=${groupId}`);
      }

      // Log transactions AFTER commit (one per pool touched). Audit log
      // failures here are informational only — the balance + usage commit is
      // already durable. Wrap each in try/catch so a log hiccup doesn't
      // propagate and confuse the caller about the deduction's success.
      const transactions = [];
      const safeLog = async (params) => {
        try {
          return await CreditTransaction.logTransaction(params);
        } catch (logErr) {
          console.error('[creditService] preDeduct audit log failed:', logErr.message);
          return null;
        }
      };

      // Carry the workspace period on each pooled tx so settle/refund can mirror
      // the reversal onto the workspace counter (only present when client-billed).
      const logMeta = wsBilled
        ? { ...metadata, feature, estimatedTotal: amount, groupId, wsBilledPeriod: wsBilled.period }
        : { ...metadata, feature, estimatedTotal: amount, groupId };

      if (fromSubscription > 0) {
        const tx = await safeLog({
          orgId,
          userId,
          type: 'deduction',
          amount: -fromSubscription,
          pool: 'subscription',
          description: `${feature}: ${amount} credits`,
          metadata: logMeta,
          balanceAfter: subEffective - fromSubscription,
          status: 'pending',
        });
        if (tx) transactions.push(tx);
      }

      if (fromUserFree > 0) {
        const tx = await safeLog({
          orgId,
          userId,
          type: 'deduction',
          amount: -fromUserFree,
          pool: 'user_free',
          description: `${feature}: ${amount} credits`,
          metadata: logMeta,
          balanceAfter: userFreeAvail - fromUserFree,
          status: 'pending',
        });
        if (tx) transactions.push(tx);
      }

      if (fromOrgGeneral > 0) {
        const tx = await safeLog({
          orgId,
          userId,
          type: 'deduction',
          amount: -fromOrgGeneral,
          pool: 'general',
          description: `${feature}: ${amount} credits`,
          metadata: logMeta,
          balanceAfter: orgGeneralAvail - fromOrgGeneral,
          status: 'pending',
        });
        if (tx) transactions.push(tx);
      }

      return {
        transactionId: transactions[0]?._id?.toString() || null,
        deducted: totalDeducted,
        balanceAfter: {
          subscription: subEffective - fromSubscription,
          userFree: userFreeAvail - fromUserFree,
          general: orgGeneralAvail - fromOrgGeneral,
        },
      };
    } catch (err) {
      // Already charged: a later hiccup must never abort or re-run it.
      if (committed) throw err;
      // Pre-fix this aborted unconditionally; after a sent commit the driver
      // refuses ("Cannot call abortTransaction after calling commitTransaction")
      // and that error replaced the real one.
      if (!commitSent) await abortQuietly(session);
      endQuietly(session);

      // An unacknowledged commit was answered from its read-back (one
      // [credit-reconcile] line above): never run again, never logged twice.
      if (err?.code === CREDITS_UNCONFIRMED || err?.commitUnacknowledged) throw err;
      // A genuine shortfall and every non-transient error keep today's path.
      const retryable = commitSent ? isFailedCommit(err) : isTransientReserveError(err);
      if (!retryable) throw err;

      lastConflict = err;
      if (attempt + 1 >= RESERVE_MAX_ATTEMPTS) break;
      const delay = reserveBackoffMs(attempt);
      if (Date.now() - startedAt + delay > RESERVE_DEADLINE_MS) break;
      await sleep(delay);
    }
  }

  // D2 review: no line here. Every caller logs ONE line per failure, with its
  // own ids (run, tracker, feature) and describeReserveError(err), which prints
  // what this error carries: attempts, elapsed ms, group id and the cause's codes.
  const busy = creditsBusyError(lastConflict, attempts);
  busy.elapsedMs = Date.now() - startedAt;
  busy.groupId = groupId;
  throw busy;
}

// ─── Pool-aware refund helper ───────────────────────────────

/**
 * Refund credits back to the pool they were deducted from.
 * @param {object} tx - CreditTransaction document
 * @param {number} refundAmount
 */
async function _refundToPool(tx, refundAmount) {
  if (refundAmount <= 0) return;

  // F10-04 + F10-05: single roundtrip for credit + balance read via `{ new: true }`,
  // and wrap the audit log in try/catch so a log failure doesn't propagate (the
  // balance is the source of truth; the log is informational, eventually
  // reconstructable from balanceAfter snapshots).
  const safeLog = async (params) => {
    try {
      await CreditTransaction.logTransaction(params);
    } catch (logErr) {
      console.error('[creditService] refund audit log failed:', logErr.message);
    }
  };

  if (tx.pool === 'user_free' && tx.userId) {
    const updated = await UserCredit.findOneAndUpdate(
      { userId: tx.userId },
      { $inc: { freeCredits: refundAmount } },
      { new: true }
    );
    await safeLog({
      orgId: tx.organizationId,
      userId: tx.userId,
      type: 'refund',
      amount: refundAmount,
      pool: 'user_free',
      description: 'Refund to user free credits',
      metadata: { feature: tx.metadata?.feature },
      balanceAfter: updated?.freeCredits || 0,
      relatedTransactionId: tx._id,
    });
  } else if (tx.pool === 'subscription' && tx.organizationId) {
    const updated = await Credit.findOneAndUpdate(
      { organizationId: tx.organizationId },
      { $inc: { subscriptionCredits: refundAmount } },
      { new: true }
    );
    await safeLog({
      orgId: tx.organizationId,
      userId: tx.userId,
      type: 'refund',
      amount: refundAmount,
      pool: 'subscription',
      description: 'Refund to subscription credits',
      metadata: { feature: tx.metadata?.feature },
      balanceAfter: updated?.subscriptionCredits || 0,
      relatedTransactionId: tx._id,
    });
  } else if (tx.organizationId) {
    // 'general' pool (org purchased credits)
    const updated = await Credit.findOneAndUpdate(
      { organizationId: tx.organizationId },
      { $inc: { generalCredits: refundAmount } },
      { new: true }
    );
    await safeLog({
      orgId: tx.organizationId,
      userId: tx.userId,
      type: 'refund',
      amount: refundAmount,
      pool: 'general',
      description: 'Refund to org purchased credits',
      metadata: { feature: tx.metadata?.feature },
      balanceAfter: updated?.generalCredits || 0,
      relatedTransactionId: tx._id,
    });
  }
}

// ─── Settle / Refund ────────────────────────────────────────

/**
 * Settle a pending pre-deduction with actual credit cost.
 *
 * If actual < estimated: refund difference back to each pool proportionally.
 *
 * @param {string} transactionId - the original pending transaction ID
 * @param {number} actualAmount - the real credit cost
 * @returns {{ refunded: number }}
 */
async function settle(transactionId, actualAmount) {
  if (!transactionId) return { refunded: 0 };

  // F10-02: atomic claim. Pre-fix `findById` + `if status !== 'pending' return`
  // was a check-then-act race — a concurrent settle/orphan-refund could BOTH
  // read 'pending', both call _refundToPool's unconditional $inc, and double-
  // credit the user. Now we use findOneAndUpdate to atomically transition the
  // primary tx into a temp 'settling' state; if someone else got there first
  // the filter doesn't match and we return cleanly.
  const tx = await CreditTransaction.findOneAndUpdate(
    { _id: transactionId, status: 'pending' },
    { $set: { status: 'settling' } },
    { new: true }
  );
  if (!tx) return { refunded: 0 };

  // F10-01: prefer the stable groupId from metadata; fall back to the legacy
  // createdAt query for transactions that predate the groupId rollout.
  const groupId = tx.metadata?.groupId;
  const relatedFilter = groupId
    ? { 'metadata.groupId': groupId }
    : {
        'metadata.estimatedTotal': tx.metadata?.estimatedTotal,
        createdAt: tx.createdAt,
        $or: [
          { organizationId: tx.organizationId },
          { userId: tx.userId, pool: 'user_free' },
        ],
      };

  // F10-02: atomic claim of related txs too. updateMany returns modifiedCount;
  // the primary tx is already 'settling' so it isn't re-claimed.
  await CreditTransaction.updateMany(
    { ...relatedFilter, _id: { $ne: tx._id }, status: 'pending' },
    { $set: { status: 'settling' } }
  );
  // Fetch the full claimed set (primary + relatives) for processing.
  const relatedTxs = await CreditTransaction.find({ ...relatedFilter, status: 'settling' });

  const totalDeducted = relatedTxs.reduce((sum, t) => sum + Math.abs(t.amount), 0);
  let refundRemaining = Math.max(0, totalDeducted - actualAmount);

  if (refundRemaining > 0) {
    // Refund POOLS in reverse deduction order: user free → org purchased →
    // subscription. Bounded by what was actually recorded (a dropped tx log
    // can't be refunded to its pool — see the counter note below).
    const refundOrder = [...relatedTxs].sort((a, b) => {
      const order = { user_free: 0, general: 1, subscription: 2 };
      return (order[a.pool] ?? 9) - (order[b.pool] ?? 9);
    });

    for (const rtx of refundOrder) {
      if (refundRemaining <= 0) break;
      const amt = Math.min(Math.abs(rtx.amount), refundRemaining);
      await _refundToPool(rtx, amt);
      refundRemaining -= amt;
    }
  }

  // Correct the usage counters by the TRUE over-charge (estimate − actual), based
  // on the authoritative deducted amount captured at preDeduct time — NOT the sum
  // of the persisted pool txs. preDeduct always deducts exactly `estimatedTotal`
  // (it throws if the pools can't cover it) and increments the counters by that
  // in-transaction, but the pool tx logs are best-effort: a dropped log would make
  // a persisted-sum-based reversal short (or skip it entirely when the dropped tx
  // was the excess), permanently over-counting creditsUsed against both the org
  // tier and the workspace cap. Basing the counter reversal on estimatedTotal is
  // exact in the normal case and self-healing when a log is lost. (Legacy txs
  // without the marker fall back to the persisted total.)
  const authDeducted = tx.metadata?.estimatedTotal ?? totalDeducted;
  const counterRefund = Math.max(0, authDeducted - actualAmount);
  if (counterRefund > 0) {
    if (tx.organizationId) {
      const { config } = await tierService.getOrgTierConfig(tx.organizationId);
      const period = tierService.getPeriod(config?.creditLimitType || 'monthly');
      await UsageTracker.increment(tx.organizationId, 'creditsUsed', period, -counterRefund);
    }
    // Phase 17 (DARK): mirror onto the client-billed workspace counter (present
    // only when preDeduct tagged the group as client-billed).
    const wsId = tx.metadata?.workspaceId;
    const wsPeriod = tx.metadata?.wsBilledPeriod;
    if (wsId && wsPeriod) {
      await WorkspaceUsageTracker.increment(wsId, 'creditsUsed', wsPeriod, -counterRefund);
    }
  }

  // Mark all claimed transactions as settled
  await CreditTransaction.updateMany(
    { _id: { $in: relatedTxs.map((t) => t._id) } },
    { $set: { status: 'settled' } }
  );

  // Fire-and-forget low balance check now that the deduction is final
  maybeNotifyLowBalance(tx.organizationId);

  return { refunded: Math.max(0, totalDeducted - actualAmount) };
}

/**
 * Full refund of a pending pre-deduction (operation failed/aborted).
 *
 * Refunds each pool's portion back to that pool.
 *
 * @param {string} transactionId
 * @returns {{ refunded: number }}
 */
async function refund(transactionId) {
  if (!transactionId) return { refunded: 0 };

  // F10-02: atomic claim — see settle() for full rationale. Note we only claim
  // when status is 'pending'; an already-settled or already-refunded tx is
  // not re-processed.
  const tx = await CreditTransaction.findOneAndUpdate(
    { _id: transactionId, status: 'pending' },
    { $set: { status: 'refunding' } },
    { new: true }
  );
  if (!tx) return { refunded: 0 };

  // F10-01: groupId-aware related-tx lookup with legacy fallback.
  const groupId = tx.metadata?.groupId;
  const relatedFilter = groupId
    ? { 'metadata.groupId': groupId }
    : {
        'metadata.estimatedTotal': tx.metadata?.estimatedTotal,
        createdAt: tx.createdAt,
        $or: [
          { organizationId: tx.organizationId },
          { userId: tx.userId, pool: 'user_free' },
        ],
      };

  await CreditTransaction.updateMany(
    { ...relatedFilter, _id: { $ne: tx._id }, status: 'pending' },
    { $set: { status: 'refunding' } }
  );
  const relatedTxs = await CreditTransaction.find({ ...relatedFilter, status: 'refunding' });

  let totalRefunded = 0;
  for (const rtx of relatedTxs) {
    const amt = Math.abs(rtx.amount);
    await _refundToPool(rtx, amt);
    totalRefunded += amt;
  }

  // Fully reverse the usage counters by the AUTHORITATIVE deducted amount captured
  // at preDeduct time — not the persisted pool sum — so a dropped best-effort tx
  // log can't leave creditsUsed over-counted against the org tier or workspace cap.
  // Normal case: authDeducted === totalRefunded (identical to before). Legacy txs
  // without the marker fall back to the persisted sum.
  const authDeducted = tx.metadata?.estimatedTotal ?? totalRefunded;
  if (authDeducted > 0 && tx.organizationId) {
    const { config } = await tierService.getOrgTierConfig(tx.organizationId);
    const period = tierService.getPeriod(config?.creditLimitType || 'monthly');
    await UsageTracker.increment(tx.organizationId, 'creditsUsed', period, -authDeducted);

    // Phase 17 (DARK): mirror on the client-billed workspace counter.
    const wsId = tx.metadata?.workspaceId;
    const wsPeriod = tx.metadata?.wsBilledPeriod;
    if (wsId && wsPeriod) {
      await WorkspaceUsageTracker.increment(wsId, 'creditsUsed', wsPeriod, -authDeducted);
    }
  }

  // Mark all claimed transactions as refunded
  await CreditTransaction.updateMany(
    { _id: { $in: relatedTxs.map((t) => t._id) } },
    { $set: { status: 'refunded' } }
  );

  return { refunded: totalRefunded };
}

/**
 * QA R9 final review bill-02: give back part of a reservation group that
 * settle() already settled at `settled` credits. Used once per run, by
 * aiRunLedger, when a held AI run that its timer settled in full is then
 * reported as not received inside the outcome window (SPEC-R9 G2: never the
 * full class price for edits the writer did not get). The caller claims the
 * adjustment, so this is never repeated for a run.
 *
 * Pools are walked in settle()'s refund order (user free, org purchased,
 * subscription). What settle() already gave back is skipped first, so each pool
 * gets back at most what it still paid. Usage counters are reversed by the
 * amount given back, as settle() does for its own refund.
 *
 * @param {string} transactionId - the reservation's primary transaction
 * @param {{settled: number, amount: number}} opts
 * @returns {{ refunded: number }}
 */
async function refundSettledPart(transactionId, { settled, amount } = {}) {
  const want = Math.max(0, Math.floor(Number(amount) || 0));
  if (!transactionId || want <= 0) return { refunded: 0 };
  const tx = await CreditTransaction.findById(transactionId);
  if (!tx || tx.status !== 'settled') return { refunded: 0 };
  const groupId = tx.metadata?.groupId;
  const group = groupId ? await CreditTransaction.find({ 'metadata.groupId': groupId, status: 'settled' }) : [tx];
  const order = { user_free: 0, general: 1, subscription: 2 };
  const sorted = [...group].sort((a, b) => (order[a.pool] ?? 9) - (order[b.pool] ?? 9));
  const totalDeducted = sorted.reduce((sum, t) => sum + Math.abs(t.amount), 0);
  // settle() gave back (deducted - settled) in this same order.
  let skip = Math.max(0, totalDeducted - Math.max(0, Number(settled) || 0));
  let left = Math.min(want, Math.max(0, totalDeducted - skip));
  let refunded = 0;
  for (const rtx of sorted) {
    if (left <= 0) break;
    let room = Math.abs(rtx.amount);
    const done = Math.min(room, skip);
    skip -= done;
    room -= done;
    const amt = Math.min(room, left);
    if (amt > 0) {
      await _refundToPool(rtx, amt);
      left -= amt;
      refunded += amt;
    }
  }
  if (refunded > 0 && tx.organizationId) {
    const { config } = await tierService.getOrgTierConfig(tx.organizationId);
    const period = tierService.getPeriod(config?.creditLimitType || 'monthly');
    await UsageTracker.increment(tx.organizationId, 'creditsUsed', period, -refunded);
    const wsId = tx.metadata?.workspaceId;
    const wsPeriod = tx.metadata?.wsBilledPeriod;
    if (wsId && wsPeriod) {
      await WorkspaceUsageTracker.increment(wsId, 'creditsUsed', wsPeriod, -refunded);
    }
  }
  return { refunded };
}

// ─── Subscription / org-level grants ────────────────────────

/**
 * Grant subscription credits for a billing cycle.
 * REPLACES the current subscription balance (not additive).
 */
async function grantSubscriptionCredits(orgId, amount, expiresAt, { periodKey = null } = {}) {
  const credit = await getOrCreateCredit(orgId);

  const now = new Date();
  credit.subscriptionCredits = amount;
  credit.subscriptionCreditsExpireAt = expiresAt || null;
  credit.lastResetAt = now;
  // Phase 7: stamp the current period so the monthly cron / renewal path won't
  // ALSO grant it (this REPLACE grant is used by plan changes; the recurring
  // path is grantMonthlyCreditsIfDue). BIL-12: callers that know the billing
  // cycle pass its key; else the calendar month (legacy).
  credit.creditPeriodKey = periodKey || monthKey(now);
  credit.lowBalanceNotifiedAt = null; // re-arm the credits_low notification
  await credit.save();

  await CreditTransaction.logTransaction({
    orgId,
    type: 'subscription_grant',
    amount,
    pool: 'subscription',
    description: expiresAt
      ? `Subscription credits granted (expires ${expiresAt.toISOString().slice(0, 10)})`
      : 'Subscription credits granted (lifetime)',
    metadata: { expiresAt },
    balanceAfter: amount,
  });

  console.log(`[creditService] Granted ${amount} subscription credits for org ${orgId}`);
}

/**
 * Grant general (non-expiring) credits to an org — for purchases and promos.
 * ADDITIVE — adds to existing balance.
 */
async function grantGeneralCredits(orgId, amount, description = 'General credits granted') {
  if (!amount || amount <= 0) return;

  const updated = await Credit.findOneAndUpdate(
    { organizationId: orgId },
    { $inc: { generalCredits: amount }, $set: { lowBalanceNotifiedAt: null } },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );

  await CreditTransaction.logTransaction({
    orgId,
    type: 'general_grant',
    amount,
    pool: 'general',
    description,
    balanceAfter: updated.generalCredits,
  });

  console.log(`[creditService] Granted ${amount} general credits for org ${orgId}`);
}

/**
 * Idempotent general-credit grant for one-time PURCHASES (credit packs).
 *
 * Money-safety invariant: the balance change (Credit $inc) and its
 * ledger/idempotency marker (a `purchase` CreditTransaction carrying
 * `metadata.stripeSessionId`) are committed in ONE MongoDB transaction, so no
 * crash, error, or Stripe redelivery between the two can ever grant twice or
 * grant-without-recording. The unique partial index on
 * `metadata.stripeSessionId` (see CreditTransaction) is the concurrency gate:
 * if two webhook deliveries race, the loser's marker insert throws 11000 and
 * its whole transaction aborts — the grant is rolled back with it.
 *
 * `idempotencyKey` is the dedup key (the Stripe checkout session id).
 * Returns { granted, alreadyFulfilled, balanceAfter }.
 */
async function grantGeneralCreditsIdempotent(orgId, amount, description, opts = {}) {
  const { idempotencyKey, userId = null, meta = {} } = opts;
  if (!idempotencyKey) throw new Error('grantGeneralCreditsIdempotent requires an idempotencyKey');
  if (!amount || amount <= 0) return { granted: false, alreadyFulfilled: false, balanceAfter: 0 };

  // Fast path: cheap dedup for the ordinary redelivery case. The unique index
  // is the real guarantee for the concurrent-delivery case.
  const existing = await CreditTransaction.findOne({ 'metadata.stripeSessionId': idempotencyKey }).lean();
  if (existing) return { granted: false, alreadyFulfilled: true, balanceAfter: 0 };

  const session = await mongoose.startSession();
  try {
    let balanceAfter = 0;
    await session.withTransaction(async () => {
      const updated = await Credit.findOneAndUpdate(
        { organizationId: orgId },
        { $inc: { generalCredits: amount }, $set: { lowBalanceNotifiedAt: null } },
        { new: true, upsert: true, setDefaultsOnInsert: true, session }
      );
      balanceAfter = updated.generalCredits;
      // Marker + ledger entry in the SAME transaction. The unique index on
      // metadata.stripeSessionId aborts a racing duplicate right here.
      await CreditTransaction.create(
        [
          {
            organizationId: orgId,
            userId,
            type: 'purchase',
            amount,
            pool: 'general',
            description,
            metadata: { stripeSessionId: idempotencyKey, ...meta },
            balanceAfter,
            status: 'confirmed',
          },
        ],
        { session }
      );
    });
    console.log(`[creditService] Purchase granted ${amount} general credits for org ${orgId} (key=${idempotencyKey})`);
    return { granted: true, alreadyFulfilled: false, balanceAfter };
  } catch (err) {
    if (require('../utils/mongoErrors').isDuplicateKeyError(err)) {
      // A concurrent delivery won the race and committed the marker first —
      // already fulfilled, not an error. The aborted txn rolled back our grant.
      // (A duplicate-key inside a transaction can surface via writeErrors[],
      // not just top-level err.code — see isDuplicateKeyError.)
      return { granted: false, alreadyFulfilled: true, balanceAfter: 0 };
    }
    throw err; // transient DB error → propagate so the caller lets Stripe retry
  } finally {
    session.endSession();
  }
}

/**
 * Expire remaining subscription credits (on cancellation or before renewal).
 */
/**
 * Calendar-month key ("YYYY-MM", UTC) — the monthly-grant idempotency bucket.
 * UTC so the boundary is deterministic regardless of server timezone.
 */
function monthKey(date) {
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * BIL-12: the n-th monthly anniversary of a billing anchor (UTC). The day is
 * clamped to the month's length (an anchor on the 31st falls on Feb 28/29)
 * and always computed from the anchor itself, so it never drifts.
 */
function _anniversary(anchor, months) {
  const a = anchor instanceof Date ? anchor : new Date(anchor);
  const first = new Date(Date.UTC(a.getUTCFullYear(), a.getUTCMonth() + months, 1));
  const daysInMonth = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(
    first.getUTCFullYear(), first.getUTCMonth(), Math.min(a.getUTCDate(), daysInMonth),
    a.getUTCHours(), a.getUTCMinutes(), a.getUTCSeconds(), a.getUTCMilliseconds(),
  ));
}

/**
 * BIL-12: the monthly credit cycle that contains `now`, anchored on the
 * subscription's billing anchor (Subscription.currentPeriodStart). Monthly
 * plans cycle on their renewal day; yearly plans on the monthly anniversaries
 * of their anchor. Credits used to follow the calendar month on top of the
 * checkout grant, so a subscriber who started on the 28th got a second full
 * allocation on the 1st.
 *
 * @returns {{ start: Date, end: Date, rolloverExpiry: Date, key: string }}
 *   key: the creditPeriodKey for this cycle ("cYYYY-MM-DD" of its start).
 *   rolloverExpiry: end of the NEXT cycle (this cycle + one rollover cycle).
 */
function billingCycle(anchor, now = new Date()) {
  const a = anchor instanceof Date ? anchor : new Date(anchor);
  let k = (now.getUTCFullYear() - a.getUTCFullYear()) * 12 + (now.getUTCMonth() - a.getUTCMonth());
  if (_anniversary(a, k) > now) k -= 1;
  const start = _anniversary(a, k);
  return {
    start,
    end: _anniversary(a, k + 1),
    rolloverExpiry: _anniversary(a, k + 2),
    key: `c${start.toISOString().slice(0, 10)}`,
  };
}

function _validDate(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * R3-2: the anchor whose monthly anniversaries are the real Stripe cycle
 * starts, from the subscription's CURRENT period. Stripe clamps an anchor on
 * the 29th to 31st in short months, so a period that starts Apr 30 may stand
 * for the 31st (Stripe renews May 31). Using that clamped start as the anchor
 * opened a cycle on May 30 and the renewal on May 31 granted a second one.
 *
 * Every pair of consecutive months holds a 31-day month, so for a one-month
 * period the larger day of its start and end is the true anchor day. When the
 * start was clamped, the previous month (always 31 days long) holds that day.
 * The candidate is used only when its anniversaries reproduce the period
 * exactly. Anything else (yearly periods, trials, odd data) keeps the period
 * start, as before.
 *
 * @returns {Date|null}
 */
function resolveBillingAnchor(periodStart, periodEnd = null) {
  const start = _validDate(periodStart);
  if (!start) return null;
  const end = _validDate(periodEnd);
  if (!end) return start;
  const day = end.getUTCDate();
  if (day <= start.getUTCDate()) return start;
  const candidate = new Date(Date.UTC(
    start.getUTCFullYear(), start.getUTCMonth() - 1, day,
    start.getUTCHours(), start.getUTCMinutes(), start.getUTCSeconds(), start.getUTCMilliseconds(),
  ));
  if (candidate.getUTCDate() !== day) return start;
  if (_anniversary(candidate, 1).getTime() !== start.getTime()) return start;
  if (_anniversary(candidate, 2).getTime() !== end.getTime()) return start;
  return candidate;
}

// The billing anchor of the org's platform subscription, or null. Used when a
// caller (the daily cron) does not pass one. Never throws: no anchor means the
// legacy calendar-month grant.
async function _lookupAnchor(orgId) {
  try {
    if (mongoose.connection.readyState !== 1) return null;
    const Subscription = require('../models/Subscription');
    const sub = await Subscription.findOne({ organizationId: orgId })
      .select('currentPeriodStart currentPeriodEnd')
      .lean();
    return resolveBillingAnchor(sub?.currentPeriodStart, sub?.currentPeriodEnd);
  } catch {
    return null;
  }
}

/**
 * Phase 7 — grant the monthly subscription allocation with ONE-MONTH ROLLOVER,
 * idempotent per calendar month (legacy) or, BIL-12, per billing cycle when
 * the org has a billing anchor (see billingCycle). This is the recurring grant path (renewal
 * webhook + monthly cron); it makes yearly plans still grant every month.
 *
 * Rollover ("increment-with-expiry, not replace"): unused subscription credits
 * carry into the new month, CAPPED at one month's allocation, and take the new
 * period's expiry — so at most `amount` rolls over and it lives one more month.
 *   newBalance = min(currentUnexpired, amount) + amount        (≤ 2× amount)
 *
 * Idempotency + concurrency: an aggregation-pipeline `findOneAndUpdate` filtered
 * on `creditPeriodKey !== thisMonth` both (a) computes the rollover from the
 * CURRENT in-DB balance atomically — so a concurrent deduction is never lost to
 * a stale read — and (b) lets only ONE caller win per month (a racing
 * webhook+cron: the loser's filter misses). Returns { granted, ... }.
 *
 * Expiry is a ~1-month rollover window computed from `now` (start of the month
 * AFTER next, UTC) — NOT the Stripe billing-period end. This is what keeps a
 * YEARLY plan's credits expiring monthly instead of hoarding a year's worth: the
 * monthly grant cadence, not the invoice cadence, drives expiry. (The rollover
 * CAP — min(old, amount) — is the hard bound on the balance regardless.)
 *
 * @param {string} orgId
 * @param {number} amount     the tier's creditsPerMonth
 * @param {object} [opts]
 *   @param {Date}   [opts.now]        injectable clock (tests / cron); default new Date()
 *   @param {Date}   [opts.expiresAt]  override the computed rollover expiry (tests)
 *   @param {Date|null} [opts.anchor] billing anchor (Subscription.currentPeriodStart).
 *                                    undefined: looked up; null: calendar month.
 */
async function grantMonthlyCreditsIfDue(orgId, amount, opts = {}) {
  if (!amount || amount <= 0) return { granted: false, reason: 'zero_amount' };
  const now = opts.now || new Date();
  const anchor = opts.anchor !== undefined ? opts.anchor : await _lookupAnchor(orgId);
  if (anchor && !Number.isNaN(new Date(anchor).getTime())) {
    return _grantForCycle(orgId, amount, billingCycle(new Date(anchor), now), now, opts);
  }
  // Start of the month after next → gives this month + one rollover month before
  // expiry, with a safe buffer so the NEXT monthly grant still sees these credits
  // as unexpired and can roll them over (a tighter "start of next month" would
  // expire them at the exact moment of the next grant).
  const expiresAt = opts.expiresAt !== undefined
    ? opts.expiresAt
    : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 1));
  const periodKey = monthKey(now);

  await getOrCreateCredit(orgId); // ensure the doc exists for the update below

  // {new:false} → returns the PRE-update doc (or null if the filter missed, i.e.
  // already granted this month). The $set pipeline computes the rollover in-DB.
  const pre = await Credit.findOneAndUpdate(
    { organizationId: orgId, creditPeriodKey: { $ne: periodKey } },
    [
      {
        $set: {
          subscriptionCredits: {
            $add: [
              amount,
              {
                $min: [
                  amount,
                  {
                    // current balance, but 0 if it already expired
                    $cond: [
                      {
                        $or: [
                          { $eq: [{ $ifNull: ['$subscriptionCreditsExpireAt', null] }, null] },
                          { $gt: ['$subscriptionCreditsExpireAt', now] },
                        ],
                      },
                      { $ifNull: ['$subscriptionCredits', 0] },
                      0,
                    ],
                  },
                ],
              },
            ],
          },
          subscriptionCreditsExpireAt: expiresAt,
          lastResetAt: now,
          creditPeriodKey: periodKey,
          lowBalanceNotifiedAt: null,
        },
      },
    ],
    { new: false }
  );

  if (!pre) return { granted: false, reason: 'already_granted', period: periodKey };

  // Mirror the pipeline math in JS for the ledger entry + return value.
  const priorUnexpired = (!pre.subscriptionCreditsExpireAt || pre.subscriptionCreditsExpireAt > now)
    ? (pre.subscriptionCredits || 0)
    : 0;
  const rolledOver = Math.min(priorUnexpired, amount);
  const balanceAfter = rolledOver + amount;

  await CreditTransaction.logTransaction({
    orgId,
    type: 'subscription_grant',
    amount,
    pool: 'subscription',
    description: `Monthly credits granted (${periodKey}${rolledOver ? `, +${rolledOver} rolled over` : ''})`,
    metadata: { period: periodKey, rolledOver, expiresAt },
    balanceAfter,
  }).catch((e) => console.error('[creditService] monthly grant log failed:', e.message));

  console.log(`[creditService] Monthly grant ${amount} (+${rolledOver} rollover) for org ${orgId} [${periodKey}]`);
  return { granted: true, amount, rolledOver, balanceAfter, period: periodKey };
}

/**
 * BIL-12: the anchored grant. Same atomic rollover pipeline as the calendar
 * grant, with an idempotency filter per billing cycle:
 *   - the cycle key is not stamped yet,
 *   - no grant happened inside this cycle (lastResetAt before its start), and
 *   - a legacy calendar-month stamp (before this fix) that covers the cycle
 *     start counts as granted, so the switch to anchored cycles never hands
 *     out an extra allocation.
 */
async function _grantForCycle(orgId, amount, cycle, now, opts = {}) {
  const expiresAt = opts.expiresAt !== undefined ? opts.expiresAt : cycle.rolloverExpiry;
  const periodKey = cycle.key;
  const coveringLegacyKeys = [...new Set([monthKey(cycle.start), monthKey(now)])];

  await getOrCreateCredit(orgId);

  const pre = await Credit.findOneAndUpdate(
    {
      organizationId: orgId,
      creditPeriodKey: { $nin: [periodKey, ...coveringLegacyKeys] },
      $or: [{ lastResetAt: null }, { lastResetAt: { $lt: cycle.start } }],
    },
    [
      {
        $set: {
          subscriptionCredits: {
            $add: [
              amount,
              {
                $min: [
                  amount,
                  {
                    $cond: [
                      {
                        $or: [
                          { $eq: [{ $ifNull: ['$subscriptionCreditsExpireAt', null] }, null] },
                          { $gt: ['$subscriptionCreditsExpireAt', now] },
                        ],
                      },
                      { $ifNull: ['$subscriptionCredits', 0] },
                      0,
                    ],
                  },
                ],
              },
            ],
          },
          subscriptionCreditsExpireAt: expiresAt,
          lastResetAt: now,
          creditPeriodKey: periodKey,
          lowBalanceNotifiedAt: null,
        },
      },
    ],
    { new: false }
  );

  if (!pre) return { granted: false, reason: 'already_granted', period: periodKey };

  const priorUnexpired = (!pre.subscriptionCreditsExpireAt || pre.subscriptionCreditsExpireAt > now)
    ? (pre.subscriptionCredits || 0)
    : 0;
  const rolledOver = Math.min(priorUnexpired, amount);
  const balanceAfter = rolledOver + amount;

  await CreditTransaction.logTransaction({
    orgId,
    type: 'subscription_grant',
    amount,
    pool: 'subscription',
    description: `Monthly credits granted (${periodKey}${rolledOver ? `, +${rolledOver} rolled over` : ''})`,
    metadata: { period: periodKey, rolledOver, expiresAt },
    balanceAfter,
  }).catch((e) => console.error('[creditService] monthly grant log failed:', e.message));

  console.log(`[creditService] Cycle grant ${amount} (+${rolledOver} rollover) for org ${orgId} [${periodKey}]`);
  return { granted: true, amount, rolledOver, balanceAfter, period: periodKey };
}

async function expireSubscriptionCredits(orgId) {
  const credit = await getOrCreateCredit(orgId);
  const expired = credit.subscriptionCredits;

  if (expired <= 0) return { expired: 0 };

  credit.subscriptionCredits = 0;
  credit.subscriptionCreditsExpireAt = null;
  // Phase 7: clear the monthly-grant idempotency marker so a resubscribe in the
  // same calendar month re-grants (grantMonthlyCreditsIfDue keys on this).
  credit.creditPeriodKey = null;
  await credit.save();

  await CreditTransaction.logTransaction({
    orgId,
    type: 'expiration',
    amount: -expired,
    pool: 'subscription',
    description: `Subscription credits expired (${expired} credits)`,
    balanceAfter: 0,
  });

  console.log(`[creditService] Expired ${expired} subscription credits for org ${orgId}`);
  return { expired };
}

// ─── Low-balance notification ───────────────────────────────

const LOW_BALANCE_FLOOR = 50; // fire below this many credits when tier has no monthly allotment

/**
 * Fire the credits_low email once per low period. Anti-spam via
 * Credit.lowBalanceNotifiedAt — set here, cleared when credits are granted.
 * Never throws; called fire-and-forget from settle().
 */
async function maybeNotifyLowBalance(orgId) {
  try {
    if (!orgId) return;
    const { getSettings } = require('./systemSettingsService');
    if (getSettings().emailNotificationsEnabled === false) return;
    const credit = await Credit.findOne({ organizationId: orgId });
    if (!credit || credit.lowBalanceNotifiedAt) return;

    const balance = credit.subscriptionCredits + credit.generalCredits;
    const { tier, config } = await tierService.getOrgTierConfig(orgId);
    const threshold = config?.creditsPerMonth
      ? Math.max(Math.floor(config.creditsPerMonth * 0.2), LOW_BALANCE_FLOOR)
      : LOW_BALANCE_FLOOR;
    if (balance >= threshold) return;

    // Set the flag before sending so a send failure can't cause a retry storm.
    credit.lowBalanceNotifiedAt = new Date();
    await credit.save();

    // Lazy requires — keeps the service loadable without the controller layer.
    const Organization = require('../models/Organization');
    const User = require('../models/User');
    const { applyCustomTemplate } = require('../controllers/emailPortalController');
    const { sendEmail } = require('../utils/emailService');
    const { maskEmail } = require('./reportEmailService');

    const org = await Organization.findById(orgId).lean();
    const owner = org?.ownerId ? await User.findById(org.ownerId).lean() : null;
    if (!owner?.email || owner.preferences?.emailNotifications === false) return;

    // D14 / BIL-13: SupaRank's own billing email to the owner. No orgId: the
    // platform brand and sender (applyCustomTemplate enforces it too).
    const emailOptions = {
      to: owner.email,
      data: {
        userName: owner.profile?.name || 'there',
        remainingCredits: String(balance),
        planName: tier ? tier.charAt(0).toUpperCase() + tier.slice(1) : 'Free',
      },
    };
    await applyCustomTemplate('credits_low', emailOptions, null);
    if (!emailOptions.subject) return;
    await sendEmail(emailOptions);
    console.log(`[creditService] credits_low email sent to ${maskEmail(owner.email)} for org ${orgId} (balance=${balance})`);
  } catch (err) {
    console.error(`[creditService] Low-balance notify failed for org ${orgId}:`, err.message);
  }
}

/**
 * Finalized post-success deduction for request/response actions (Phase 6).
 *
 * WHY preDeduct + settle (not a bare preDeduct): preDeduct lands the tx in
 * `status: 'pending'`. The 30-min orphan-sweep (index.js) refunds ANY pending
 * tx it finds — it can't know the operation actually succeeded — so a bare
 * preDeduct is silently reversed after 30 min, making the action free. settle()
 * with actual == reserved refunds 0 and transitions the group to 'settled',
 * putting it out of the sweep's reach.
 *
 * Best-effort by design: the operation already ran and its result was delivered,
 * so a deduction failure (balance moved since the pre-flight gate, DB blip) must
 * NOT throw back into the response path. It logs and returns { deducted: 0 }.
 * The requireCredits gate's pre-flight 402 makes the insufficient case rare.
 *
 * @param {object} req  request carrying req.creditContext (from requireCredits)
 * @param {object} [opts]
 * @param {number} [opts.credits]  override amount for variable-cost actions
 *   (e.g. keyword lookup priced per delivered row); defaults to the
 *   gate-resolved req.creditContext.estimatedCredits.
 * @param {object} [opts.metadata]  extra tx metadata (merged into feature meta)
 * @returns {Promise<{deducted:number, error?:string}>}
 */
async function deductForRequest(req, { credits, metadata = {} } = {}) {
  const cc = req?.creditContext;
  if (!cc?.deductionEnabled) return { deducted: 0 };
  const amount = credits != null ? credits : cc.estimatedCredits;
  if (!amount || amount <= 0) return { deducted: 0 };
  try {
    const { transactionId } = await preDeduct(
      cc.orgId,
      cc.userId || req.user?.userId,
      amount,
      cc.featureKey,
      { feature: cc.featureKey, workspaceId: cc.workspaceId, ...metadata }
    );
    // Finalize immediately so the orphan-sweep can't refund it. A null tx id
    // means preDeduct short-circuited on amount<=0 (already handled above).
    if (transactionId) await settle(transactionId, amount);
    return { deducted: amount };
  } catch (e) {
    console.error(`[credit] deductForRequest failed (non-fatal) feature=${cc.featureKey} org=${cc.orgId} cause=${describeReserveError(e)}`);
    return { deducted: 0, error: e.message };
  }
}

/**
 * Post-hoc finalized charge for an action that runs OUTSIDE a requireCredits
 * gate — e.g. fire-and-forget background AI that must not block the foreground
 * request. (Its first caller, the avatar preview regen, stopped charging in Dec
 * 2026: the automatic avatar samples are free and avatarCreate is inactive.)
 * Resolves the org tier + deduction flag itself, checks affordability, then
 * preDeduct + settle (orphan-sweep safe).
 *
 * Returns { deducted, charged, reason }:
 *  - charged:true  → caller SHOULD proceed with the AI work. Either credits were
 *    deducted, or deduction is legitimately off for this org/feature (no org,
 *    flag disabled, zero cost) — those must not block the work.
 *  - charged:false → caller should SKIP the AI work: the org can't afford it, so
 *    running it would be free. Lets the caller degrade gracefully (mark stale).
 *
 * @param {string} action  key in creditCosts
 * @param {object} p
 *   @param {string} p.orgId
 *   @param {string} [p.userId]
 *   @param {string} [p.workspaceId]
 *   @param {object} [p.ctx]       extra resolveCredits context (rows, tokens…)
 *   @param {object} [p.metadata]  extra tx metadata
 */
async function chargeAction(action, { orgId, userId, workspaceId, ctx = {}, metadata = {} } = {}) {
  if (!orgId) return { deducted: 0, charged: true, reason: 'no_org' };
  let config; let tier;
  try {
    ({ config, tier } = await tierService.getOrgTierConfig(orgId));
  } catch (e) {
    // Can't resolve tier → don't hold the AI work hostage to a lookup blip.
    return { deducted: 0, charged: true, reason: 'tier_lookup_failed' };
  }
  if (!config || !isFeatureEnabled(config, action)) {
    return { deducted: 0, charged: true, reason: 'disabled' };
  }
  let amount;
  try {
    amount = resolveCredits(action, { tier, ...ctx });
  } catch (e) {
    // Inactive/unknown action → fail OPEN (never charge a wrong amount).
    console.error('[credit] chargeAction resolve failed (non-fatal):', e.message);
    return { deducted: 0, charged: true, reason: 'resolve_failed' };
  }
  if (!amount || amount <= 0) return { deducted: 0, charged: true, reason: 'zero' };

  // Affordability pre-check mirrors the requireCredits gate (org pools + the
  // triggering member's personal free credits). Insufficient → skip the AI work.
  const balance = await getBalance(orgId, userId);
  if (balance.total < amount) return { deducted: 0, charged: false, reason: 'insufficient' };

  try {
    const { transactionId } = await preDeduct(orgId, userId, amount, action, {
      feature: action, workspaceId, ...metadata,
    });
    if (transactionId) await settle(transactionId, amount); // finalize (refund 0)
    return { deducted: amount, charged: true, reason: 'ok' };
  } catch (e) {
    // Lost the race for the last credits between the check and the deduct
    // ('insufficient'), or the credit store stayed busy ('busy', nothing charged).
    console.error(`[credit] chargeAction deduct failed action=${action} org=${orgId} cause=${describeReserveError(e)}`);
    const reason = isInsufficientCreditsError(e) ? 'insufficient' : isCreditsBusyError(e) ? 'busy' : 'deduct_failed';
    return { deducted: 0, charged: false, reason };
  }
}

/**
 * Affordability check for an action WITHOUT deducting — the pre-gate for
 * background AI that is charged POST-success (see chargeAction). We must not
 * run the paid AI for an org that can't afford the charge, but we also can't
 * finalize the charge until the work succeeds; this splits the two so the caller
 * can: pre-check → generate → chargeAction only on success. Mirrors chargeAction's
 * resolution exactly. Returns { ok, reason }:
 *   ok:true  → affordable, OR deduction legitimately off (no-org/disabled/zero).
 *   ok:false → org can't afford it → caller SKIPS the AI work.
 */
async function canAffordAction(action, { orgId, userId, ctx = {} } = {}) {
  if (!orgId) return { ok: true, reason: 'no_org' };
  let config; let tier;
  try {
    ({ config, tier } = await tierService.getOrgTierConfig(orgId));
  } catch (e) {
    return { ok: true, reason: 'tier_lookup_failed' };
  }
  if (!config || !isFeatureEnabled(config, action)) return { ok: true, reason: 'disabled' };
  let amount;
  try {
    amount = resolveCredits(action, { tier, ...ctx });
  } catch (e) {
    return { ok: true, reason: 'resolve_failed' };
  }
  if (!amount || amount <= 0) return { ok: true, reason: 'zero' };
  const balance = await getBalance(orgId, userId);
  return balance.total >= amount
    ? { ok: true, reason: 'affordable' }
    : { ok: false, reason: 'insufficient' };
}

/**
 * F4-13 — refund orphaned pending CreditTransactions.
 *
 * When a scan crashes between preDeduct and settle (process kill, OOM,
 * server restart), the pre-deducted credits stay locked in `pending`
 * forever. This sweep refunds every pending tx older than the cutoff,
 * releasing the debit. refund() is group-aware and idempotent (F10-01/02
 * atomic claims), so sweeping the same orphan twice — or racing a live
 * settle — refunds at most once.
 *
 * Extracted from the inline startup/cron blocks in index.js (test plan
 * Phase 3) so the sweep is testable and single-sourced; both callers and
 * the credits test suite invoke THIS function.
 *
 * @returns {{ scanned: number, refundedGroups: number, failed: number }}
 */
// Tracker review: an AI Tracker scan hold is live while its monitor is still
// scanning and was written in the last 30 minutes (the stuck rule
// recoverStuckScans uses). Tracker 2.0 scans of a large monitor run 40 to 70
// minutes, so a 30-minute-old hold is not an orphan by age alone. A hold older
// than this is swept whatever the monitor says.
const TRACKER_HOLD_MAX_MS = 6 * 60 * 60 * 1000;

async function _liveTrackerHold(orphan, staleBefore, now) {
  const md = orphan && orphan.metadata;
  if (!md || md.feature !== 'aiTrackerScan' || !md.trackerId) return false;
  if (orphan.createdAt && now - new Date(orphan.createdAt).getTime() > TRACKER_HOLD_MAX_MS) return false;
  try {
    const AiTracker = require('../models/AiTracker');
    const t = await AiTracker.findById(md.trackerId).select('scanStatus updatedAt').lean();
    return Boolean(t && ['scanning', 'pending'].includes(t.scanStatus)
      && t.updatedAt && new Date(t.updatedAt) >= staleBefore);
  } catch {
    return false;
  }
}

// AI Search Clusters (review F2): the runner writes a run's result (status
// done) BEFORE it settles the hold, so a run can be delivered with its hold
// still pending (every settle attempt failed, or the process died between the
// two). Such a hold is SETTLED at the run's price here, never refunded: the
// customer has the result. settle() claims a pending hold atomically, so a
// race with the runner settles once. Any other state falls through to the
// refund. Returns true when the hold was settled.
async function _settleDeliveredClusterRun(orphan) {
  const md = orphan && orphan.metadata;
  if (!md || md.feature !== 'clusteringRun' || !md.runId) return false;
  try {
    const AiSearchClusterRun = require('../models/AiSearchClusterRun');
    const run = await AiSearchClusterRun.findById(md.runId).select('status creditAmount settleAmount').lean();
    if (!run || run.status !== 'done') return false;
    // settleAmount (kc/SPEC-v3.md): the base price when the optional live
    // check gave nothing back; the rest of the hold is released by settle().
    const held = Math.max(0, Number(run.creditAmount) || 0);
    const amount = typeof run.settleAmount === 'number' && Number.isFinite(run.settleAmount) && run.settleAmount >= 0
      ? Math.min(held, run.settleAmount)
      : held;
    await settle(orphan._id.toString(), amount);
    if (amount > 0) {
      await AiSearchClusterRun.updateOne({ _id: run._id, 'credits.charged': 0 }, { $set: { 'credits.charged': amount } });
    }
    return true;
  } catch {
    return false;
  }
}

// AI Audits (aud/SPEC.md D1): an audit can wait in its queue for longer than
// the cutoff, and a delivered one can still have its hold open (the process
// died between the two writes). 'live' is left alone, 'settled' was closed at
// its price here, 'refund' and every other feature fall through. When the
// audit cannot be read the hold stays for the next sweep: refunding it could
// give away a report that is delivered or about to be.
async function _visibilityAuditHold(orphan) {
  const md = orphan && orphan.metadata;
  if (!md || md.feature !== 'visibilityAudit') return 'refund';
  try {
    return await require('./visibilityAudit/allowance').resolveOrphanHold(orphan);
  } catch (e) {
    console.error('[credit-sweep] AI Audit hold kept, its audit could not be read:', e && e.message);
    return 'live';
  }
}

async function sweepOrphanedPendingCredits({ olderThanMs = 30 * 60 * 1000, logPrefix = '[credit-sweep]' } = {}) {
  const now = Date.now();
  const cutoff = new Date(now - olderThanMs);
  const orphans = await CreditTransaction.find({
    status: 'pending',
    createdAt: { $lt: cutoff },
  }).select('_id metadata createdAt').lean();

  let refundedGroups = 0;
  let failed = 0;
  let skippedLive = 0;
  let settledDelivered = 0;
  for (const orphan of orphans) {
    if (await _liveTrackerHold(orphan, cutoff, now)) {
      skippedLive++;
      continue;
    }
    if (await _settleDeliveredClusterRun(orphan)) {
      settledDelivered++;
      continue;
    }
    const audit = await _visibilityAuditHold(orphan);
    if (audit === 'live') {
      skippedLive++;
      continue;
    }
    if (audit === 'settled') {
      settledDelivered++;
      continue;
    }
    try {
      const result = await refund(orphan._id.toString());
      if (result.refunded > 0) refundedGroups++;
    } catch (e) {
      failed++;
      console.error(`${logPrefix} refund failed for tx ${orphan._id}:`, e.message);
    }
  }
  if (refundedGroups > 0) {
    console.log(`${logPrefix} refunded ${refundedGroups} orphaned credit transaction group(s)`);
  }
  if (skippedLive > 0) console.log(`${logPrefix} kept ${skippedLive} hold(s) of AI Tracker scans or AI Audits still running`);
  if (settledDelivered > 0) console.log(`${logPrefix} settled ${settledDelivered} hold(s) of delivered AI Search Clusters runs or AI Audits`);
  return { scanned: orphans.length, refundedGroups, failed, skippedLive, settledDelivered };
}

module.exports = {
  wordsToCredits,
  deductForRequest,
  chargeAction,
  canAffordAction,
  isFeatureEnabled,
  getOrCreateCredit,
  getBalance,
  getHeld,
  canAfford,
  preDeduct,
  // D2: typed reservation errors + classifiers for the call sites.
  INSUFFICIENT_CREDITS,
  CREDITS_BUSY,
  CREDITS_UNCONFIRMED,
  CREDITS_BUSY_MESSAGE,
  insufficientCreditsError,
  isInsufficientCreditsError,
  creditsBusyError,
  isCreditsBusyError,
  isTransientReserveError,
  describeReserveError,
  reserveBackoffMs,
  RESERVE_MAX_ATTEMPTS,
  settle,
  refund,
  refundSettledPart, // QA R9 final review bill-02
  sweepOrphanedPendingCredits,
  grantFreeCredits,
  grantFreeCreditsIfNew,
  grantSubscriptionCredits,
  grantMonthlyCreditsIfDue,
  billingCycle,
  resolveBillingAnchor,
  grantGeneralCredits,
  grantGeneralCreditsIdempotent,
  expireSubscriptionCredits,
  monthKey,
};
