/**
 * The assistant row STORED for an AI run, and how stored rows are presented.
 *
 * TWIN of the frontend's commandNoWriteReply / commandEditReply / claimsEdits
 * in suparank/components/editor/layout/EditorChatBar.tsx, the refusal reasons
 * in layout/refusalReason.ts and withoutEngineVocabulary in
 * layout/commentaryPolicy.ts. The live chat shows those functions' results;
 * these decide what a reload shows and what later runs replay as
 * conversation memory. Keep the regexes, the sentences, the refusal reasons
 * and the order of the rules in step: change one side, change the other.
 *
 * Replay, Nov 2026: /super-headings tried one edit, the command's rules
 * refused it, and the model then said "Edited one phrase.". The live chat
 * replaced that sentence, but the thread stored it, so a reload showed the
 * false claim and the next run was told the edit had happened.
 *
 * QA B108/B09 (R5): a command run that DID write stored the model's own
 * narration ("I was unable to add the last question because old_string and
 * new_string were too similar.") although the edits landed, and that row was
 * replayed to the next run as memory. A command run's row is now a factual
 * line built from the run's own outcome, for every ending; the model's text is
 * kept only as the explanation of a run that wrote nothing, and never when it
 * names the engine's tools.
 */

/**
 * Stop reasons that mean the run was CUT OFF mid-work by a ceiling, as opposed
 * to ending on its own terms. Sources, all engine-side:
 *   max_turns, token_budget, output_limit  → query.go
 *   max_edits                              → strategy_execute.go
 *   max_iterations                         → strategy_sequential.go
 *
 * Mirrors the `truncated` map in the frontend's completionChip (TRUNCATION_CODES
 * in layout/truncation.ts). The two are hand-kept in step; a reason added to one
 * and not the other degrades a message rather than breaking a run, which is why
 * this is a duplicated constant and not a shared fixture.
 *
 * NOT in this set, deliberately: nudges_exhausted and stale. Those describe a
 * model that stopped calling tools, which over 48 measured /auto-optimize runs
 * was the NORMAL way a successful run ended — 42 of 48, every one of them with
 * edits applied. Treating them as failures is the exact error completionChip
 * was written to correct.
 */
const TRUNCATED_STOPS = new Set([
  'max_turns', 'max_edits', 'max_iterations', 'token_budget', 'output_limit',
  // QA B64: strategy_execute.go, five edit calls in a row changed nothing.
  'edits_no_effect',
]);

/** A chat (freeform) run's edits were all refused by the engine. */
const FREEFORM_REFUSED_LINE = 'The AI did not make that change. Nothing was changed.';
/** ... and the refusal was the size budget. */
const FREEFORM_SIZE_REFUSED_LINE = 'It would have removed most of the article. Ask for the removal explicitly if you want it.';
/** A command run ended without writing anything. */
const NO_CHANGES_LINE = 'No changes were made.';
/** A command run whose edits landed. */
const COMMAND_DONE_LINE = 'Command complete.';
/** ... and a ceiling cut it short (the chip below says which, with Continue). */
const COMMAND_CUT_SHORT_LINE = 'The command stopped before it finished.';
/** The stream ended before the engine did (a stop that kept the edits, a lost engine). */
const RUN_ENDED_EARLY_LINE = 'The run ended before it finished.';
/** Stopped, and the edits were not kept (the live chat's outcomeNotice lead). */
const STOPPED_LINE = 'Stopped. Nothing was changed.';
/**
 * Phase p4's stop reason: the run asked the writer a question, got no answer
 * in time, and ended there (engine `clarify_timeout`; a run that wrote nothing
 * settles at 0). A cut-short ending: never "Command complete". TWIN: the
 * frontend's QUESTION_TIMEOUT_* (EditorChatBar.tsx), compared by
 * tests/refusalReasonsTwin.test.js.
 */
const QUESTION_TIMEOUT_STOP = 'clarify_timeout';
const QUESTION_TIMEOUT_KEPT_LINE = 'The command stopped because its question got no answer. The edits it made before asking are kept.';
const QUESTION_TIMEOUT_NOTHING_LINE = 'The command stopped because its question got no answer. Nothing was changed and you were not charged.';

/**
 * QA B125: the command rule behind the run's LAST refused edit, in plain words.
 * Keyed by the engine's stable category (CompletionPayload.refusalRule: the
 * validation's ErrorCode, or "size"), never by the refusal's wording, so the
 * engine's policy files can reword a refusal freely. A rule missing here gets
 * the generic line. TWIN: frontend layout/refusalReason.ts REFUSAL_REASONS (the
 * key sets are compared by tests/refusalReasonsTwin.test.js). The situations
 * behind link_duplicate, fact_limit, heading_wording and the wider
 * not_a_refresh and not_cited are phase p5's list (p5-report.md, refusals 4-16).
 */
const REFUSAL_REASONS = {
  size: 'It would have removed too much of the article.',
  not_a_correction: 'A grammar fix may only correct a mistake, not reword the text.',
  invented_fact: 'A rewrite must keep the same links and numbers.',
  not_link_only: 'Adding a link may not change the words around it.',
  link_not_read: 'A link must go to a page the AI opened and read in this run.',
  link_duplicate: 'The article already links that page, and each page is linked once.',
  outside_headings: 'Only the headings may change.',
  keyword_headings: 'Too many headings would repeat the keyword.',
  heading_wording: "A heading may not drop the title's promise, stop being a question, rename the FAQ or add a stock phrase.",
  not_a_refresh: 'Only out-of-date details such as a year, a figure or a link address can change, and a new figure must come from a page the AI read.',
  not_readability: 'Numbers, links, headings and formatting must stay the same.',
  not_additive: 'This command may only add text, not change what is already there.',
  not_cited: 'Each new fact needs a figure from a page the AI read, a link that names that site, and no year in the future.',
  fact_limit: 'That would add more facts than you asked for.',
  invented_link: 'The AI tried to add a made-up link.',
  duplicate_section: 'It would have added a section the article already has.',
  duplicate_text: 'It would have repeated text the article already has.',
  policy_unknown: "This command's rules are not available right now.",
};

/** The plain sentence for a refusal rule, or '' for none or an unknown rule. */
function refusalReasonText(rule) {
  return typeof rule === 'string' && Object.prototype.hasOwnProperty.call(REFUSAL_REASONS, rule)
    ? REFUSAL_REASONS[rule]
    : '';
}

/** A command run's edits were all refused by the command's rules. Free. */
function rulesRefusedLine(rule) {
  const reason = refusalReasonText(rule);
  return reason
    ? `The AI could not make this change. ${reason} Nothing was changed and you were not charged.`
    : "The AI could not make this change within the command's rules. Nothing was changed and you were not charged.";
}

/** A command run made some edits, then the command's rules refused the rest. */
function rulesUnfinishedLine(rule) {
  const reason = refusalReasonText(rule);
  return reason
    ? `The AI could not finish this change. ${reason} The edits it did make are kept.`
    : "The AI could not finish this change within the command's rules. The edits it did make are kept.";
}

/** The generic refusal lines (an engine that names no rule). */
const RULES_REFUSED_LINE = rulesRefusedLine('');
const RULES_UNFINISHED_LINE = rulesUnfinishedLine('');

/** The rule a run reports: the engine's refusalRule, else the older size flag. */
function runRefusalRule(run) {
  const r = run || {};
  if (typeof r.refusalRule === 'string' && r.refusalRule) return r.refusalRule;
  return r.refusedReason === 'size' ? 'size' : '';
}

function madeEditsLine(n) {
  return `The AI made ${n} edit${n === 1 ? '' : 's'}.`;
}

/**
 * The fallback row of a run that narrated nothing (tools only). Parenthetical
 * reported speech, not assistant voice: seeded exemplars written as "[Run
 * completed…]" invite register imitation from exemplar-biased models.
 */
function runSummaryLine(docWrites) {
  const n = Number(docWrites) || 0;
  return n > 0
    ? `(run summary: ${n} document edit${n === 1 ? '' : 's'} were applied)`
    : '(run summary: the run completed with no document changes)';
}
const RUN_SUMMARY_RE = /^\(run summary:[^)]*\)$/;

// Same two expressions as the frontend (EDIT_CLAIM_RE / NO_EDIT_RE).
const EDIT_CLAIM_RE = /^(?:done\b|(?:edited|updated|changed|added|removed|replaced|fixed|applied|improved|inserted|revised|shortened|humanized|rewrote|rewritten|corrected|tightened)\b)|\b(?:i(?:'ve|\s+have)?\s+(?:just\s+|now\s+|also\s+)?(?:edited|updated|changed|added|removed|replaced|fixed|applied|improved|inserted|revised|shortened|rewrote|rewritten|corrected|tightened|made))\b|\b(?:has|have)\s+been\s+(?:edited|updated|changed|added|removed|replaced|fixed|applied|improved|inserted|revised|shortened|rewritten|corrected|made)\b|\b(?:changes|edits|updates)\s+(?:were|are)\s+(?:made|applied)\b/i;
const NO_EDIT_RE = /\b(?:no|not|nothing|never|unable|cannot|can't|couldn't|didn't|wasn't|weren't|haven't|hasn't|already)\b/i;

/** Does this model text claim an edit was made? */
function claimsEdits(text) {
  const t = typeof text === 'string' ? text.trim() : '';
  return !!t && EDIT_CLAIM_RE.test(t) && !NO_EDIT_RE.test(t);
}

/**
 * QA B09: the engine's tool names and tool parameters, in plain words. Model
 * narration is written against prompts full of them ("The new_string
 * parameter for the EditTool…", "Should I call UpdatePlan…?"), and the writer
 * must never see them. Each name becomes words instead of the sentence being
 * dropped (p9 review S1: dropping lost questions, Thai one-line replies and
 * answers about the tools). [words, takesArticle]: "the" is added unless the
 * text already has a determiner or the name sits in non-Latin text.
 * TWIN of the frontend's ENGINE_TERM_WORDS (layout/commentaryPolicy.ts), whose
 * tool names are the activity feed's (activityFeed.ts TOOL_ACTIVITY); the key
 * sets are compared by tests/refusalReasonsTwin.test.js. Only these exact
 * names: "MultiTool" or "SEOTool" in an article are not engine names.
 */
const ENGINE_TERM_WORDS = {
  WriteTool: ['writing tool', true],
  EditTool: ['editing tool', true],
  ReplaceSection: ['section rewrite', true],
  OutlineTool: ['outline tool', true],
  StyleTool: ['style check', true],
  FormatTool: ['formatting tool', true],
  WebFetchTool: ['page reader', true],
  WebSearchTool: ['web search', false],
  ImageSearchTool: ['image search', false],
  ImageGenTool: ['image generator', true],
  HumanizerTool: ['rewriter', true],
  PlagiarismTool: ['originality check', true],
  ResearchTool: ['research tool', true],
  FactCheckTool: ['fact check', true],
  AskUserTool: ['question tool', true],
  ReadFile: ['file reader', true],
  ReadCurrentDocument: ['document reader', true],
  ClassifyTask: ['task check', true],
  CreatePlan: ['plan step', true],
  UpdatePlan: ['plan update', true],
  EnterPlanMode: ['planning step', true],
  ExitPlanMode: ['plan proposal', true],
  ListContext: ['context list', true],
  ReadContext: ['context reader', true],
  GrepContext: ['context search', true],
  AddSource: ['source list', true],
  old_string: ['text to replace', true],
  new_string: ['new text', true],
  full_rewrite: ['full rewrite option', true],
  confirm_shrink: ['shrink confirmation', true],
  default_index: ['default choice', true],
  new_content: ['new content', true],
  new_heading: ['new heading', true],
  allowed_domains: ['allowed sites', true],
  blocked_domains: ['blocked sites', true],
  modify_prompt: ['image prompt', true],
  target_format: ['target format', true],
  apply_to_document: ['apply option', true],
  max_length: ['length limit', true],
};
const ENGINE_TERM_NAMES = Object.keys(ENGINE_TERM_WORDS);
const ENGINE_TERM_TEST_RE = new RegExp(`\\b(?:${ENGINE_TERM_NAMES.join('|')})\\b`);
const ENGINE_TERM_RE = new RegExp(`\\b(${ENGINE_TERM_NAMES.join('|')})\\b`, 'g');
// A determiner right before the name: the text already reads "the …".
const DETERMINER_RE = /\b(?:the|a|an|this|that|its|your|my|our|their|each|every)\s+$/i;
// The start of a line or a sentence (Latin and CJK stops), or a list marker.
const SENTENCE_START_RE = /(?:^\s*|[.!?。！？]\s*|^\s*(?:[-*•]|\d+[.)])\s+)$/;
// Text right before the name ends in a non-Latin character (Thai, CJK, …).
const NON_LATIN_BEFORE_RE = /[^\s!-ɏ]\s*$/;

/** Does this text name the engine's tools or their parameters? */
function namesEngineInternals(text) {
  return typeof text === 'string' && ENGINE_TERM_TEST_RE.test(text);
}

/** One engine name in plain words, given the text before it on its line. */
function plainEngineTerm(name, before) {
  const [words, takesArticle] = ENGINE_TERM_WORDS[name];
  const determined = DETERMINER_RE.test(before);
  const out = takesArticle && !determined && !NON_LATIN_BEFORE_RE.test(before) ? `the ${words}` : words;
  return !determined && SENTENCE_START_RE.test(before) ? out[0].toUpperCase() + out.slice(1) : out;
}

function lineTail(s) {
  return s.slice(s.lastIndexOf('\n') + 1);
}

/** Prose (no code fences): names in plain words; an inline code span is left
 *  as it is unless it is exactly an engine name ("`EditTool`"). */
function plainProse(part) {
  const pieces = part.split(/(`[^`\n]+`)/);
  let out = '';
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i];
    if (i % 2) {
      const inner = p.slice(1, -1);
      out += Object.prototype.hasOwnProperty.call(ENGINE_TERM_WORDS, inner) ? plainEngineTerm(inner, lineTail(out)) : p;
    } else {
      const head = out;
      out += p.replace(ENGINE_TERM_RE, (m, name, offset) => plainEngineTerm(name, lineTail(head + p.slice(0, offset))));
    }
  }
  return out;
}

/**
 * The text with every engine tool or parameter name in plain words ("Should I
 * call the plan update to add a pricing section?"). Nothing else changes:
 * no sentence is dropped, fenced code is left as it is, and a reply is never
 * emptied. Text without engine names is returned as it is.
 */
function withoutEngineVocabulary(text) {
  if (typeof text !== 'string' || !text) return '';
  if (!namesEngineInternals(text)) return text;
  return text.split(/(```[\s\S]*?(?:```|$))/).map((part, i) => (i % 2 ? part : plainProse(part))).join('');
}

/**
 * Block-lock /humanize closing lines main's engine wrote as the reply (before
 * they also rode on closingSummary). Kept for those stored rows: they are the
 * engine's facts ("Rewrote 12 of 15 passages… Run the command again to
 * continue with the rest."), not model narration.
 */
const ENGINE_COMMAND_LINE_RE = /^(?:Rewrote \d+ of \d+ passages?\.|Nothing was changed\.|There is no prose to rewrite|Stopped before the rewrite finished\.)/;

/**
 * B108: the row of a SLASH-COMMAND run, for every ending. Facts only: what the
 * run did comes from the server's own counts and the engine's verdict, so a
 * reload reads like the live result card and the next run's memory is true.
 *
 * @param {object} run
 * @param {number}  run.docWrites          document writes the server observed
 * @param {boolean|null} [run.documentChanged] the engine's net verdict
 * @param {string}  [run.stopReason]
 * @param {number}  [run.refusedEdits]     edits the command's rules refused
 * @param {string}  [run.refusedReason]    'size' when every refusal was the size budget
 * @param {string}  [run.refusalRule]      the rule of the last refused edit (B125)
 * @param {boolean} [run.interrupted]      the stream ended before the engine did
 * @param {boolean} [run.reverted]         stopped, and the edits were not kept
 * @param {string}  [run.closingSummary]   the engine's own closing line (block-lock /humanize)
 * @param {string}  modelText              the model's text: kept only to explain a run that wrote nothing
 * @returns {string} never empty
 */
function commandRunReply(run, modelText) {
  const r = run || {};
  if (r.reverted) return STOPPED_LINE;
  const writes = Math.max(0, Math.floor(Number(r.docWrites) || 0));
  const rule = runRefusalRule(r);
  // p9 review M3: an engine-built closing line (block-lock /humanize: "Rewrote
  // 12 of 15 passages… Run the command again to continue with the rest.") says
  // more than an edit count: that whole rewrite lands as ONE document write.
  const summary = withoutEngineVocabulary(typeof r.closingSummary === 'string' ? r.closingSummary : '').trim();
  if (writes > 0 && r.documentChanged !== false) {
    if (r.stopReason === 'edits_refused') return rulesUnfinishedLine(rule);
    const made = madeEditsLine(writes);
    if (r.interrupted) return `${RUN_ENDED_EARLY_LINE} ${made}`;
    if (r.stopReason === QUESTION_TIMEOUT_STOP) return QUESTION_TIMEOUT_KEPT_LINE;
    if (summary) return summary;
    if (TRUNCATED_STOPS.has(r.stopReason)) return `${COMMAND_CUT_SHORT_LINE} ${made}`;
    return `${COMMAND_DONE_LINE} ${made}`;
  }
  // Nothing written, or the edits cancelled out.
  if (r.interrupted) return `${RUN_ENDED_EARLY_LINE} ${NO_CHANGES_LINE}`;
  // The unanswered question ended the run, whatever was refused before it.
  if (r.stopReason === QUESTION_TIMEOUT_STOP) return QUESTION_TIMEOUT_NOTHING_LINE;
  if (r.documentChanged !== true && (r.stopReason === 'edits_refused' || (Number(r.refusedEdits) || 0) > 0)) {
    return rulesRefusedLine(rule);
  }
  if (summary) return summary;
  // Names in plain words first, then the claim rule: the live chat's twin
  // (commandNoWriteReply) reads the same words (p9 review N1).
  const t = withoutEngineVocabulary(typeof modelText === 'string' ? modelText : '').trim();
  if (!t || RUN_SUMMARY_RE.test(t) || claimsEdits(t)) return NO_CHANGES_LINE;
  return t;
}

/**
 * @param {object} run
 * @param {boolean} run.commandRun       a slash command (sequential mode)
 * @param {number}  run.docWrites        document writes the server observed
 * @param {boolean|null} [run.documentChanged] the engine's net verdict
 * @param {string}  [run.stopReason]
 * @param {number}  [run.refusedEdits]   edits the command's rules refused
 * (and the commandRunReply fields above for a command run)
 * @param {string}  modelText            the text that would be stored
 * @returns {string} the text to store
 */
function storedCommandReply(run, modelText) {
  const text = typeof modelText === 'string' ? modelText : '';
  const r = run || {};
  if (r.commandRun) return commandRunReply(r, text);
  if ((Number(r.docWrites) || 0) > 0) return text;
  // A chat (freeform) run whose edits were ALL refused and that wrote nothing:
  // never store the model's claim of an edit. Twin of the frontend's
  // freeformRefusedReply.
  if (r.documentChanged !== true && (Number(r.refusedEdits) || 0) > 0) {
    return r.refusedReason === 'size' ? FREEFORM_SIZE_REFUSED_LINE : FREEFORM_REFUSED_LINE;
  }
  return text;
}

module.exports = {
  storedCommandReply, commandRunReply, claimsEdits, RULES_REFUSED_LINE, RULES_UNFINISHED_LINE, NO_CHANGES_LINE,
  FREEFORM_REFUSED_LINE, FREEFORM_SIZE_REFUSED_LINE, COMMAND_DONE_LINE, COMMAND_CUT_SHORT_LINE,
  RUN_ENDED_EARLY_LINE, STOPPED_LINE, REFUSAL_REASONS, refusalReasonText, rulesRefusedLine, rulesUnfinishedLine,
  runSummaryLine, namesEngineInternals, withoutEngineVocabulary, ENGINE_TERM_WORDS, ENGINE_COMMAND_LINE_RE,
  TRUNCATED_STOPS, QUESTION_TIMEOUT_STOP, QUESTION_TIMEOUT_KEPT_LINE, QUESTION_TIMEOUT_NOTHING_LINE,
};
