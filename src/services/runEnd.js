/**
 * QA R9 4 (N22, N23): the ONE last message of a slash-command run.
 *
 * A failed run's message was built twice from different inputs: live from the
 * engine's error event as the presenter re-worded it (plus a run_settled fee
 * note), and for a reload from the tap's counters (commandRunReply). The two
 * read differently ("…charged a small edit fee of 2 credits" live, "…before
 * its edits were applied. Nothing was changed." after a reload), a 2-credit
 * fee was sometimes never named, and neither line said how much of the job
 * landed or why the rest did not.
 *
 * Now the server builds the message once, after settlement, sends it as the
 * `run_end` SSE event and stores the same text on the run's thread row, with
 * its parts (meta.runEnd) and the applied, undone or failed state
 * (meta.runState). Later changes (the editor's outcome report, an Undo, a held
 * charge that settles on its timer) rebuild it from the stored parts.
 *
 * Format of a run that did not fully succeed (owner's spec, item 4):
 *   "<asked>: <result with counts>. <reason> <charge> <next step>"
 *   "Add 2 statistics: 1 of 2 added. The figure wasn't on the page the AI
 *    read. You were charged 25 credits. Try asking for 1 statistic."
 * A run that did what it was asked, and a partial run whose engine wrote its
 * own closing line ("Rewrote 1 of 1 passage…", "Added 3 questions…"), keeps
 * that line verbatim and adds the charge (N18/B94, N10).
 *
 * Gated on the request's `runEndAck: true` (SPEC-R9 G5): an older editor keeps
 * today's lines. Used for command runs only: a typed run's row is the model's
 * reported speech (p9 Y5) and an answer is not a run that failed.
 *
 * Pure: no I/O. Copy rules: plain short sentences, no em dashes, no semicolons.
 */

const {
  refusalReasonText, withoutEngineVocabulary, claimsEdits, TRUNCATED_STOPS, isRefusalStop,
  articleUsedSentence, settledFeeNote, COMMAND_DONE_LINE, NO_CHANGES_LINE, STOPPED_LINE,
  SAVE_FAILED_LEAD, QUESTION_TIMEOUT_STOP, PLAN_TIMEOUT_STOP,
} = require('./commandRunReply');
const { isErrorStop } = require('./billing/computeSettlement');

/** meta.runEnd.state */
const RUN_END_STATES = ['done', 'partial', 'failed', 'stopped', 'not_applied'];
/** meta.runState: what became of the run's edits in the article. */
const RUN_STATES = ['pending', 'applied', 'undone', 'partly_undone', 'not_applied'];

const OUTCOME_KINDS = new Set(['facts', 'links', 'questions', 'paragraphs', 'fixes', 'passages', 'sentences', 'edits']);
const CODE_RE = /^[a-z_]{1,40}$/;
const SCOPE_STOPS = new Set(['scope_not_found', 'scope_ambiguous', 'scope_lost']);

/** The writer's next step after a save conflict. TWIN: the frontend's SAVE_FAILED_NEXT (runOutcome.ts). */
const SAVE_FAILED_NEXT = "Choose in the bar above the article: Keep mine saves this tab with the AI's edits, Load latest drops them.";
const DISCARDED_LINE = 'Changes discarded.';

function intIn(v, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(lo, Math.min(hi, Math.floor(n)));
}

/**
 * The engine's completion.outcome, checked (it is stored and echoed): a known
 * kind, bounded counts and a code of lower-case letters. null when absent or
 * unusable (an older engine).
 */
function sanitizeOutcome(raw) {
  if (!raw || typeof raw !== 'object' || !OUTCOME_KINDS.has(raw.kind)) return null;
  return {
    kind: raw.kind,
    requested: intIn(raw.requested, 0, 100) || 0,
    done: intIn(raw.done, 0, 1000) || 0,
    failedEdits: intIn(raw.failedEdits, 0, 1000) || 0,
    reasonCode: typeof raw.reasonCode === 'string' && CODE_RE.test(raw.reasonCode) ? raw.reasonCode : '',
  };
}

function plural(n, one, many = `${one}s`) {
  return n === 1 ? one : many;
}

/** The kind of a command's unit when an older engine sent no outcome. */
const COMMAND_KIND = {
  facts: 'facts', 'external-link': 'links', faq: 'questions', research: 'paragraphs',
  grammar: 'fixes', humanize: 'passages', 'writer-tone': 'passages', readability: 'sentences',
};

/** What was asked, in short. n = the count the instruction states (0 = none). */
function askedLine(commandName, n) {
  switch (commandName) {
    case 'facts': return n ? `Add ${n} ${plural(n, 'statistic')}` : 'Add statistics';
    case 'external-link': return n ? `Add ${n} ${plural(n, 'link')}` : 'Add links';
    case 'faq': return n ? `Add ${n} FAQ ${plural(n, 'question')}` : 'Add FAQ questions';
    case 'research': return n ? `Add ${n} ${plural(n, 'paragraph')}` : 'Fill content gaps';
    case 'grammar': return 'Fix grammar';
    case 'humanize': return 'Rewrite to sound natural';
    case 'readability': return 'Make sentences easier to read';
    // Brand Voice QA (Dec 2026): the command's label is "Match brand voice" now.
    case 'writer-tone': return 'Match your brand voice';
    case 'auto-optimize': return 'Optimize the article';
    case 'title': return 'Rewrite the title';
    case 'alt-text': return 'Write alt text';
    case 'image': return 'Add images';
    default: {
      const name = typeof commandName === 'string' ? commandName.replace(/[^a-z0-9-]/gi, '').slice(0, 40) : '';
      return name ? `Run /${name}` : 'Run the command';
    }
  }
}

const RESULT_VERB = {
  facts: 'added', links: 'added', questions: 'added', paragraphs: 'added',
  fixes: 'fixed', passages: 'rewritten', sentences: 'shortened', edits: 'made',
};

/** What happened, with counts. */
function resultLine(kind, requested, done, changed, writes) {
  if (requested > 0) return `${Math.min(done, 999)} of ${requested} ${RESULT_VERB[kind] || 'made'}.`;
  if (changed) {
    const n = Math.max(1, done || writes || 1);
    return `The AI made ${n} ${plural(n, 'edit')}.`;
  }
  return 'Nothing was changed.';
}

/** Reasons that are not a refusal rule (the engine's outcome codes). */
const REASON_TEXT = {
  edit_failures: "Its edits kept failing the command's checks.",
  turn_limit: 'It ran out of steps before it finished.',
  no_more_sources: "The pages it read didn't support more.",
  unfinished: 'It stopped before it finished.',
  service_error: 'The AI service stopped responding.',
};

/** The reason in plain words: the outcome code, else a refusal rule. */
function reasonLine(code) {
  if (!code) return '';
  if (Object.prototype.hasOwnProperty.call(REASON_TEXT, code)) return REASON_TEXT[code];
  return refusalReasonText(code) || REASON_TEXT.edit_failures;
}

const FACT_CODES = /^(?:fact_|not_cited$|link_not_read$|no_more_sources$)/;
const LINK_CODES = /^(?:anchor_|not_full_url$|link_|not_link_only$|invented_link$|no_more_sources$)/;

/** One next step, by the reason. */
function nextLine({ code, kind, requested, partial, interrupted = false }) {
  if (code === 'service_error' || code === 'policy_unknown') return 'Try again in a minute.';
  // QA R9 4 (review): a run cut short before the engine said how it ended.
  if (interrupted && code === 'unfinished') return partial ? 'Run the command again to finish.' : 'Run the command again.';
  if (code === 'turn_limit') return 'Run the command again to continue.';
  if (kind === 'facts' && FACT_CODES.test(code || '')) return requested > 1 ? 'Try asking for 1 statistic.' : 'Try naming a section.';
  if (kind === 'links' && LINK_CODES.test(code || '')) return 'Try naming the words to link.';
  if (code === 'scope_outside') return 'Try again, or pick the part in “Apply to”.';
  // Brand Voice round 3: "/writer-tone: 'the AI made 1 edit… Run the command
  // again to finish', when it had finished." A partial run whose reason is a
  // rule the command keeps to (one of its edits was refused by design) is not
  // finished by running it again: the rule says why, and nothing more is
  // suggested. Short counts, failing edits and cut-off runs still are.
  // Round 3 trace (Writer-tone-D2): an edit that missed its text (not found,
  // found twice, sent unreadably) is a failure, not a rule: running it again
  // can finish it.
  // Round 2 trace: a code with no reason sentence of its own (no_change,
  // truncated_rewrite, ...) is not a rule either.
  if (partial) return !code || RETRYABLE_PARTIAL_CODES.has(code) || !refusalReasonText(code) ? 'Run the command again to finish.' : '';
  return 'Try naming a section.';
}

const RETRYABLE_PARTIAL_CODES = new Set(['edit_failures', 'unfinished', 'not_found', 'ambiguous', 'block_not_found', 'invalid_input']);

/**
 * Brand Voice QA (D4): why a /writer-tone run that changed formatting only was
 * free (computeSettlement rule 2d). Two short sentences; with an article used,
 * the second names credits only (Y1: never "not charged" over a used article).
 */
const NO_WORD_CHANGE_LINE = 'It changed only formatting, not words. You were not charged.';
const NO_WORD_CHANGE_USED_LINE = 'It changed only formatting, not words. No credits were charged.';

/**
 * ce10 B-fee: a 25-credit command or a draft that wrote and then hit its
 * turn, edit or iteration limit pays the small fee, not its price. TWIN: the
 * editor's unfinishedFeeLine (runOutcome.ts), same words.
 */
function unfinishedFeeLine(charged, full) {
  const n = Math.floor(Number(charged) || 0);
  const f = Math.floor(Number(full) || 0);
  const credits = `${n} ${plural(n, 'credit')}`;
  return f > n
    ? `You were charged a small fee of ${credits}, not ${f}, because the run could not finish.`
    : `You were charged a small fee of ${credits}, because the run could not finish.`;
}

/**
 * The charge, in one sentence. charge = {charged, full, why, articleUsed}
 *   charged  credits the run costs (null: not known, nothing is said)
 *   why      'below_deliverable' | 'daily_limit_fee' | 'save_landed_fee' |
 *            'reverted' | 'no_word_change' | 'unfinished_fee' (ce10 B-fee) |
 *            '' (the price, or 0)
 */
function chargeLine({ charged, full, why, articleUsed } = {}, commandName) {
  const used = articleUsedSentence(articleUsed);
  const n = typeof charged === 'number' && Number.isFinite(charged) && charged >= 0 ? Math.floor(charged) : null;
  if (n === null) return used;
  if (n === 0 && why === 'no_word_change') return used ? `${NO_WORD_CHANGE_USED_LINE} ${used}` : NO_WORD_CHANGE_LINE;
  if (n === 0) return used || 'You were not charged.';
  const credits = `${n} ${plural(n, 'credit')}`;
  let line;
  if (why === 'below_deliverable') {
    line = settledFeeNote({ charged: n, full }, commandName) || `You were charged ${credits}.`;
  } else if (why === 'daily_limit_fee') {
    line = `You were charged a small fee of ${credits}. Runs you stop or discard are free a few times a day, and today's free ones are used up.`;
  } else if (why === 'save_landed_fee') {
    line = `You were charged a small fee of ${credits}, because this run's edits were already saved to the article.`;
  } else if (why === 'reverted') {
    line = `You were charged a small fee of ${credits} for a run you stopped and reverted.`;
  } else if (why === 'unfinished_fee') {
    // ce10 B-fee: the run hit its limit before it finished (computeSettlement 2e).
    line = unfinishedFeeLine(n, full);
  } else {
    line = `You were charged ${credits}.`;
  }
  return used ? `${line} ${used}` : line;
}

function lowerFirst(s) {
  return s ? s[0].toLowerCase() + s.slice(1) : s;
}

/** The message from its parts. */
function composeText({ asked, result, reason, charge, next } = {}) {
  const lead = asked && result ? `${asked}: ${lowerFirst(result)}` : (result || asked || '');
  return [lead, reason, charge, next].filter((p) => typeof p === 'string' && p.trim()).join(' ').trim();
}

/** "Nothing was changed and you were not charged." already says the charge. */
function saysCharge(text) {
  return /\b(?:not charged|charged \d)/i.test(text || '');
}

function cleanSummary(s) {
  const t = withoutEngineVocabulary(typeof s === 'string' ? s : '').trim();
  return t === NO_CHANGES_LINE ? '' : t.slice(0, 4000);
}

function finish(state, parts, extra = {}) {
  const p = {
    asked: parts.asked || '', result: parts.result || '', reason: parts.reason || '',
    charge: parts.charge || '', next: parts.next || '',
  };
  return { state, ...p, text: composeText(p), ...extra };
}

/**
 * The run's last message.
 * @param {object} r
 * @param {string}  r.commandName
 * @param {object|null} r.outcome         sanitizeOutcome(completion.outcome)
 * @param {string}  r.stopReason
 * @param {number}  r.docWrites           server-observed document writes
 * @param {boolean|null} r.documentChanged the engine's net verdict
 * @param {string}  r.refusalRule
 * @param {number}  r.refusedEdits
 * @param {string}  r.closingSummary      the engine's own closing line
 * @param {string}  r.modelText           the model's text (only for a clean run that changed nothing)
 * @param {boolean} r.stopped             the writer stopped it (its held edits were not applied)
 * @param {boolean} r.interrupted         the run was cut short before the engine said how it
 *                                        ended (a server-side abort, a stream with no `complete`)
 * @param {object}  r.charge              chargeLine's argument
 * @returns {{state, asked, result, reason, charge, next, text, stopReason}}
 */
function buildRunEnd(r = {}) {
  const outcome = r.outcome || null;
  const stop = typeof r.stopReason === 'string' ? r.stopReason : '';
  const command = r.commandName || '';
  const charge = chargeLine(r.charge, command);
  const extra = { stopReason: CODE_RE.test(stop) ? stop : '' };
  if (r.stopped) return finish('stopped', { result: STOPPED_LINE, charge }, extra);

  const writes = Math.max(0, Math.floor(Number(r.docWrites) || 0));
  const changed = writes > 0 && r.documentChanged !== false;
  const summary = cleanSummary(r.closingSummary);
  const kind = outcome ? outcome.kind : (COMMAND_KIND[command] || 'edits');
  const requested = outcome ? outcome.requested : 0;
  const done = outcome ? outcome.done : (changed ? writes : 0);
  const asked = askedLine(command, requested);

  // A free stop on the part of the article the writer named or picked: the
  // engine's line lists the headings and already says it was free.
  const code0 = outcome && outcome.reasonCode;
  if (SCOPE_STOPS.has(stop) || code0 === 'scope_unclear' || (code0 && SCOPE_STOPS.has(code0))) {
    const line = summary || `${asked}: nothing was changed.`;
    return finish('failed', { result: line, charge: saysCharge(line) ? '' : charge }, extra);
  }

  const refusalStop = isRefusalStop(stop) || stop === 'repeated_tool_failure';
  const truncated = TRUNCATED_STOPS.has(stop);
  const errored = !refusalStop && !truncated && isErrorStop(stop) && stop !== 'busy';
  const unanswered = stop === QUESTION_TIMEOUT_STOP || stop === PLAN_TIMEOUT_STOP;
  const refused = (Number(r.refusedEdits) || 0) > 0 || (outcome ? outcome.failedEdits > 0 : false);
  const rule = typeof r.refusalRule === 'string' && CODE_RE.test(r.refusalRule) ? r.refusalRule : '';
  // QA R9 4 (review): cut short with no ending from the engine. Never "Command
  // complete" (the editor no longer adds "The run ended before completing").
  const interrupted = r.interrupted === true && !refusalStop && !truncated && !errored && !unanswered;
  let code = (outcome && outcome.reasonCode) || '';
  if (!code) {
    if (refusalStop) code = rule || 'edit_failures';
    else if (truncated) code = 'turn_limit';
    else if (errored) code = 'service_error';
    else if (!changed && refused) code = rule || 'edit_failures';
    else if (interrupted) code = 'unfinished';
  }
  const short = requested > 0 && done < requested;

  if (changed) {
    const partial = refusalStop || truncated || errored || unanswered || short || !!code;
    if (!partial) {
      return finish('done', { result: summary || `${COMMAND_DONE_LINE} The AI made ${writes} ${plural(writes, 'edit')}.`, charge }, extra);
    }
    const reason = unanswered ? '' : reasonLine(code);
    if (summary) {
      // The engine's own line (N18/B94: "Rewrote 3 of 5 passages… Run the
      // command again to continue with the rest."), the reason when the line
      // does not give one, and the charge.
      const next = /\bagain\b/i.test(summary) || unanswered ? '' : nextLine({ code, kind, requested, partial: true, interrupted });
      return finish('partial', { result: summary, reason, charge, next }, extra);
    }
    return finish('partial', {
      asked, result: resultLine(kind, requested, done, true, writes), reason, charge,
      next: nextLine({ code, kind, requested, partial: true, interrupted }),
    }, extra);
  }

  // Nothing reached the article.
  if (unanswered) {
    const lead = stop === QUESTION_TIMEOUT_STOP
      ? 'The command stopped because its question got no answer. Nothing was changed.'
      : 'The command stopped because its plan got no answer. Nothing was changed.';
    return finish('failed', { result: lead, charge }, extra);
  }
  const failed = refusalStop || truncated || errored || refused || short || !!code;
  if (!failed) {
    // A clean run that found nothing to change (/grammar on clean text): its
    // own words, never a claim of an edit.
    const t = withoutEngineVocabulary(typeof r.modelText === 'string' ? r.modelText : '').trim();
    const said = summary || (t && !/^\(run summary:/.test(t) && !claimsEdits(t) ? t.slice(0, 2000) : NO_CHANGES_LINE);
    return finish('done', { result: said, charge }, extra);
  }
  if (summary && !refusalStop && !errored) {
    // /readability's "Nothing was changed. 2 sentences … stay as written."
    return finish('failed', { result: summary, reason: reasonLine(code), charge, next: nextLine({ code, kind, requested, partial: false, interrupted }) }, extra);
  }
  return finish('failed', {
    asked, result: resultLine(kind, requested, 0, false, 0), reason: reasonLine(code), charge,
    next: nextLine({ code, kind, requested, partial: false, interrupted }),
  }, extra);
}

/**
 * The run's state in the article as the run ends: its edits are on their way
 * to the editor ('pending', until the editor reports them applied), or there
 * is nothing to apply.
 */
function initialRunState(changed) {
  return changed ? 'pending' : 'not_applied';
}

/** The stored message with a new charge (a held run settled later). */
function withCharge(prev, charge, commandName) {
  if (!prev || typeof prev !== 'object') return null;
  const parts = { asked: prev.asked, result: prev.result, reason: prev.reason, charge: chargeLine(charge, commandName), next: prev.next };
  if (saysCharge(parts.result)) parts.charge = '';
  return { ...prev, ...parts, text: composeText(parts) };
}

/**
 * The stored message of a run the writer did not receive: they discarded it,
 * stopped it, or its save failed. What it cost replaces the price.
 */
function notAppliedRunEnd(prev, outcome, charge, commandName) {
  const lead = outcome === 'save_failed' ? SAVE_FAILED_LEAD : outcome === 'stopped' ? STOPPED_LINE : DISCARDED_LINE;
  const parts = {
    asked: '', result: lead, reason: '', charge: chargeLine(charge, commandName),
    next: outcome === 'save_failed' ? SAVE_FAILED_NEXT : '',
  };
  return { ...(prev && typeof prev === 'object' ? prev : {}), state: 'not_applied', ...parts, text: composeText(parts) };
}

/** The stored shape (meta.runEnd): the parts and the state, bounded. */
function storedRunEnd(runEnd) {
  if (!runEnd || !RUN_END_STATES.includes(runEnd.state)) return undefined;
  const clip = (s, n) => (typeof s === 'string' ? s.slice(0, n) : '');
  return {
    state: runEnd.state,
    asked: clip(runEnd.asked, 200), result: clip(runEnd.result, 4000), reason: clip(runEnd.reason, 600),
    charge: clip(runEnd.charge, 600), next: clip(runEnd.next, 300),
    stopReason: CODE_RE.test(runEnd.stopReason || '') ? runEnd.stopReason : '',
  };
}

/** The `run_end` SSE event. */
function runEndEvent(runEnd, { runId, charged, held, ifApplied, runState } = {}) {
  return {
    type: 'run_end',
    runId: runId || '',
    state: runEnd.state,
    text: runEnd.text,
    parts: { asked: runEnd.asked, result: runEnd.result, reason: runEnd.reason, charge: runEnd.charge, next: runEnd.next },
    stopReason: runEnd.stopReason || '',
    runState: runState || null,
    charged: typeof charged === 'number' ? charged : null,
    held: !!held,
    ifApplied: typeof ifApplied === 'number' ? ifApplied : null,
    ifNotReceived: held ? 0 : null,
  };
}

module.exports = {
  buildRunEnd, sanitizeOutcome, chargeLine, unfinishedFeeLine, composeText, withCharge, notAppliedRunEnd,
  storedRunEnd, runEndEvent, initialRunState, askedLine, reasonLine, nextLine,
  RUN_END_STATES, RUN_STATES, SAVE_FAILED_NEXT, DISCARDED_LINE, REASON_TEXT,
};
