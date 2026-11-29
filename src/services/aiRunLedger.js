/**
 * aiRunLedger: what the server knows about an AI run after its stream ends
 * (QA Nov 2026: B74).
 *
 * Before this the server billed on "the engine wrote something" and never
 * learned whether the writer received the edits. A slash command holds its
 * edits in the editor until the stream ends, so a Cancel on the removal
 * dialog, a Stop, or a failed save all threw the edits away after the full
 * price had been settled.
 *
 * Three jobs, all keyed by the server-minted runId:
 *   1. Durable stop. /ai/stop on an instance that does not hold the run writes
 *      stopRequestedAt here; the run's handler polls it and aborts.
 *   2. Credit hold. A review run that wrote keeps its reservation PENDING for a
 *      short window instead of settling at stream end. The outcome decides:
 *        applied                       -> the full class price (as before)
 *        discarded/stopped/save_failed -> the small edit fee (inlineAction),
 *                                         the same floor "Stop and revert" uses
 *        no outcome before the window  -> the full class price (as before)
 *      creditService.settle claims the pending group atomically and holdState
 *      moves held -> closed in one conditional update, so exactly one of
 *      "outcome" and "timeout" settles and a repeated outcome changes nothing.
 *      If the process dies while holding, recoverHolds (run before the orphan
 *      sweep) settles it from the durable row; see its rule. Never an extra
 *      charge: every path settles at or below the class price.
 *      The reduced price is capped per user per day (REDUCED_PER_DAY_DEFAULT)
 *      and is never given once the owner's save of a changed body has landed.
 *   3. Outcome for the catch-up banner: a run that was applied, discarded or
 *      stopped must not be offered as "finished while you were away".
 *
 * An old frontend never opts in (no outcomeAck), so nothing is held and every
 * run settles at stream end exactly as before.
 *
 * QA R9 4 (SPEC-R9 G2): an editor that reads the run's last message from the
 * server (runEndAck) is held with fee 0 and a cap fee (holdCapFee, the
 * inlineAction price): edits it did not receive are free within the daily
 * cap, and past it, or once their save landed, cost that small fee, never the
 * full price. Its 2-credit commands are held too. A held run that settles
 * later updates the run's stored message (noteHoldSettled).
 *
 * Every function is best-effort for the caller: storage errors are reported in
 * the return value, never thrown into the run.
 */

const mongoose = require('mongoose');
// QA R9 4: the charge sentence of a run's last message (pure, no I/O).
const { chargeLine } = require('./runEnd');

const OUTCOMES = ['applied', 'discarded', 'stopped', 'save_failed'];
// Outcomes where the writer did not receive the edits.
const NOT_DELIVERED = new Set(['discarded', 'stopped', 'save_failed']);
// How long a reservation waits for the editor's outcome before settling at the
// full price. Kept well under the 30 minute orphan sweep.
const HOLD_MS = 5 * 60 * 1000;
// An outcome is only accepted this long after the run ended.
const OUTCOME_WINDOW_MS = 30 * 60 * 1000;
// Billing classes whose full price is above the small fee and that buy nothing
// per unit from a provider (images are real spend, an article draft is applied
// live and takes an article slot).
const HOLDABLE_CLASSES = new Set(['fullDocPass']);
// QA R9 4 (G2): for a run whose editor reads the run's last message from the
// server (runEndAck), a 2-credit command is held too. Held with fee 0, so a
// /grammar run whose edits were discarded or could not be saved is free
// (N19, N23: it kept its 2 credits with nothing saved, and said nothing).
const RUN_END_HOLDABLE_CLASSES = new Set(['fullDocPass', 'inlineAction']);
// Review (abuse): the editor's word is the only evidence that edits were thrown
// away, and a modified client can say 'discarded' for every run and keep the
// streamed text. So the reduced price is a courtesy with a ceiling: at most
// this many reduced settlements per user per rolling 24 hours (outcome reports
// and Stop on a review run share the one counter). Past it the outcome is still
// recorded but the run settles at its full class price, exactly as it did
// before the hold existed. Set AI_REDUCED_SETTLEMENTS_PER_DAY to change it.
const REDUCED_PER_DAY_DEFAULT = 8;
const REDUCED_WINDOW_MS = 24 * 60 * 60 * 1000;
function reducedPerDay() {
  const n = Number(process.env.AI_REDUCED_SETTLEMENTS_PER_DAY);
  return Number.isInteger(n) && n >= 0 ? n : REDUCED_PER_DAY_DEFAULT;
}
// A hold whose timer never fired (the process that armed it died) is picked up
// by recoverHolds this long after holdUntil, so a live timer always goes first.
const RECOVERY_MARGIN_MS = 60 * 1000;
const LIMIT_MESSAGE = 'This run was charged in full. The reduced charge for stopped or discarded runs has a daily limit, and it has been reached for today.';
const SAVED_MESSAGE = 'This run was charged in full because its edits were already saved to the article.';

// ─── storage ────────────────────────────────────────────────────

function mongoStore() {
  // Lazy: requiring the model at module load would register it in processes
  // (and unit tests) that never use it.
  const AiRun = () => require('../models/AiRun');
  return {
    ready: () => mongoose.connection.readyState === 1,
    create: (doc) => AiRun().create(doc),
    findOne: (filter) => AiRun().findOne(filter).lean(),
    findLatest: (filter) => AiRun().findOne(filter).sort({ createdAt: -1 }).lean(),
    // Returns the document as it was BEFORE the update, or null on no match.
    claim: (filter, set) => AiRun().findOneAndUpdate(filter, { $set: set }, { new: false }).lean(),
    update: (filter, set) => AiRun().updateOne(filter, { $set: set }),
    countReduced: (userId, since) => AiRun().countDocuments({ userId: String(userId), reduced: true, reducedAt: { $gte: since } }),
    findStaleHolds: (before) => AiRun().find({ holdState: 'held', holdUntil: { $lt: before } }).limit(200).lean(),
  };
}

/** In-memory store with the same contract. Used by tests. */
function memoryStore() {
  const rows = [];
  const matches = (row, filter) => Object.entries(filter).every(([k, v]) => String(row[k] ?? '') === String(v ?? ''));
  return {
    rows,
    ready: () => true,
    create: async (doc) => {
      const row = {
        status: 'running', outcome: '', holdState: '', holdTxId: '', holdFull: 0, holdFee: 0, holdCapFee: null, holdUntil: null,
        settledCredits: null, settledBy: '', stopRequestedAt: null, stopDiscard: false, userStopped: false,
        aborted: false, endedAt: null, outcomeAt: null, reviewRun: false, createdAt: new Date(),
        reduced: false, reducedAt: null, ownerSavedAt: null, settleNote: '', ...doc,
      };
      rows.push(row);
      return { ...row };
    },
    findOne: async (filter) => { const r = rows.find((x) => matches(x, filter)); return r ? { ...r } : null; },
    findLatest: async (filter) => {
      const all = rows.filter((x) => matches(x, filter));
      return all.length ? { ...all[all.length - 1] } : null;
    },
    claim: async (filter, set) => {
      const r = rows.find((x) => matches(x, filter));
      if (!r) return null;
      const before = { ...r };
      Object.assign(r, set);
      return before;
    },
    update: async (filter, set) => {
      const r = rows.find((x) => matches(x, filter));
      if (r) Object.assign(r, set);
      return { matchedCount: r ? 1 : 0 };
    },
    countReduced: async (userId, since) => rows.filter((x) => String(x.userId) === String(userId)
      && x.reduced === true && x.reducedAt && new Date(x.reducedAt).getTime() >= new Date(since).getTime()).length,
    findStaleHolds: async (before) => rows
      .filter((x) => x.holdState === 'held' && x.holdUntil && new Date(x.holdUntil).getTime() < new Date(before).getTime())
      .map((x) => ({ ...x })),
  };
}

let store = mongoStore();
let credit = null; // lazy creditService (tests inject)
const timers = new Map(); // runId -> timeout handle (this process only)

function setStore(s) { store = s || mongoStore(); }
function setCreditService(c) { credit = c; }
function creditSvc() { return credit || require('./creditService'); }
function ready() { try { return !!store.ready(); } catch { return false; } }

// ─── pure rules ─────────────────────────────────────────────────

/**
 * May this run's reservation wait for the editor's outcome?
 * Only when the editor opted in for a run whose edits it holds until the end.
 * A run whose writer left mid-stream (detached) is held too: the reopened
 * editor's catch-up reports it (Apply posts "applied" once its save lands,
 * Dismiss posts "discarded"), and silence settles the full price when the hold
 * times out. QA R5 E1 made the detach real; holding it as before keeps a writer
 * who left and then discards on return at the small fee, never worse.
 */
function isHoldable({ reviewRun, billingClass, full, fee, runEnd = false }) {
  if (!reviewRun) return false;
  if (!(runEnd ? RUN_END_HOLDABLE_CLASSES : HOLDABLE_CLASSES).has(billingClass)) return false;
  return Number(full) > Number(fee) && Number(fee) >= 0;
}

/** What an outcome settles a held reservation to. Never above the full price. */
function creditsForOutcome(outcome, { full, fee }) {
  const f = Math.max(0, Number(full) || 0);
  if (!NOT_DELIVERED.has(outcome)) return f;
  return Math.min(f, Math.max(0, Number(fee) || 0));
}

/**
 * Validate an outcome report against the stored run. Pure.
 * @returns {{ok: true} | {ok: false, status: number, code: string, error: string}}
 */
function checkOutcome(run, { userId, contentId, outcome, now = Date.now() }) {
  if (!OUTCOMES.includes(outcome)) {
    return { ok: false, status: 400, code: 'INVALID_OUTCOME', error: `outcome must be one of ${OUTCOMES.join(', ')}` };
  }
  if (!run || String(run.contentId) !== String(contentId)) {
    return { ok: false, status: 404, code: 'RUN_NOT_FOUND', error: 'No such run on this article.' };
  }
  if (!run.userId || String(run.userId) !== String(userId || '')) {
    return { ok: false, status: 403, code: 'NOT_RUN_OWNER', error: 'Only the person who started this run can report how it ended.' };
  }
  const anchor = new Date(run.endedAt || run.createdAt || 0).getTime();
  if (!anchor || now - anchor > OUTCOME_WINDOW_MS) {
    return { ok: false, status: 409, code: 'OUTCOME_WINDOW_CLOSED', error: 'This run ended too long ago to change how it was recorded.' };
  }
  return { ok: true };
}

/**
 * Should the "finished while you were away" banner offer this run? Pure.
 * `last` is the newest usage row merged with its run record fields.
 */
function shouldOfferCatchUp(last) {
  if (!last) return false;
  if (last.source !== 'agent' || last.aborted || !(last.docWrites > 0)) return false;
  if (last.userStopped) return false;
  if (last.outcome) return false; // applied, discarded, stopped or save_failed: already dealt with
  // QA B113: the tab that ran it saved a changed body after the run ended, so
  // the run's edits were on screen there (the same signal the charge rules
  // read as "the edits arrived"). The editor's "applied" report waits for a
  // save that lands after its apply, and a race or an apply that changed
  // nothing could leave the run offered again as if nobody had seen it.
  if (last.ownerSavedAt) return false;
  return true;
}

// ─── run lifecycle ──────────────────────────────────────────────

async function startRun({ runId, contentId, workspaceId, userId, sessionId, mode, billingClass, reviewRun }) {
  if (!runId || !ready()) return false;
  try {
    await store.create({
      runId, contentId, workspaceId: workspaceId || null, userId: userId ? String(userId) : '',
      sessionId: sessionId || '', mode: mode || '', billingClass: billingClass || '', reviewRun: !!reviewRun,
      status: 'running',
    });
    return true;
  } catch (e) {
    console.warn('[ai-run] start failed (run continues without a durable record):', e.message);
    return false;
  }
}

/** Read the durable stop request for a running run. Null when none. */
async function readStopRequest(runId) {
  if (!runId || !ready()) return null;
  try {
    const run = await store.findOne({ runId });
    if (!run || !run.stopRequestedAt) return null;
    return { discard: !!run.stopDiscard };
  } catch {
    return null;
  }
}

/**
 * Record a stop for a run this instance does not hold.
 * @returns {'requested'|'marked'|'none'} requested = a running run will abort;
 *   marked = the run already ended and is now flagged userStopped.
 */
async function requestStop({ contentId, sessionId, discard = false }) {
  if (!ready()) return 'none';
  try {
    const run = await store.findLatest({ contentId, sessionId });
    if (!run) return 'none';
    if (run.status === 'running') {
      await store.update({ runId: run.runId }, { stopRequestedAt: new Date(), stopDiscard: !!discard, userStopped: true });
      return 'requested';
    }
    await store.update({ runId: run.runId }, { userStopped: true });
    return 'marked';
  } catch (e) {
    console.warn('[ai-run] stop request failed:', e.message);
    return 'none';
  }
}

async function markUserStopped(runId) {
  if (!runId || !ready()) return;
  try { await store.update({ runId }, { userStopped: true }); } catch { /* best effort */ }
}

async function endRun(runId, { aborted = false, userStopped = false, settledCredits = null } = {}) {
  if (!runId || !ready()) return;
  try {
    const set = { status: 'ended', endedAt: new Date(), aborted: !!aborted };
    if (userStopped) set.userStopped = true;
    if (settledCredits !== null) { set.settledCredits = settledCredits; set.settledBy = 'stream_end'; }
    await store.update({ runId }, set);
  } catch (e) {
    console.warn('[ai-run] end failed:', e.message);
  }
}

/**
 * QA R6 (set F item 2): the server saw that this run's edits never reached
 * the editor (a review run that ended on an engine error the editor stops
 * at), and settled it as not received. Recorded as the outcome "discarded" so
 * the catch-up banner never offers it and the first-report-wins rule keeps
 * any later report from changing it. Best effort.
 */
async function markUndelivered(runId, now = Date.now()) {
  if (!runId || !ready()) return;
  try {
    await store.claim({ runId, outcome: '' }, { outcome: 'discarded', outcomeAt: new Date(now) });
  } catch (e) {
    console.warn('[ai-run] undelivered mark failed:', e.message);
  }
}

// ─── credit hold ────────────────────────────────────────────────

/**
 * Keep a reservation pending until the outcome arrives.
 * @returns {boolean} true when the hold is durable; false means the caller must
 *   settle now, as before.
 */
async function holdReservation(runId, { txId, full, fee, capFee = null, holdMs = HOLD_MS }) {
  if (!runId || !txId || !ready()) return false;
  try {
    // An outcome that arrived before the stream ended (a Stop that raced the
    // last event) is honoured at once: no hold, the caller settles to it.
    const r = await store.update({ runId, outcome: '' }, {
      holdState: 'held', holdTxId: String(txId), holdFull: full, holdFee: fee,
      // QA R9 4: the most a not-delivered run of a runEndAck editor costs.
      holdCapFee: typeof capFee === 'number' && Number.isFinite(capFee) ? capFee : null,
      holdUntil: new Date(Date.now() + holdMs),
    });
    if (!r || r.matchedCount === 0) return false;
  } catch (e) {
    console.warn('[ai-run] hold failed (settling now):', e.message);
    return false;
  }
  const t = setTimeout(() => { expireHold(runId).catch(() => {}); }, holdMs);
  if (typeof t.unref === 'function') t.unref();
  timers.set(runId, t);
  return true;
}

/** The hold window passed with no outcome: settle at the full price, as before. */
async function expireHold(runId) {
  timers.delete(runId);
  const before = await store.claim({ runId, holdState: 'held' }, { holdState: 'closed', settledBy: 'timeout' });
  if (!before) return { settled: false };
  await creditSvc().settle(before.holdTxId, before.holdFull);
  await store.update({ runId }, { settledCredits: before.holdFull });
  // QA R9 4: settled as delivered, so the stored message says what it cost.
  // QA R9 final review bill-02: the edits are marked applied only once the
  // server saw the owner's save. Before that they exist only in the engine's
  // copy (a detached run the catch-up has not offered yet).
  const fresh = await store.findOne({ runId }).catch(() => null);
  const saved = !!((fresh && fresh.ownerSavedAt) || before.ownerSavedAt);
  await noteHoldSettled(before, { charged: before.holdFull, ...(saved ? { runState: 'applied' } : {}) });
  return { settled: true, credits: before.holdFull };
}

/**
 * QA R9 final review bill-02: a runEndAck hold its timer settled in full
 * (expireHold), then reported as not received inside the outcome window (the
 * writer came back and dismissed the catch-up, or a late Cancel). G2: that
 * costs 0 within the daily cap, the small fee past it or once the save
 * landed, never the full class price. Gives back the difference once (the
 * caller holds the run's outcome claim; settledBy moves timeout -> outcome).
 * Null when there is nothing to adjust.
 */
async function adjustTimedOutHold(before, outcome, now = Date.now()) {
  if (!NOT_DELIVERED.has(outcome) || before.holdState !== 'closed' || before.settledBy !== 'timeout') return null;
  if (before.holdCapFee === null || before.holdCapFee === undefined) return null; // an older editor's hold: B74, unchanged
  const settled = Number(before.settledCredits);
  const svc = creditSvc();
  if (!Number.isFinite(settled) || settled <= 0 || typeof svc.refundSettledPart !== 'function') return null;
  const claimed = await store.claim({ runId: before.runId, settledBy: 'timeout' }, { settledBy: 'outcome' });
  if (!claimed) return null;
  const fresh = await store.findOne({ runId: before.runId }).catch(() => null);
  const s = await reducedOrFull({ ...before, ownerSavedAt: (fresh && fresh.ownerSavedAt) || before.ownerSavedAt },
    { full: before.holdFull, fee: before.holdFee, capFee: before.holdCapFee }, now);
  const give = Math.max(0, settled - s.charged);
  let back = 0;
  if (give > 0) {
    try {
      back = (await svc.refundSettledPart(before.holdTxId, { settled, amount: give })).refunded || 0;
    } catch (e) {
      console.warn(`[ai-run] outcome adjustment failed for run ${before.runId}:`, e.message);
    }
  }
  const charged = settled - back;
  // The fee note only when the money moved to match it.
  const note = charged === s.charged ? s.note : (before.settleNote || '');
  await store.update({ runId: before.runId }, { settledCredits: charged, settleNote: note });
  if (back > 0) console.log(`[credit] run ${before.runId} outcome=${outcome} after the hold timer: gave back ${back}, charged ${charged}`);
  return { charged, reduced: charged < settled, note };
}

/**
 * QA R9 4: a held run settled after its stream ended (timeout, recovery): the
 * run's stored message (meta.runEnd) gets the charge and, when known, its
 * state in the article. Only rows written for a runEndAck editor carry a
 * message. Best effort: skipped without a database (unit tests use the memory
 * store), never throws.
 */
async function noteHoldSettled(row, { charged, why = '', runState = null, outcome = '' } = {}) {
  if (!row || !row.contentId || !row.runId || mongoose.connection.readyState !== 1) return;
  try {
    const threadService = require('./threadService');
    const runEnd = require('./runEnd');
    await threadService.updateRunEnd(row.contentId, row.runId, (prev, commandName) => ({
      runEnd: outcome && NOT_DELIVERED.has(outcome)
        ? runEnd.notAppliedRunEnd(prev, outcome, { charged, why }, commandName)
        : runEnd.withCharge(prev, { charged, why }, commandName),
      charged,
      ...(runState ? { runState } : outcome && NOT_DELIVERED.has(outcome) ? { runState: 'not_applied' } : {}),
    }));
  } catch (e) {
    console.warn('[ai-run] stored run message update failed:', e.message);
  }
}

/**
 * Record how the run ended for the writer and settle a held reservation.
 * Idempotent: the first report wins; later ones return what was recorded.
 */
async function recordOutcome({ runId, userId, contentId, outcome, now = Date.now() }) {
  if (!ready()) return { ok: false, status: 503, code: 'RUN_LEDGER_UNAVAILABLE', error: 'Run records are unavailable.' };
  const run = await store.findOne({ runId: String(runId || '') });
  const check = checkOutcome(run, { userId, contentId, outcome, now });
  if (!check.ok) return check;

  const already = (r) => ({
    ok: true, status: 200, recorded: false, outcome: r.outcome,
    charged: r.settledCredits, fee: r.holdFee || null, full: r.holdFull || null,
    reduced: r.settledBy === 'outcome' && NOT_DELIVERED.has(r.outcome) && r.settledCredits !== null && r.settledCredits < r.holdFull,
    ...noteFields(r.settleNote || '', r.settledCredits),
  });
  if (run.outcome) return already(run);

  // One conditional update claims both the outcome and (if still open) the hold.
  const before = await store.claim({ runId: run.runId, outcome: '' }, {
    outcome, outcomeAt: new Date(now),
    ...(NOT_DELIVERED.has(outcome) ? { userStopped: outcome === 'stopped' ? true : !!run.userStopped } : {}),
    // The run is still going (the Stop itself did not reach it): this report
    // doubles as the durable stop request, which the handler honours.
    ...(NOT_DELIVERED.has(outcome) && run.status === 'running'
      ? { stopRequestedAt: new Date(now), stopDiscard: true } : {}),
  });
  if (!before) {
    const again = await store.findOne({ runId: run.runId });
    return already(again || run);
  }

  let charged = before.settledCredits;
  let reduced = false;
  let note = before.settleNote || '';
  if (before.holdState === 'held') {
    // Second claim, on the hold itself, so the timeout path cannot also settle.
    const held = await store.claim({ runId: run.runId, holdState: 'held' }, { holdState: 'closed', settledBy: 'outcome' });
    if (held) {
      const t = timers.get(run.runId);
      if (t) { clearTimeout(t); timers.delete(run.runId); }
      const s = await settleClaimedHold(held, outcome, now);
      charged = s.charged; reduced = s.reduced; note = s.note;
    } else {
      const again = await store.findOne({ runId: run.runId });
      charged = again ? again.settledCredits : charged;
      note = again ? (again.settleNote || '') : note;
    }
  } else {
    // QA R9 final review bill-02: the hold timer already settled it in full.
    const adj = await adjustTimedOutHold(before, outcome, now);
    if (adj) { charged = adj.charged; reduced = adj.reduced; note = adj.note; }
  }
  return {
    ok: true, status: 200, recorded: true, outcome, charged,
    fee: before.holdFee || null, full: before.holdFull || null, reduced,
    ...noteFields(note, charged),
  };
}

function noteFields(note, charged) {
  if (note === 'daily_limit') return { limited: true, note, message: LIMIT_MESSAGE };
  if (note === 'save_landed') return { limited: false, note, message: SAVED_MESSAGE };
  // QA R9 4 (G2): settled at the small fee instead of in full; the message
  // names the fee and why.
  if (note === 'daily_limit_fee') return { limited: true, note, message: chargeLine({ charged, why: note }) };
  if (note === 'save_landed_fee') return { limited: false, note, message: chargeLine({ charged, why: note }) };
  return {};
}

/**
 * Take one of the user's reduced settlements for this run. Mark first, count
 * after: two concurrent claims can then both be refused at the boundary, but
 * can never both pass it. A storage error allows the reduction (a user cannot
 * cause one, and the cap must not punish an honest user for our outage).
 * @returns {{ok: boolean, used: number, cap: number}}
 */
async function claimReducedSlot(runId, userId, now = Date.now()) {
  const cap = reducedPerDay();
  if (!runId || !userId) return { ok: false, used: 0, cap };
  if (cap <= 0) return { ok: false, used: 0, cap };
  try {
    await store.update({ runId }, { reduced: true, reducedAt: new Date(now) });
    const used = await store.countReduced(userId, new Date(now - REDUCED_WINDOW_MS));
    if (used > cap) {
      await store.update({ runId }, { reduced: false, reducedAt: null });
      return { ok: false, used: used - 1, cap };
    }
    return { ok: true, used, cap };
  } catch (e) {
    console.warn('[ai-run] reduced-settlement count failed (allowing):', e.message);
    return { ok: true, used: 0, cap };
  }
}

/**
 * What a not-delivered run may settle to. The reduced price needs BOTH:
 *   - the server has not seen the owner save a changed body after the run
 *     ended (that save is the edits arriving: applied wins over a later
 *     "discarded" or "save_failed"), and
 *   - the user still has a reduced settlement left today.
 * Never above `full`, which is what the run cost before any of this existed.
 */
async function reducedOrFull(row, { full, fee, capFee = null }, now = Date.now()) {
  const f = Math.max(0, Number(full) || 0);
  const low = Math.min(f, Math.max(0, Number(fee) || 0));
  if (low >= f) return { charged: f, reduced: false, note: '' };
  // QA R9 4 (G2): a runEndAck run past the cap, or with its edits saved, costs
  // the stated small fee, never the full class price.
  const cap = typeof capFee === 'number' && Number.isFinite(capFee) && capFee >= 0 ? Math.min(f, capFee) : null;
  if (row.ownerSavedAt) {
    return cap !== null ? { charged: cap, reduced: cap < f, note: 'save_landed_fee' } : { charged: f, reduced: false, note: 'save_landed' };
  }
  const slot = await claimReducedSlot(row.runId, row.userId, now);
  if (!slot.ok) {
    return cap !== null ? { charged: cap, reduced: cap < f, note: 'daily_limit_fee' } : { charged: f, reduced: false, note: 'daily_limit' };
  }
  return { charged: low, reduced: true, note: '' };
}

/** Settle a hold this caller has just claimed (holdState held -> closed). */
async function settleClaimedHold(held, outcome, now = Date.now()) {
  let s = { charged: Math.max(0, Number(held.holdFull) || 0), reduced: false, note: '' };
  if (NOT_DELIVERED.has(outcome)) {
    // `held` is the row as it was at the claim; the owner's save may have
    // landed a moment before, so read that one field fresh.
    const fresh = await store.findOne({ runId: held.runId }).catch(() => null);
    s = await reducedOrFull({ ...held, ownerSavedAt: (fresh && fresh.ownerSavedAt) || held.ownerSavedAt },
      { full: held.holdFull, fee: held.holdFee, capFee: held.holdCapFee }, now);
  }
  await creditSvc().settle(held.holdTxId, s.charged);
  await store.update({ runId: held.runId }, { settledCredits: s.charged, settleNote: s.note });
  if (s.reduced) console.log(`[credit] run ${held.runId} outcome=${outcome} settled ${s.charged} of ${held.holdFull}`);
  if (s.note) console.log(`[credit] run ${held.runId} outcome=${outcome} kept the full ${s.charged} (${s.note})`);
  return s;
}

/**
 * Stop on a review run while it streams (aiController discardFinal), or an
 * outcome that arrived before the hold could be placed: may this run settle at
 * `fee` instead of `full`? Same two conditions as an outcome report.
 */
async function reducedForRun(runId, userId, { full, fee, capFee = null }, now = Date.now()) {
  if (!ready()) return { charged: Math.max(0, Number(full) || 0), reduced: false, note: '' };
  let row = null;
  try { row = await store.findOne({ runId }); } catch { /* treated as unknown */ }
  const s = await reducedOrFull({ runId, userId: userId ? String(userId) : '', ownerSavedAt: row && row.ownerSavedAt }, { full, fee, capFee }, now);
  if (s.note) { try { await store.update({ runId }, { settleNote: s.note }); } catch { /* best effort */ } }
  return s;
}

/**
 * The owner's save of a CHANGED body landed after the run ended
 * (contentController, via the document lock). First one wins.
 */
async function noteOwnerSave(runId) {
  if (!runId || !ready()) return;
  try { await store.update({ runId, ownerSavedAt: null }, { ownerSavedAt: new Date() }); } catch { /* best effort */ }
}

/**
 * Recovery for holds whose timer died with its process (restart, deploy,
 * crash). Without this the reservation stays pending and the 30 minute orphan
 * sweep refunds it: every restart gave away the runs it interrupted.
 *
 * Rule (run from index.js BEFORE the orphan sweep, at startup and on the cron):
 *   - the outcome was recorded but the settle did not finish -> settle to that
 *     outcome, under the same conditions as a live report;
 *   - no outcome, and the server saw the owner save a changed body after the
 *     run ended -> the edits arrived: full class price (what it cost before);
 *   - no outcome and no such save -> refund. The editor may have reported
 *     while we were down, and we never charge for a report our own outage
 *     lost. A user cannot cause this case: it needs our process to die inside
 *     the 5 minute hold.
 * Each row is claimed with the same conditional update the timeout and the
 * outcome use, so nothing is settled twice.
 */
async function recoverHolds({ now = Date.now(), marginMs = RECOVERY_MARGIN_MS } = {}) {
  const out = { scanned: 0, full: 0, reduced: 0, refunded: 0 };
  if (!ready()) return out;
  let stale = [];
  try { stale = await store.findStaleHolds(new Date(now - marginMs)); } catch (e) {
    console.warn('[ai-run] hold recovery scan failed:', e.message);
    return out;
  }
  for (const row of stale) {
    out.scanned++;
    try {
      const held = await store.claim({ runId: row.runId, holdState: 'held' }, { holdState: 'closed', settledBy: 'recovery' });
      if (!held) continue;
      // QA R9 4: each branch also brings the run's stored message in line
      // with what it was charged (noteHoldSettled).
      if (held.outcome) {
        const s = await settleClaimedHold(held, held.outcome, now);
        if (s.reduced) out.reduced++; else out.full++;
        await noteHoldSettled(held, { charged: s.charged, why: s.note, outcome: held.outcome, ...(held.outcome === 'applied' ? { runState: 'applied' } : {}) });
      } else if (held.ownerSavedAt) {
        await creditSvc().settle(held.holdTxId, held.holdFull);
        await store.update({ runId: held.runId }, { settledCredits: held.holdFull, settleNote: 'save_landed' });
        out.full++;
        await noteHoldSettled(held, { charged: held.holdFull, runState: 'applied' });
      } else {
        await creditSvc().refund(held.holdTxId);
        await store.update({ runId: held.runId }, { settledCredits: 0, settleNote: 'recovery_refund' });
        out.refunded++;
        await noteHoldSettled(held, { charged: 0 });
      }
    } catch (e) {
      console.warn(`[ai-run] hold recovery failed for run ${row.runId}:`, e.message);
    }
  }
  if (out.scanned) console.log(`[ai-run] hold recovery: ${JSON.stringify(out)}`);
  return out;
}

/** Outcome fields for run-status, keyed by runId. Null when unknown. */
async function outcomeFor(runId) {
  if (!runId || !ready()) return null;
  try {
    const run = await store.findOne({ runId });
    if (!run) return null;
    return {
      outcome: run.outcome || '', userStopped: !!run.userStopped, holdState: run.holdState || '',
      ownerSavedAt: run.ownerSavedAt || null,
    };
  } catch {
    return null;
  }
}

module.exports = {
  OUTCOMES, NOT_DELIVERED, HOLD_MS, OUTCOME_WINDOW_MS, HOLDABLE_CLASSES, RUN_END_HOLDABLE_CLASSES,
  isHoldable, creditsForOutcome, checkOutcome, shouldOfferCatchUp,
  startRun, readStopRequest, requestStop, markUserStopped, endRun, markUndelivered,
  holdReservation, expireHold, recordOutcome, outcomeFor,
  claimReducedSlot, reducedForRun, noteOwnerSave, recoverHolds, reducedPerDay,
  REDUCED_PER_DAY_DEFAULT, REDUCED_WINDOW_MS, RECOVERY_MARGIN_MS, LIMIT_MESSAGE, SAVED_MESSAGE,
  ready, memoryStore,
  _setStore: setStore, _setCreditService: setCreditService,
};
