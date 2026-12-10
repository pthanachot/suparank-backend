'use strict';
/**
 * QA R9 item 4 (N22, N23): a failed AI run says once what happened.
 *   - services/runEnd.js builds a command run's ONE last message from the
 *     engine's completion.outcome and the settlement: "<asked>: <result>.
 *     <reason> <charge> <next>", or the engine's own line plus the charge;
 *   - nothing received is free within the daily cap, past it the stated small
 *     fee, never the full price (SPEC-R9 G2, aiRunLedger capFee);
 *   - the message and what became of the edits are stored with the run and
 *     follow the outcome report, Undo, a version restore and a held charge
 *     that settles on its timer (threadService, a real in-memory MongoDB);
 *   - POST /ai/run-state and the run-outcome answer carry them.
 * The agent route end to end (run_end event, the tap, holds) is in
 * qaStressBilling.test.js ("R9 4").
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const runEnd = require('../src/services/runEnd');
const aiRunLedger = require('../src/services/aiRunLedger');
const { computeSettlement, isErrorStop } = require('../src/services/billing/computeSettlement');

const NO_DASH_OR_SEMICOLON = /[—–;]/;

function build(over) {
  return runEnd.buildRunEnd({ commandName: 'facts', stopReason: 'done', docWrites: 0, charge: { charged: 0 }, ...over });
}

describe('the run\'s one last message (runEnd.buildRunEnd)', () => {
  it('a failed /facts run: asked, result with counts, reason, charge, next step', () => {
    const e = build({
      stopReason: 'edits_failed', refusedEdits: 3, refusalRule: 'fact_figure_not_on_page',
      outcome: { kind: 'facts', requested: 2, done: 0, failedEdits: 3, reasonCode: 'fact_figure_not_on_page' },
    });
    assert.equal(e.state, 'failed');
    assert.equal(e.text, "Add 2 statistics: 0 of 2 added. The figure wasn't on the page the AI read. You were not charged. Try asking for 1 statistic.");
    assert.deepEqual({ asked: e.asked, result: e.result, charge: e.charge, next: e.next }, {
      asked: 'Add 2 statistics', result: '0 of 2 added.', charge: 'You were not charged.', next: 'Try asking for 1 statistic.',
    });
  });

  it('a partial run keeps what landed and says why the rest did not, with what it cost', () => {
    const e = build({
      stopReason: 'edits_failed', docWrites: 1, documentChanged: true, refusalRule: 'fact_figure_not_on_page',
      closingSummary: 'Added 1 of the 2 statistics you asked for, each with its source.',
      outcome: { kind: 'facts', requested: 2, done: 1, failedEdits: 3, reasonCode: 'fact_figure_not_on_page' },
      charge: { charged: 25, full: 25 },
    });
    assert.equal(e.state, 'partial');
    assert.equal(e.text, "Added 1 of the 2 statistics you asked for, each with its source. The figure wasn't on the page the AI read. You were charged 25 credits. Try asking for 1 statistic.");
    // Without the engine's line: the counts.
    const bare = build({
      commandName: 'external-link', stopReason: 'done', docWrites: 1, documentChanged: true,
      outcome: { kind: 'links', requested: 2, done: 1, failedEdits: 0, reasonCode: 'no_more_sources' },
      charge: { charged: 25 },
    });
    assert.equal(bare.text, "Add 2 links: 1 of 2 added. The pages it read didn't support more. You were charged 25 credits. Try naming the words to link.");
  });

  it('a done run keeps the engine\'s own line verbatim (N18/B94, N10) and adds the charge', () => {
    const humanize = build({
      commandName: 'humanize', docWrites: 1, documentChanged: true,
      closingSummary: 'Rewrote 1 of 1 passage. Headings, tables, lists and quotes were not touched.',
      charge: { charged: 25 },
    });
    assert.equal(humanize.state, 'done');
    assert.equal(humanize.text, 'Rewrote 1 of 1 passage. Headings, tables, lists and quotes were not touched. You were charged 25 credits.');
    const faq = build({ commandName: 'faq', docWrites: 1, documentChanged: true, closingSummary: "Added 3 questions to the article's FAQ.", charge: { charged: 25 } });
    assert.equal(faq.text, "Added 3 questions to the article's FAQ. You were charged 25 credits.");
    const grammar = build({ commandName: 'grammar', docWrites: 2, documentChanged: true, outcome: { kind: 'fixes', done: 2 }, charge: { charged: 2 } });
    assert.equal(grammar.text, 'Command complete. The AI made 2 edits. You were charged 2 credits.');
  });

  it('a partial run whose engine line names the next step is not told it twice', () => {
    const e = build({
      commandName: 'humanize', stopReason: 'edits_failed', docWrites: 1, documentChanged: true, refusalRule: 'invented_fact',
      closingSummary: 'Rewrote 3 of 5 passages. Run the command again to continue with the rest.',
      charge: { charged: 25 },
    });
    assert.equal(e.text, 'Rewrote 3 of 5 passages. Run the command again to continue with the rest. A rewrite must keep the same links and numbers. You were charged 25 credits.');
  });

  it('a scope stop keeps the engine\'s line, which already says it was free and lists the headings', () => {
    const line = 'Nothing was changed and you were not charged. This article has no heading called “Pricing”. Its headings are “A” and “B”. Pick one in “Apply to”, then run /readability again.';
    const e = build({ commandName: 'readability', stopReason: 'scope_not_found', closingSummary: line, outcome: { kind: 'edits', reasonCode: 'scope_not_found' } });
    assert.equal(e.state, 'failed');
    assert.equal(e.text, line);
    const unclear = build({ commandName: 'humanize', closingSummary: 'Nothing was changed. It is not clear which part of the article to rewrite.', outcome: { kind: 'passages', reasonCode: 'scope_unclear' } });
    assert.equal(unclear.state, 'failed');
    assert.equal(unclear.text, 'Nothing was changed. It is not clear which part of the article to rewrite. You were not charged.');
  });

  it('an engine error (an older engine: no outcome) is a failed or partial run, worded by the server', () => {
    const none = build({ commandName: 'grammar', stopReason: 'api_error' });
    assert.equal(none.text, 'Fix grammar: nothing was changed. The AI service stopped responding. You were not charged. Try again in a minute.');
    const some = build({ commandName: 'readability', stopReason: 'api_error', docWrites: 2, charge: { charged: 25 } });
    assert.equal(some.state, 'partial');
    assert.equal(some.text, 'Make sentences easier to read: the AI made 2 edits. The AI service stopped responding. You were charged 25 credits. Try again in a minute.');
    const stuck = build({ commandName: 'grammar', stopReason: 'repeated_tool_failure', refusedEdits: 2, refusalRule: 'ambiguous' });
    assert.equal(stuck.text, 'Fix grammar: nothing was changed. The text it meant to change is in the article more than once. You were not charged. Try naming a section.');
  });

  it('a clean run that found nothing to change keeps its words and is not a failure', () => {
    const e = build({ commandName: 'grammar', modelText: 'I found no grammar mistakes in the article.' });
    assert.equal(e.state, 'done');
    assert.equal(e.text, 'I found no grammar mistakes in the article. You were not charged.');
    const claim = build({ commandName: 'grammar', modelText: 'Fixed two typos.' });
    assert.equal(claim.text, 'No changes were made. You were not charged.', 'never a claim of an edit that did not land');
  });

  it('a run the writer stopped, and a truncation', () => {
    assert.equal(build({ stopped: true, docWrites: 2 }).text, 'Stopped. Nothing was changed. You were not charged.');
    const cut = build({ commandName: 'research', stopReason: 'max_iterations', docWrites: 1, documentChanged: true, charge: { charged: 25 } });
    assert.equal(cut.state, 'partial');
    assert.equal(cut.stopReason, 'max_iterations', 'the editor keeps its Continue control');
    assert.equal(cut.text, 'Fill content gaps: the AI made 1 edit. It ran out of steps before it finished. You were charged 25 credits. Run the command again to continue.');
  });

  // QA R9 4 (review): the editor no longer adds "The run ended before
  // completing", so a run cut short before the engine said how it ended (a
  // server-side abort, a stream with no `complete`) must not read as done.
  it('a run cut short with no ending from the engine is never "Command complete"', () => {
    const some = build({ commandName: 'readability', stopReason: '', docWrites: 1, interrupted: true, charge: { charged: 25 } });
    assert.equal(some.state, 'partial');
    assert.equal(some.text, 'Make sentences easier to read: the AI made 1 edit. It stopped before it finished. You were charged 25 credits. Run the command again to finish.');
    const none = build({ commandName: 'grammar', stopReason: '', interrupted: true });
    assert.equal(none.state, 'failed');
    assert.equal(none.text, 'Fix grammar: nothing was changed. It stopped before it finished. You were not charged. Run the command again.');
    // A stop the writer asked for, or an ending the engine did say, wins.
    assert.equal(build({ stopped: true, interrupted: true, docWrites: 1 }).state, 'stopped');
    assert.equal(build({ commandName: 'grammar', stopReason: 'api_error', interrupted: true }).text,
      'Fix grammar: nothing was changed. The AI service stopped responding. You were not charged. Try again in a minute.');
  });

  it('every fee is named, with why', () => {
    assert.equal(runEnd.chargeLine({ charged: 0 }), 'You were not charged.');
    assert.equal(runEnd.chargeLine({ charged: 1 }), 'You were charged 1 credit.');
    assert.equal(runEnd.chargeLine({ charged: 2, why: 'daily_limit_fee' }),
      "You were charged a small fee of 2 credits. Runs you stop or discard are free a few times a day, and today's free ones are used up.");
    assert.equal(runEnd.chargeLine({ charged: 2, why: 'save_landed_fee' }),
      "You were charged a small fee of 2 credits, because this run's edits were already saved to the article.");
    assert.equal(runEnd.chargeLine({ charged: 2, why: 'reverted' }), 'You were charged a small fee of 2 credits for a run you stopped and reverted.');
    assert.equal(runEnd.chargeLine({ charged: 2, full: 25, why: 'below_deliverable' }, 'external-link'),
      'It added no new links, so you were charged a small edit fee of 2 credits, not 25.');
    assert.equal(runEnd.chargeLine({ charged: 0, articleUsed: 'free' }), 'This draft used one of your free articles.');
    assert.equal(runEnd.chargeLine({ charged: null }), '', 'unknown: no claim');
  });

  it('rebuilds a stored message for a run the writer did not receive, or a charge settled later', () => {
    const e = build({ commandName: 'humanize', docWrites: 1, documentChanged: true, closingSummary: 'Rewrote 1 of 1 passage.', charge: { charged: 25 } });
    const stored = runEnd.storedRunEnd(e);
    assert.equal(runEnd.notAppliedRunEnd(stored, 'discarded', { charged: 0 }).text, 'Changes discarded. You were not charged.');
    assert.equal(runEnd.notAppliedRunEnd(stored, 'stopped', { charged: 2, why: 'daily_limit_fee' }).text,
      "Stopped. Nothing was changed. You were charged a small fee of 2 credits. Runs you stop or discard are free a few times a day, and today's free ones are used up.");
    const unsaved = runEnd.notAppliedRunEnd(stored, 'save_failed', { charged: 0 });
    assert.equal(unsaved.state, 'not_applied');
    assert.equal(unsaved.text, "The AI's edits were not saved, because the article was changed in another tab while the AI was working. You were not charged. Choose in the bar above the article: Keep mine saves this tab with the AI's edits, Load latest drops them.");
    assert.equal(runEnd.withCharge(stored, { charged: 25 }).text, 'Rewrote 1 of 1 passage. You were charged 25 credits.');
  });

  it('the outcome is checked before it is stored and echoed', () => {
    assert.equal(runEnd.sanitizeOutcome(null), null);
    assert.equal(runEnd.sanitizeOutcome({ kind: 'bogus' }), null);
    assert.deepEqual(runEnd.sanitizeOutcome({ kind: 'facts', requested: 1e9, done: -4, failedEdits: '3', reasonCode: '<script>' }),
      { kind: 'facts', requested: 100, done: 0, failedEdits: 3, reasonCode: '' });
  });

  it('the run_end event and the stored shape', () => {
    const e = build({ commandName: 'grammar', docWrites: 1, documentChanged: true, charge: { charged: 2 } });
    const ev = runEnd.runEndEvent(e, { runId: 'r-1', held: true, ifApplied: 2 });
    assert.deepEqual(Object.keys(ev).sort(), ['charged', 'held', 'ifApplied', 'ifNotReceived', 'parts', 'runId', 'runState', 'state', 'stopReason', 'text', 'type'].sort());
    assert.equal(ev.type, 'run_end');
    assert.equal(ev.ifNotReceived, 0);
    assert.equal(ev.charged, null);
    assert.deepEqual(Object.keys(runEnd.storedRunEnd(e)).sort(), ['asked', 'charge', 'next', 'reason', 'result', 'state', 'stopReason']);
    assert.equal(runEnd.storedRunEnd({ state: 'bogus' }), undefined);
    assert.equal(runEnd.initialRunState(true), 'pending');
    assert.equal(runEnd.initialRunState(false), 'not_applied');
  });

  it('the copy follows the rules: no em dashes, no semicolons', () => {
    const samples = [
      build({ outcome: { kind: 'facts', requested: 2, done: 0, failedEdits: 3, reasonCode: 'block_locked' }, stopReason: 'edits_failed' }).text,
      build({ commandName: 'external-link', stopReason: 'edits_failed', refusalRule: 'anchor_not_in_block', refusedEdits: 3 }).text,
      build({ commandName: 'grammar', stopReason: 'api_error' }).text,
      build({ commandName: 'research', stopReason: 'max_turns', docWrites: 1 }).text,
      build({ commandName: 'grammar', stopReason: 'edits_failed', refusedEdits: 3, refusalRule: 'scope_outside' }).text,
      ...Object.values(runEnd.REASON_TEXT), runEnd.SAVE_FAILED_NEXT, runEnd.DISCARDED_LINE,
      runEnd.chargeLine({ charged: 2, why: 'daily_limit_fee' }), runEnd.chargeLine({ charged: 2, why: 'save_landed_fee' }),
      runEnd.chargeLine({ charged: 2, why: 'reverted' }),
    ];
    for (const s of samples) assert.doesNotMatch(s, NO_DASH_OR_SEMICOLON, s);
    for (const cmd of ['facts', 'external-link', 'faq', 'research', 'grammar', 'humanize', 'readability', 'writer-tone', 'x']) {
      assert.doesNotMatch(runEnd.askedLine(cmd, 2), NO_DASH_OR_SEMICOLON);
    }
  });
});

describe('settlement: nothing received is free (SPEC-R9 G2)', () => {
  it('computeSettlement: a write the server saw never reach the article settles at 0, an image run keeps its images', () => {
    const base = { kind: 'agent', billingClass: 'fullDocPass', reserved: 25, wrote: true, stopReason: 'repeated_tool_failure' };
    assert.deepEqual(computeSettlement({ ...base, reverted: true, notReceived: true }), { credits: 0, reason: 'not_received', errored: true });
    // ce10 Major 5: an explicit Stop and revert keeps its stated fee on a run
    // that finished; this one ended on an engine error, so it could not finish
    // and is free (rule 2e).
    assert.equal(computeSettlement({ ...base, reverted: true }).credits, 0, 'a run that could not finish is free');
    assert.equal(computeSettlement({ ...base, stopReason: 'done', reverted: true }).credits, 2, 'an explicit Stop and revert keeps its stated fee');
    assert.equal(computeSettlement({ ...base, billingClass: 'imageGenerate', reserved: 100, images: 2, notReceived: true }).reason.startsWith('images'), true);
    assert.equal(computeSettlement({ kind: 'chat', reserved: 2, wrote: true, notReceived: true, tokens: 100 }).credits, 1, 'chat never reads it');
  });

  it('the new stop reasons are clean stops, never engine errors', () => {
    for (const stop of ['edits_failed', 'scope_not_found', 'scope_ambiguous', 'scope_lost']) assert.equal(isErrorStop(stop), false, stop);
  });
});

describe('the held reservation of a runEndAck run (aiRunLedger capFee)', () => {
  let store;
  let settles;
  beforeEach(() => {
    store = aiRunLedger.memoryStore();
    settles = [];
    aiRunLedger._setStore(store);
    aiRunLedger._setCreditService({ settle: async (tx, n) => { settles.push(n); }, refund: async () => { settles.push(0); } });
  });
  after(() => { aiRunLedger._setStore(null); aiRunLedger._setCreditService(null); });

  async function heldRun(runId, { full = 25, capFee = 2, userId = 'u1' } = {}) {
    await aiRunLedger.startRun({ runId, contentId: 'c1', userId, sessionId: 's', mode: 'sequential', billingClass: 'fullDocPass', reviewRun: true });
    await aiRunLedger.endRun(runId, {});
    assert.equal(await aiRunLedger.holdReservation(runId, { txId: `tx-${runId}`, full, fee: 0, capFee, holdMs: 60000 }), true);
  }

  it('a 2-credit command is holdable only for a runEndAck editor', () => {
    assert.equal(aiRunLedger.isHoldable({ reviewRun: true, billingClass: 'inlineAction', full: 2, fee: 2 }), false);
    assert.equal(aiRunLedger.isHoldable({ reviewRun: true, billingClass: 'inlineAction', full: 2, fee: 0, runEnd: true }), true);
    assert.equal(aiRunLedger.isHoldable({ reviewRun: true, billingClass: 'imageGenerate', full: 30, fee: 0, runEnd: true }), false);
  });

  it('discarded within the daily cap: 0', async () => {
    await heldRun('r-disc-1');
    const r = await aiRunLedger.recordOutcome({ runId: 'r-disc-1', outcome: 'discarded', userId: 'u1', contentId: 'c1' });
    assert.equal(r.charged, 0);
    assert.deepEqual(settles, [0]);
  });

  it('past the daily cap: the small fee, never the full price, and the message names it', async () => {
    const prev = process.env.AI_REDUCED_SETTLEMENTS_PER_DAY;
    process.env.AI_REDUCED_SETTLEMENTS_PER_DAY = '0';
    try {
      await heldRun('r-cap-1');
      const r = await aiRunLedger.recordOutcome({ runId: 'r-cap-1', outcome: 'save_failed', userId: 'u1', contentId: 'c1' });
      assert.equal(r.charged, 2);
      assert.equal(r.note, 'daily_limit_fee');
      assert.match(r.message, /^You were charged a small fee of 2 credits\./);
      assert.deepEqual(settles, [2]);
    } finally {
      if (prev === undefined) delete process.env.AI_REDUCED_SETTLEMENTS_PER_DAY; else process.env.AI_REDUCED_SETTLEMENTS_PER_DAY = prev;
    }
  });

  it('its edits were already saved: the small fee, stated', async () => {
    await heldRun('r-saved-1');
    await aiRunLedger.noteOwnerSave('r-saved-1');
    const r = await aiRunLedger.recordOutcome({ runId: 'r-saved-1', outcome: 'discarded', userId: 'u1', contentId: 'c1' });
    assert.equal(r.charged, 2);
    assert.equal(r.note, 'save_landed_fee');
  });

  // QA R9 final review bill-02: the writer left mid-run, the hold timer
  // settled the full price, and on return they dismissed the catch-up inside
  // the outcome window. G2: never the full class price for edits not received.
  it('discarded after the hold timer settled in full: the difference is given back once', async () => {
    const back = [];
    aiRunLedger._setCreditService({
      settle: async (tx, n) => { settles.push(n); }, refund: async () => {},
      refundSettledPart: async (tx, o) => { back.push([tx, o]); return { refunded: o.amount }; },
    });
    await heldRun('r-late-1');
    assert.equal((await aiRunLedger.expireHold('r-late-1')).credits, 25);
    const r = await aiRunLedger.recordOutcome({ runId: 'r-late-1', outcome: 'discarded', userId: 'u1', contentId: 'c1' });
    assert.equal(r.charged, 0);
    assert.equal(r.reduced, true);
    assert.deepEqual(back, [['tx-r-late-1', { settled: 25, amount: 25 }]]);
    const again = await aiRunLedger.recordOutcome({ runId: 'r-late-1', outcome: 'discarded', userId: 'u1', contentId: 'c1' });
    assert.equal(again.recorded, false);
    assert.equal(again.charged, 0);
    assert.equal(back.length, 1, 'given back once');
    // Its save had landed: the small fee, stated.
    await heldRun('r-late-2');
    await aiRunLedger.expireHold('r-late-2');
    await aiRunLedger.noteOwnerSave('r-late-2');
    const saved = await aiRunLedger.recordOutcome({ runId: 'r-late-2', outcome: 'discarded', userId: 'u1', contentId: 'c1' });
    assert.equal(saved.charged, 2);
    assert.equal(saved.note, 'save_landed_fee');
    // Applied after the timer keeps the full price; an older editor's hold too.
    await heldRun('r-late-3');
    await aiRunLedger.expireHold('r-late-3');
    assert.equal((await aiRunLedger.recordOutcome({ runId: 'r-late-3', outcome: 'applied', userId: 'u1', contentId: 'c1' })).charged, 25);
    await aiRunLedger.startRun({ runId: 'r-late-4', contentId: 'c1', userId: 'u1', sessionId: 's', mode: 'sequential', billingClass: 'fullDocPass', reviewRun: true });
    await aiRunLedger.endRun('r-late-4', {});
    await aiRunLedger.holdReservation('r-late-4', { txId: 'tx-late-4', full: 25, fee: 2, holdMs: 60000 });
    await aiRunLedger.expireHold('r-late-4');
    assert.equal((await aiRunLedger.recordOutcome({ runId: 'r-late-4', outcome: 'discarded', userId: 'u1', contentId: 'c1' })).charged, 25);
    assert.equal(back.length, 2, 'only the saved run was adjusted besides the first');
  });

  it('applied: the full price; an older editor\'s hold (no capFee) is unchanged past the cap', async () => {
    await heldRun('r-app-1');
    const r = await aiRunLedger.recordOutcome({ runId: 'r-app-1', outcome: 'applied', userId: 'u1', contentId: 'c1' });
    assert.equal(r.charged, 25);
    const prev = process.env.AI_REDUCED_SETTLEMENTS_PER_DAY;
    process.env.AI_REDUCED_SETTLEMENTS_PER_DAY = '0';
    try {
      await aiRunLedger.startRun({ runId: 'r-old-1', contentId: 'c1', userId: 'u1', sessionId: 's', mode: 'sequential', billingClass: 'fullDocPass', reviewRun: true });
      await aiRunLedger.holdReservation('r-old-1', { txId: 'tx-old', full: 25, fee: 2, holdMs: 60000 });
      const old = await aiRunLedger.recordOutcome({ runId: 'r-old-1', outcome: 'discarded', userId: 'u1', contentId: 'c1' });
      assert.equal(old.charged, 25, 'an older editor keeps today\'s rule');
      assert.equal(old.note, 'daily_limit');
    } finally {
      if (prev === undefined) delete process.env.AI_REDUCED_SETTLEMENTS_PER_DAY; else process.env.AI_REDUCED_SETTLEMENTS_PER_DAY = prev;
    }
  });
});

describe('the stored message and state, with a real database', () => {
  const { connect, clear, disconnect } = require('./helpers/memoryMongo');
  const AiThread = require('../src/models/AiThread');
  const AiThreadMessage = require('../src/models/AiThreadMessage');
  const threadService = require('../src/services/threadService');
  const contentId = new mongoose.Types.ObjectId();
  const workspaceId = new mongoose.Types.ObjectId();
  const owner = new mongoose.Types.ObjectId();

  before(async () => { await connect(); }, { timeout: 120000 });
  after(async () => { await disconnect(); });
  beforeEach(async () => { await clear(); });

  async function commandRun(runId, { state = 'done', at = new Date(), userId = owner, withRunEnd = true, docWrites = 1 } = {}) {
    const thread = (await AiThread.findOne({ contentId }).lean()) || (await AiThread.create({ workspaceId, contentId }));
    const e = runEnd.buildRunEnd({ commandName: 'humanize', docWrites, documentChanged: true, closingSummary: 'Rewrote 1 of 1 passage.', charge: { charged: 25 } });
    const seq = await AiThreadMessage.countDocuments({ threadId: thread._id });
    await AiThreadMessage.create({ threadId: thread._id, seq, kind: 'user', text: '/humanize', meta: { runId, userId, channel: 'agent', commandName: 'humanize' } });
    await AiThreadMessage.create({
      threadId: thread._id, seq: seq + 1, kind: 'assistant', text: withRunEnd ? e.text : 'Command complete. The AI made 1 edit.',
      meta: { runId, channel: 'agent', docWrites, commandName: 'humanize', ...(withRunEnd ? { runEnd: { ...runEnd.storedRunEnd(e), state }, runState: 'pending' } : {}) },
      createdAt: at,
    });
    return e;
  }
  const row = (runId) => AiThreadMessage.findOne({ kind: 'assistant', 'meta.runId': runId }).lean();

  it('the outcome report rebuilds the stored text, and the client shape carries the parts and the state', async () => {
    await commandRun('run-a-0001');
    const stored = await threadService.updateRunEnd(contentId, 'run-a-0001', (prev) => ({
      runEnd: runEnd.notAppliedRunEnd(prev, 'discarded', { charged: 0 }), runState: 'not_applied', charged: 0, docWrites: 0, reverted: true,
    }));
    assert.equal(stored.state, 'not_applied');
    const r = await row('run-a-0001');
    assert.equal(r.text, 'Changes discarded. You were not charged.');
    assert.equal(r.meta.runState, 'not_applied');
    assert.equal(r.meta.docWrites, 0);
    const client = threadService.toClientThreadMessage(r);
    assert.equal(client.text, 'Changes discarded. You were not charged.');
    assert.equal(client.meta.runEnd.state, 'not_applied');
    assert.equal(client.meta.runState, 'not_applied');
  });

  it('a row without a stored message (an older editor) is left as it is', async () => {
    await commandRun('run-b-0001', { withRunEnd: false });
    assert.equal(await threadService.updateRunEnd(contentId, 'run-b-0001', () => ({ runState: 'applied' })), null);
    assert.equal((await row('run-b-0001')).meta.runState, undefined);
  });

  it('Undo is stored by the run\'s own author only', async () => {
    await commandRun('run-c-0001');
    assert.equal(await threadService.setRunState(contentId, 'run-c-0001', 'undone', { userId: new mongoose.Types.ObjectId() }), 'not_owner');
    assert.equal(await threadService.setRunState(contentId, 'run-c-0001', 'undone', { userId: owner }), 'ok');
    assert.equal((await row('run-c-0001')).meta.runState, 'undone');
    assert.equal(await threadService.setRunState(contentId, 'run-zz-0001', 'undone', { userId: owner }), 'not_found');
  });

  it('a version restore undoes the runs applied after the version', async () => {
    const t0 = new Date('2026-11-28T10:00:00Z');
    await commandRun('run-d-0001', { at: new Date(t0.getTime() - 60000) });
    await commandRun('run-d-0002', { at: new Date(t0.getTime() + 60000) });
    await commandRun('run-d-0003', { at: new Date(t0.getTime() + 120000), docWrites: 0 });
    const undone = await threadService.markRunsUndoneSince(contentId, t0);
    assert.deepEqual(undone, ['run-d-0002']);
    assert.equal((await row('run-d-0001')).meta.runState, 'pending');
    assert.equal((await row('run-d-0002')).meta.runState, 'undone');
  });

  // QA R9 4 (review): the writer can Undo before the save lands, so the
  // outcome report ("applied", sent after the save) and a hold timer arrive
  // after the Undo was stored; neither puts the run back to "applied".
  it('a server-side "applied" never overwrites an Undo already stored', async () => {
    await commandRun('run-f-0001');
    assert.equal(await threadService.setRunState(contentId, 'run-f-0001', 'undone', { userId: owner }), 'ok');
    await threadService.updateRunEnd(contentId, 'run-f-0001', () => ({ runState: 'applied', charged: 25 }));
    let r = await row('run-f-0001');
    assert.equal(r.meta.runState, 'undone');
    assert.equal(r.meta.charged, 25, 'the charge is still recorded');
    await commandRun('run-f-0002');
    assert.equal(await threadService.setRunState(contentId, 'run-f-0002', 'partly_undone', { userId: owner }), 'ok');
    await threadService.updateRunEnd(contentId, 'run-f-0002', () => ({ runState: 'applied' }));
    assert.equal((await row('run-f-0002')).meta.runState, 'partly_undone');
    // A run the writer did not receive still says so.
    await threadService.updateRunEnd(contentId, 'run-f-0002', () => ({ runState: 'not_applied' }));
    r = await row('run-f-0002');
    assert.equal(r.meta.runState, 'not_applied');
  });

  // QA R9 final review bill-02: marked applied only once the owner's save
  // landed; before that the edits are in the engine's copy only.
  it('a held run that settles on its timer states what it cost, and is marked applied once its save landed', async () => {
    const store = aiRunLedger.memoryStore();
    aiRunLedger._setStore(store);
    aiRunLedger._setCreditService({ settle: async () => {}, refund: async () => {} });
    try {
      await commandRun('run-e-0001');
      await aiRunLedger.startRun({ runId: 'run-e-0001', contentId, userId: String(owner), sessionId: 's', mode: 'sequential', billingClass: 'fullDocPass', reviewRun: true });
      await aiRunLedger.holdReservation('run-e-0001', { txId: 'tx-e', full: 25, fee: 0, capFee: 2, holdMs: 60000 });
      const r = await aiRunLedger.expireHold('run-e-0001');
      assert.equal(r.credits, 25);
      const unsaved = await row('run-e-0001');
      assert.equal(unsaved.meta.runState, 'pending', 'not received yet: not marked applied');
      assert.equal(unsaved.meta.charged, 25);
      assert.equal(unsaved.text, 'Rewrote 1 of 1 passage. You were charged 25 credits.');
      await commandRun('run-e-0002');
      await aiRunLedger.startRun({ runId: 'run-e-0002', contentId, userId: String(owner), sessionId: 's', mode: 'sequential', billingClass: 'fullDocPass', reviewRun: true });
      await aiRunLedger.holdReservation('run-e-0002', { txId: 'tx-e2', full: 25, fee: 0, capFee: 2, holdMs: 60000 });
      await aiRunLedger.noteOwnerSave('run-e-0002');
      await aiRunLedger.expireHold('run-e-0002');
      const stored = await row('run-e-0002');
      assert.equal(stored.meta.runState, 'applied');
      assert.equal(stored.meta.charged, 25);
      assert.equal(stored.text, 'Rewrote 1 of 1 passage. You were charged 25 credits.');
    } finally {
      aiRunLedger._setStore(null);
      aiRunLedger._setCreditService(null);
    }
  });
});

describe('every stop-reason set knows the new stops (SPEC-R9 G3)', () => {
  const aiController = require('../src/controllers/aiController');
  const { TRUNCATED_STOPS, isRefusalStop } = require('../src/services/commandRunReply');
  const NEW = ['edits_failed', 'scope_not_found', 'scope_ambiguous', 'scope_lost'];

  it('clean stops, never a system cut, never a truncation; edits_failed reads as a refusal', () => {
    for (const stop of NEW) {
      assert.equal(isErrorStop(stop), false, `CLEAN_STOPS: ${stop}`);
      assert.notEqual(aiController.generationOutcome({ stopReason: stop }), 'cut', `NOT_A_SYSTEM_CUT: ${stop}`);
      assert.equal(TRUNCATED_STOPS.has(stop), false, `TRUNCATED_STOPS: ${stop}`);
    }
    assert.equal(isRefusalStop('edits_failed'), true);
    assert.equal(isRefusalStop('scope_not_found'), false);
  });

  it('the run_end builder words each of them', () => {
    const failedEnd = runEnd.buildRunEnd({ commandName: 'grammar', stopReason: 'edits_failed', refusedEdits: 3, refusalRule: 'not_found', charge: { charged: 0 } });
    assert.equal(failedEnd.text, 'Fix grammar: nothing was changed. It could not find the text it meant to change in the article. You were not charged. Try naming a section.');
    for (const stop of ['scope_not_found', 'scope_ambiguous', 'scope_lost']) {
      const e = runEnd.buildRunEnd({ commandName: 'grammar', stopReason: stop, closingSummary: 'Nothing was changed and you were not charged. Pick it again.', charge: { charged: 0 } });
      assert.equal(e.state, 'failed', stop);
      assert.equal(e.text, 'Nothing was changed and you were not charged. Pick it again.', stop);
    }
  });
});

describe('the usage tap of a runEndAck command run', () => {
  const aiController = require('../src/controllers/aiController');
  const chunk = (o) => Buffer.from(`data: ${JSON.stringify(o)}\n\n`);

  it('counts an engine error but does not forward it; truncations and busy still go through', () => {
    const tap = aiController.makeUsageTap({ holdsEdits: true, absorbErrors: true });
    const out = (o) => tap.addChunk(chunk(o)).toString('utf8');
    assert.equal(out({ type: 'error', code: 'repeated_tool_failure', error: 'stuck' }).includes('repeated_tool_failure'), false);
    assert.match(out({ type: 'error', code: 'max_turns', error: 'cap' }), /max_turns/);
    assert.match(out({ type: 'error', code: 'busy', error: 'busy' }), /busy/);
    assert.equal(tap.snapshot().stopReason, 'busy');
    assert.equal(tap.snapshot().editorStopsAtError, true, 'still counted');
    const plain = aiController.makeUsageTap({ holdsEdits: true });
    assert.match(plain.addChunk(chunk({ type: 'error', code: 'repeated_tool_failure', error: 'stuck' })).toString('utf8'), /repeated_tool_failure/);
  });

  it('keeps the engine\'s outcome, checked', () => {
    const tap = aiController.makeUsageTap({});
    tap.addChunk(chunk({ type: 'complete', completion: { stopReason: 'edits_failed', outcome: { kind: 'facts', requested: 2, done: 0, failedEdits: 3, reasonCode: 'block_locked' } } }));
    assert.deepEqual(tap.outcome(), { kind: 'facts', requested: 2, done: 0, failedEdits: 3, reasonCode: 'block_locked' });
    const junk = aiController.makeUsageTap({});
    junk.addChunk(chunk({ type: 'complete', completion: { stopReason: 'done', outcome: { kind: 'x' } } }));
    assert.equal(junk.outcome(), null);
  });
});

// QA R9 3 (N20, D4): the engine ends a command run whose edits landed and that
// then hit a provider error, or its repeated-failure breaker, like a
// truncation, so the editor applies the held edits.
describe('the kept-edits stops (QA R9 3)', () => {
  const aiController = require('../src/controllers/aiController');
  const clientPresenter = require('../src/services/clientPresenter');
  const { TRUNCATED_STOPS, KEPT_EDITS_STOPS } = require('../src/services/commandRunReply');
  const KEPT = ['api_error_after_edits', 'repeated_failure_after_edits'];
  const chunk = (o) => Buffer.from(`data: ${JSON.stringify(o)}\n\n`);

  it('are truncations, labelled as errors, and a system cut', () => {
    for (const stop of KEPT) {
      assert.equal(TRUNCATED_STOPS.has(stop), true, stop);
      assert.equal(KEPT_EDITS_STOPS.has(stop), true, stop);
      assert.equal(isErrorStop(stop), true, `${stop}: an error label (the number never reads it)`);
      assert.equal(aiController.generationOutcome({ stopReason: stop }), 'cut', stop);
    }
    assert.equal(KEPT_EDITS_STOPS.size, KEPT.length);
  });

  it('reach a runEndAck editor (not absorbed) and do not stop it; an older editor stops at them', () => {
    for (const code of KEPT) {
      const tap = aiController.makeUsageTap({ holdsEdits: true, absorbErrors: true });
      const out = tap.addChunk(chunk({ type: 'error', code, error: 'The AI service is temporarily unavailable. Please try again.' })).toString('utf8');
      assert.match(out, new RegExp(code), `${code} forwarded`);
      assert.equal(tap.snapshot().editorStopsAtError, false, `${code}: the editor applies the held edits`);
      assert.equal(tap.snapshot().stopReason, code);
      const old = aiController.makeUsageTap({ holdsEdits: true });
      old.addChunk(chunk({ type: 'error', code, error: 'raw' }));
      assert.equal(old.snapshot().editorStopsAtError, true, `${code}: an older editor stops at it`);
    }
    // A runEndAck editor is never told "nothing was applied" for them.
    const tap = aiController.makeUsageTap({ holdsEdits: true, absorbErrors: true });
    const shown = JSON.parse(tap.addChunk(chunk({ type: 'error', code: 'repeated_failure_after_edits', error: 'raw' })).toString('utf8').slice(6));
    assert.match(shown.error, /Edits already made are kept\./);
  });

  // S3 review: the stream's last line, when it has no newline, is worded at
  // flush() by the same rule as addChunk.
  it('an unterminated last line gets the same copy at flush', () => {
    const line = Buffer.from(`data: ${JSON.stringify({ type: 'error', code: 'repeated_failure_after_edits', error: 'raw' })}`);
    const tap = aiController.makeUsageTap({ holdsEdits: true, absorbErrors: true });
    assert.equal(tap.addChunk(line).length, 0, 'held until the stream ends');
    assert.match(JSON.parse(tap.flush().toString('utf8').slice(6)).error, /Edits already made are kept\./);
    const old = aiController.makeUsageTap({ holdsEdits: true });
    old.addChunk(line);
    assert.match(JSON.parse(old.flush().toString('utf8').slice(6)).error, /Nothing from this run was applied\./);
  });

  it('have plain copy for both editors', () => {
    for (const code of KEPT) {
      for (const holdsEdits of [false, true]) {
        const line = clientPresenter.presentEngineEvent({ type: 'error', code, error: 'raw engine text' }, { holdsEdits, log: () => {} }).error;
        assert.ok(line && !/\bref\b|reference/i.test(line), `${code}: a known line, not the generic one: ${line}`);
        assert.doesNotMatch(line, /[—;]/, `${code}: no em dash or semicolon`);
        assert.match(line, holdsEdits ? /Nothing from this run was applied\./ : /kept\./);
      }
    }
  });

  it('word the run as partial with the outcome\'s reason', () => {
    const api = runEnd.buildRunEnd({
      commandName: 'grammar', stopReason: 'api_error_after_edits', docWrites: 1, documentChanged: true,
      outcome: { kind: 'fixes', requested: 0, done: 1, failedEdits: 0, reasonCode: 'service_error' }, charge: { charged: 2 },
    });
    assert.equal(api.state, 'partial');
    assert.equal(api.text, 'Fix grammar: the AI made 1 edit. The AI service stopped responding. You were charged 2 credits. Try again in a minute.');
    const stuck = runEnd.buildRunEnd({
      commandName: 'facts', stopReason: 'repeated_failure_after_edits', docWrites: 1, documentChanged: true,
      outcome: { kind: 'facts', requested: 2, done: 1, failedEdits: 5, reasonCode: 'edit_failures' }, charge: { charged: 25 },
    });
    assert.equal(stuck.state, 'partial');
    assert.equal(stuck.text, "Add 2 statistics: 1 of 2 added. Its edits kept failing the command's checks. You were charged 25 credits. Run the command again to finish.");
  });
});

describe('POST /ai/run-outcome rebuilds and returns the stored message', () => {
  const aiController = require('../src/controllers/aiController');
  const threadService = require('../src/services/threadService');
  const Content = require('../src/models/Content');

  async function call(outcome, recorded, stored, meta) {
    const saved = [];
    const stub = (obj, key, fn) => { saved.push([obj, key, obj[key]]); obj[key] = fn; };
    let change = null;
    stub(Content, 'findByNumber', async () => ({ _id: 'c-1', workspaceId: 'w1', contentNumber: 1 }));
    stub(aiRunLedger, 'recordOutcome', async () => recorded);
    stub(threadService, 'updateRunEnd', async (_c, _r, fn) => {
      if (!stored) return null; // no row with a stored message: nothing changed
      change = fn(stored, 'humanize', meta);
      return change && change.runEnd ? runEnd.storedRunEnd(change.runEnd) : stored;
    });
    stub(threadService, 'markRunUnsaved', async () => { change = { legacy: true }; });
    const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    const req = { params: { workspaceNumber: '1', contentNumber: '1' }, workspace: { _id: 'w1' }, user: { userId: 'u1' }, body: { runId: 'run-0000-9', outcome } };
    try { await aiController.runOutcome(req, res); } finally { for (let i = saved.length - 1; i >= 0; i--) { const [o, k, v] = saved[i]; o[k] = v; } }
    return { res, change };
  }
  const stored = runEnd.storedRunEnd(runEnd.buildRunEnd({ commandName: 'humanize', docWrites: 1, documentChanged: true, closingSummary: 'Rewrote 1 of 1 passage.', charge: { charged: 25 } }));

  it('discarded: the run says it was not received, with its charge, and the row says the same', async () => {
    const { res, change } = await call('discarded', { ok: true, recorded: true, outcome: 'discarded', charged: 0, fee: 0, full: 25, reduced: true }, stored);
    assert.equal(res.body.runEnd.text, 'Changes discarded. You were not charged.');
    assert.equal(change.runState, 'not_applied');
    assert.equal(change.reverted, true);
  });

  it('applied: the edits are marked applied, the message keeps its charge', async () => {
    const { res, change } = await call('applied', { ok: true, recorded: true, outcome: 'applied', charged: 25, fee: 0, full: 25, reduced: false }, stored);
    assert.equal(change.runState, 'applied');
    assert.equal(res.body.runEnd.text, 'Rewrote 1 of 1 passage. You were charged 25 credits.');
  });

  // QA R9 4 (review): a run settled at stream end at B81's small fee says why
  // in its message; the editor's "applied" report must not rebuild that into a
  // bare "You were charged 2 credits." (the reload would differ from live).
  it('applied: a fee settled at stream end keeps its why', async () => {
    const b81 = runEnd.storedRunEnd(runEnd.buildRunEnd({
      commandName: 'external-link', docWrites: 1, documentChanged: true,
      outcome: { kind: 'links', requested: 2, done: 0, failedEdits: 0, reasonCode: 'no_more_sources' },
      charge: { charged: 2, full: 25, why: 'below_deliverable' },
    }));
    const live = runEnd.composeText(b81);
    assert.match(live, /It added no new links, so you were charged a small edit fee of 2 credits, not 25\./);
    const { res, change } = await call('applied', { ok: true, recorded: true, outcome: 'applied', charged: 2, fee: null, full: null, reduced: false }, b81);
    assert.deepEqual(change, { runState: 'applied', charged: 2 });
    assert.equal(res.body.runEnd.text, live);
  });

  it('a failed run the editor reports as discarded (nothing to apply) keeps its five-part message', async () => {
    const failed = runEnd.storedRunEnd(runEnd.buildRunEnd({
      commandName: 'facts', stopReason: 'edits_failed', refusedEdits: 3, refusalRule: 'fact_figure_not_on_page', charge: { charged: 0 },
      outcome: { kind: 'facts', requested: 2, done: 0, failedEdits: 3, reasonCode: 'fact_figure_not_on_page' },
    }));
    const { res, change } = await call('discarded', { ok: true, recorded: true, outcome: 'discarded', charged: 0, fee: null, full: null, reduced: false }, failed);
    assert.deepEqual(change, { runState: 'not_applied' });
    assert.equal(res.body.runEnd.text, "Add 2 statistics: 0 of 2 added. The figure wasn't on the page the AI read. You were not charged. Try asking for 1 statistic.");
  });

  // QA R9 final review regB-clean-run-discarded: /grammar on clean text ends
  // 'done' with nothing written (stored runState 'not_applied'). The editor
  // reports it discarded; its message must not become "Changes discarded."
  it('a clean run that wrote nothing, reported discarded, keeps its message', async () => {
    const clean = runEnd.storedRunEnd(runEnd.buildRunEnd({
      commandName: 'grammar', stopReason: 'done', docWrites: 0, charge: { charged: 0 },
      modelText: 'I found no grammar mistakes in the article.',
      outcome: { kind: 'fixes', requested: 0, done: 0, failedEdits: 0, reasonCode: '' },
    }));
    assert.equal(clean.state, 'done');
    const text = runEnd.composeText(clean);
    const { res, change } = await call('discarded', { ok: true, recorded: true, outcome: 'discarded', charged: 0, fee: null, full: null, reduced: false }, clean,
      { runState: 'not_applied', docWrites: 0 });
    assert.deepEqual(change, { runState: 'not_applied' });
    assert.equal(res.body.runEnd.text, text);
    assert.match(text, /^I found no grammar mistakes in the article\./);
  });

  it('save failed on a row with no stored message (an older editor): the legacy line, as before', async () => {
    const { change } = await call('save_failed', { ok: true, recorded: true, outcome: 'save_failed', charged: 2, fee: 2, full: 25, reduced: true }, undefined);
    assert.equal(change.legacy, true);
  });
});

describe('POST /ai/run-state', () => {
  const aiController = require('../src/controllers/aiController');
  const threadService = require('../src/services/threadService');
  const Content = require('../src/models/Content');

  function call(body, stubs = {}) {
    const saved = [];
    const stub = (obj, key, fn) => { saved.push([obj, key, obj[key]]); obj[key] = fn; };
    stub(Content, 'findByNumber', async () => ({ _id: 'c-1', workspaceId: 'w1', contentNumber: 1 }));
    for (const [k, fn] of Object.entries(stubs)) stub(threadService, k, fn);
    const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    const req = { params: { workspaceNumber: '1', contentNumber: '1' }, workspace: { _id: 'w1' }, user: { userId: 'u1' }, body };
    return aiController.runState(req, res).then(() => res).finally(() => {
      for (let i = saved.length - 1; i >= 0; i--) { const [o, k, v] = saved[i]; o[k] = v; }
    });
  }

  it('stores Undo for the run\'s author, refuses anyone else, checks its input', async () => {
    const seen = [];
    let res = await call({ runId: 'run-0000-1', state: 'undone' }, { setRunState: async (...a) => { seen.push(a); return 'ok'; } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { runState: 'undone' });
    assert.equal(seen[0][1], 'run-0000-1');
    assert.equal(seen[0][3].userId, 'u1');
    res = await call({ runId: 'run-0000-1', state: 'undone' }, { setRunState: async () => 'not_owner' });
    assert.equal(res.statusCode, 403);
    res = await call({ runId: 'run-0000-1', state: 'pending' });
    assert.equal(res.statusCode, 400);
    res = await call({ runId: 'x', state: 'undone' });
    assert.equal(res.statusCode, 400);
  });

  it('a version restore marks the runs after it', async () => {
    let since = null;
    const res = await call({ restoredFrom: '2026-11-28T10:00:00.000Z' }, { markRunsUndoneSince: async (_c, s) => { since = s; return ['r1']; } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { undone: ['r1'] });
    assert.equal(since.toISOString(), '2026-11-28T10:00:00.000Z');
    assert.equal((await call({ restoredFrom: 'not a date' })).statusCode, 400);
  });
});
