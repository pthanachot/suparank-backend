/**
 * computeSettlement — the ONE rule for what a finished chat turn or agent run
 * keeps out of its credit reservation (QA Nov 2026: B04, B38, B42).
 *
 * Product decision (owner): a run that writes NOTHING to the document charges
 * 0 credits. That holds for every billing class, for chat and agent alike, and
 * whether the run ended cleanly or on an engine error. Before this, a chat that
 * only answered a question still cost 1-2 credits, an Auto-write that only
 * talked still cost the inlineAction floor, and an engine error mid-run was
 * billed as if the run had succeeded.
 *
 * Pure: no I/O, no clock. The controllers feed it what the usage tap observed
 * on the SSE stream and hand the result to creditService.settle (or refund when
 * it is 0). settle/refund own the ledger, the pool order, the usage counters
 * and the idempotency (both atomically claim the pending group, so a second
 * call is a no-op) — this function only decides the number.
 *
 * "Wrote" is the tap's docWrites > 0, i.e. at least one `document_diff` event.
 * The engine emits document_diff ONLY when a mutating tool actually changed the
 * document (streaming_executor compares content before/after). A write refused
 * by a guard never reaches that point: input validation, permission/mode
 * denials and tool errors return a tool_result with no diff, and a tool that
 * ran but changed nothing emits document_update, which the tap ignores. So a
 * run whose only "write" was refused counts as not written.
 *
 * Rules, in order:
 *   1. nothing reserved                 → 0
 *   2. nothing written                  → 0  (any class, errored or not)
 *   3. chat                             → aiChatMessage priced on the LARGEST
 *                                         single-turn input tokens (not the sum
 *                                         over the loop: every turn re-sends the
 *                                         prompt, tools and document, so the sum
 *                                         crossed the 8K line on almost every
 *                                         chat and made it cost 2)
 *   4. agent imageGenerate              → run base + images actually produced
 *   2b. net change reported as none     → 0  (QA B81: the engine's own
 *                                         before/after comparison says the edits
 *                                         cancelled out; only when it says so
 *                                         explicitly, `documentChanged === false`)
 *   2c. agent, not received             → 0  (QA R9 4, SPEC-R9 G2: the server
 *                                         saw the edits never reach the article,
 *                                         such as a held command that ended on
 *                                         an error the editor stops at. Images
 *                                         bought keep rule 4.)
 *   2d. agent, no word changed          → 0  (Brand Voice QA D4: a /writer-tone
 *                                         run whose applied edits changed only
 *                                         formatting, agentBilling
 *                                         .commandWordsChanged; only when it
 *                                         says so, `wordsChanged === false`)
 *   2e. could not finish                → 0  (ce10 Major 5, owner rule: a run that
 *                                         wrote, then ended on a ceiling
 *                                         (max_turns, max_edits, ...), on edits
 *                                         that kept failing or being refused, or
 *                                         on an engine error. Not when the
 *                                         command's outcome says it delivered all
 *                                         it was asked. Images keep rule 4.)
 *                                         ce10 B-fee narrows it: a fullDocPass
 *                                         command or an articleGenerate run that
 *                                         hit max_turns, max_edits or
 *                                         max_iterations pays the small fee (one
 *                                         plain chat edit, unfinishedFee),
 *                                         clamped to its price. Typed runs, chat,
 *                                         2-credit commands and every engine or
 *                                         provider error stay at 0.
 *   5. agent, explicitly reverted     → inlineAction (anti-abuse: the streamed
 *                                         article could otherwise be kept free)
 *   5b. agent, deliverable reported 0   → inlineAction (QA B54: the command
 *                                         changed something but produced none of
 *                                         what it is for; only when a count is
 *                                         given, a missing one changes nothing)
 *   6. agent otherwise                  → the reservation (flat per class)
 * An errored run that wrote is free by rule 2e (ce10: it could not finish),
 * except an image run (rule 4) and a command that delivered all it was asked.
 * A big run cut by a limit pays the small fee (2e, B-fee).
 * The result is always clamped to [0, reserved] — settle can only refund.
 */

const { resolveCredits, agentRunCredits } = require('../../config/creditRules');
const { CHAT_RESERVE_TOKENS } = require('../../config/creditCosts');

// Stop reasons that are the run ending on its own terms (or on a ceiling the
// UI already explains). Anything else that arrives as a stopReason is an
// engine error code captured from an `error` event (api_error, token_budget,
// output_limit, busy, ...). Informational only: it labels the result, it never
// changes the number.
const CLEAN_STOPS = new Set([
  '', 'done', 'nudges_exhausted', 'stale', 'cancelled',
  'max_turns', 'max_edits', 'max_iterations', 'edits_no_effect',
  // A slash command ended because its edits kept being refused by the
  // command's edit rules (engine StopEditsRefused). Not an engine error.
  'edits_refused',
  // QA R9 (G3): the run stopped after its edits failed 3 times in a row
  // (engine StopEditsFailed). The next two are a scope the instruction names
  // that is not in the article, or is in it twice (item 5): a free stop
  // before any search. Labels only, as above.
  'edits_failed', 'scope_not_found', 'scope_ambiguous',
  // QA R9 5: the part picked in the editor no longer fits the article the
  // engine was given (engine StopScopeLost). A free stop before any model call.
  'scope_lost',
  // QA B75: a question the model did not answer after the one retry (engine
  // StopNoAnswer). The run ended on its own terms and wrote nothing (0 credits).
  'no_answer',
  // QA B112: the writer did not answer the AI's question in time (engine
  // StopClarifyTimeout). The run stops there; one that wrote nothing is free.
  'clarify_timeout',
  // QA R5 review (S4): the writer did not confirm the AI's plan in time
  // (engine StopPlanTimeout). Same rule: nothing written, nothing charged.
  'plan_timeout',
  // QA R5 follow-up (E11): the other endings the engine's `complete` carries.
  // Without them every finished draft settled as "reserved_errored" (the
  // number was right), which made that label useless to watch after a
  // deploy. A finished draft (strategy_execute writing_complete), a finished
  // planned run (strategy_agent all_steps_done), a sequential run without a
  // command whitelist that reached its score (strategy_sequential
  // target_score_reached), the writer's Stop (strategy_agent user_stopped),
  // execute mode with no outline (no_plan), and the two plan-mode endings
  // (strategy_plan plan_proposed, plan_needs_review). Label only: the number
  // never reads the stop reason, and none of these ends a slash command (the
  // only runs whose settlement can be held), so no hold decision changes.
  'writing_complete', 'all_steps_done', 'target_score_reached', 'user_stopped',
  'no_plan', 'plan_proposed', 'plan_needs_review',
]);

function finiteNonNeg(n) {
  const x = Number(n);
  return Number.isFinite(x) ? Math.max(0, x) : 0;
}

function isErrorStop(stopReason) {
  return typeof stopReason === 'string' && !CLEAN_STOPS.has(stopReason);
}

// ce10 Major 5: clean endings that still mean the run could not finish what it
// was asked (a ceiling cut it off, or its edits kept failing or being refused).
// Every engine error stop (isErrorStop) counts too, except 'busy', which is a
// bounce before the run started.
const UNFINISHED_CLEAN_STOPS = new Set([
  'max_turns', 'max_edits', 'max_iterations', 'edits_no_effect', 'edits_refused', 'edits_failed',
]);

/**
 * The engine's sanitized command outcome ({kind, requested, done, ...}, runEnd
 * sanitizeOutcome) says every asked unit landed. null when it cannot tell.
 */
function deliveredInFullOf(outcome) {
  if (!outcome || typeof outcome !== 'object') return null;
  const requested = Number(outcome.requested) || 0;
  const done = Number(outcome.done) || 0;
  return requested > 0 && done >= requested && !(Number(outcome.failedEdits) > 0) ? true : null;
}

/** The run ended before it finished (ce10 Major 5). */
function couldNotFinish(stopReason) {
  if (typeof stopReason !== 'string' || !stopReason) return false;
  if (UNFINISHED_CLEAN_STOPS.has(stopReason)) return true;
  return isErrorStop(stopReason) && stopReason !== 'busy';
}

// ce10 B-fee (lead decision): the run's turn, edit or iteration budget ran out.
// Not an engine or provider error, and not edits that kept failing.
const LIMIT_STOPS = new Set(['max_turns', 'max_edits', 'max_iterations']);

// ce10 B-fee: the billing classes that pay the small fee, not 0, when they
// wrote and then hit a limit: the 25-credit slash commands and the Auto-write
// or draft run (articleGenerate, also an unknown command's default). A typed
// run (inlineAction), a 2-credit command, a chat turn and an image run never do.
const LIMIT_FEE_CLASSES = new Set(['fullDocPass', 'articleGenerate']);

/**
 * The small fee a big run pays when it wrote and then hit a limit (ce10 B-fee):
 * the price of one plain chat edit, as tier-info publishes it (aiChatMessage at
 * CHAT_RESERVE_TOKENS). The caller clamps it to the run's own price.
 */
function unfinishedFee(tier) {
  return resolveCredits('aiChatMessage', { tier, tokens: CHAT_RESERVE_TOKENS });
}

/** ce10 B-fee: this run settles at the small fee rather than 0 (rule 2e). */
function paysUnfinishedFee({ kind, billingClass, stopReason }) {
  return kind === 'agent' && LIMIT_FEE_CLASSES.has(billingClass) && LIMIT_STOPS.has(stopReason);
}

/**
 * ce10 integration (lead decision): a draft run (articleGenerate) that ends
 * 'stale' stopped making progress with sections still open ("Writing stopped
 * early"). A finished draft ends writing_complete or all_steps_done, never
 * stale. It is the same case as a draft cut at the turn limit, so it pays the
 * same small fee instead of its full price. Typed runs and commands that end
 * stale keep their rule (stale is not a could-not-finish ending for them).
 */
function staleDraft({ kind, billingClass, stopReason }) {
  return kind === 'agent' && billingClass === 'articleGenerate' && stopReason === 'stale';
}

/**
 * @param {object} p
 * @param {'chat'|'agent'} p.kind
 * @param {string} [p.billingClass]  agent billing class (classifyAgentRun)
 * @param {number} p.reserved        credits the pre-deduct reserved
 * @param {string} [p.stopReason]    the tap's stopReason
 * @param {boolean} p.wrote          at least one applied document change
 * @param {number} [p.tokens]        chat: largest single-turn input tokens
 * @param {number} [p.images]        agent: images actually generated
 * @param {boolean} [p.reverted]     agent: explicit stop-and-revert
 * @param {boolean} [p.notReceived]  agent: the server saw the edits never reach the article (QA R9 4)
 * @param {string} [p.tier]          org tier (Free Option B pricing)
 * @param {boolean|null} [p.documentChanged]  engine net verdict; only `false` matters
 * @param {number|null} [p.deliverable]  units of the command's deliverable; only `0` matters
 * @param {boolean|null} [p.wordsChanged]  agent: a words-priced command changed a word; only `false` matters
 * @param {boolean|null} [p.deliveredInFull]  agent: the engine's outcome says every asked unit was
 *                                     delivered; only `true` matters (rule 2e does not apply then)
 * @returns {{credits: number, reason: string, errored: boolean}}
 */
function computeSettlement({
  kind, billingClass, reserved, stopReason = '', wrote, tokens = 0, images = 0, reverted = false, tier,
  documentChanged = null, deliverable = null, notReceived = false, wordsChanged = null,
  deliveredInFull = null,
} = {}) {
  const cap = finiteNonNeg(reserved);
  const errored = isErrorStop(stopReason);
  if (cap <= 0) return { credits: 0, reason: 'nothing_reserved', errored };
  if (!wrote) return { credits: 0, reason: 'no_write', errored };
  // QA R9 4 (G2): nothing reached the article, as the server saw it, so the run
  // is free and its line says so. It used to settle at the small edit fee here
  // (rule 5), which a 2-credit command took in full and never named (N23).
  if (notReceived && kind === 'agent' && billingClass !== 'imageGenerate' && !(finiteNonNeg(images) > 0)) {
    return { credits: 0, reason: 'not_received', errored };
  }
  // Images are bought per image and embedded after the engine's verdict, so an
  // image run is never judged by it.
  if (documentChanged === false && billingClass !== 'imageGenerate' && !(finiteNonNeg(images) > 0)) {
    return { credits: 0, reason: 'no_net_change', errored };
  }
  // Brand Voice QA D4: the command changed formatting only (rule 2d).
  if (wordsChanged === false && kind === 'agent' && billingClass !== 'imageGenerate' && !(finiteNonNeg(images) > 0)) {
    return { credits: 0, reason: 'no_word_change', errored };
  }
  // ce10 Major 5 (owner rule: never charge for a run that could not finish,
  // rule 2e): a chat or agent run that wrote and then ended on a turn or edit
  // ceiling, on its edits failing or being refused, or on an engine error, is
  // free. The agency test was charged 2 credits for an audit "Fix with AI" that
  // said "could not finish", and for chat edits that stopped part-way. Images
  // bought keep rule 4 (they are paid per image and were delivered).
  // A command whose outcome says it delivered every unit it was asked for
  // (outcome.done >= outcome.requested > 0) did finish its job, whatever
  // ended the loop after that: it keeps its price (deliveredInFull).
  // ce10 B-fee (lead decision, narrows 2e): a 25-credit command or an
  // Auto-write/draft run that wrote and then ran out of turns, edits or
  // iterations pays the small fee (one plain chat edit), never more than its
  // own price. Typed runs, chat turns and 2-credit commands stay at 0, and an
  // engine or provider error is 0 for every run.
  if (couldNotFinish(stopReason) && deliveredInFull !== true && billingClass !== 'imageGenerate' && !(finiteNonNeg(images) > 0)) {
    if (paysUnfinishedFee({ kind, billingClass, stopReason })) {
      return { credits: Math.min(finiteNonNeg(unfinishedFee(tier)), cap), reason: 'unfinished_fee', errored };
    }
    return { credits: 0, reason: errored ? 'unfinished_errored' : 'unfinished', errored };
  }
  if (staleDraft({ kind, billingClass, stopReason }) && !reverted && !(finiteNonNeg(images) > 0)) {
    return { credits: Math.min(finiteNonNeg(unfinishedFee(tier)), cap), reason: 'unfinished_fee', errored };
  }

  let credits;
  let reason;
  if (kind === 'chat') {
    credits = resolveCredits('aiChatMessage', { tier, tokens: finiteNonNeg(tokens) });
    reason = 'chat';
  } else if (billingClass === 'imageGenerate') {
    credits = agentRunCredits('imageGenerate', { tier, images: finiteNonNeg(images) });
    reason = 'images';
  } else if (reverted) {
    credits = resolveCredits('inlineAction', { tier });
    reason = 'reverted';
  } else if (deliverable === 0) {
    credits = resolveCredits('inlineAction', { tier });
    reason = 'below_deliverable';
  } else {
    credits = cap;
    reason = 'reserved';
  }
  return {
    credits: Math.min(finiteNonNeg(credits), cap),
    reason: errored ? `${reason}_errored` : reason,
    errored,
  };
}

module.exports = {
  computeSettlement, isErrorStop, couldNotFinish, deliveredInFullOf, unfinishedFee, paysUnfinishedFee,
  CLEAN_STOPS, UNFINISHED_CLEAN_STOPS, LIMIT_STOPS, LIMIT_FEE_CLASSES, staleDraft,
};
