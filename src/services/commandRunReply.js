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
 * Replay, Nov 2026: a headings command (since removed) tried one edit, the command's rules
 * refused it, and the model then said "Edited one phrase.". The live chat
 * replaced that sentence, but the thread stored it, so a reload showed the
 * false claim and the next run was told the edit had happened.
 *
 * QA B108/B09 (R5): a command run that DID write stored the model's own
 * narration ("I was unable to add the last question because old_string and
 * new_string were too similar.") although the edits landed, and that row was
 * replayed to the next run as memory. A command run's row is now a factual
 * line built from the run's own outcome, for every ending; the model's text is
 * kept only as the explanation of a run that wrote nothing, with the engine's
 * tool names in plain words.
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
  // QA R9 3 (N20): a command run that ended on an error after its edits
  // landed (engine kept_edits.go). See KEPT_EDITS_STOPS.
  'api_error_after_edits', 'repeated_failure_after_edits',
]);

/**
 * QA R9 3 (N20, D4): the engine ends a command run that hits a provider error,
 * or its repeated-failure breaker, after its edits landed like a truncation
 * (complete first, then an error with one of these codes), so the editor
 * applies the held edits. An editor from before this change (no runEndAck)
 * does not know them and stops at the error, as it does at api_error: the tap
 * counts that as the editor stopping (makeUsageTap), so such a run is settled
 * as not received.
 */
const KEPT_EDITS_STOPS = new Set(['api_error_after_edits', 'repeated_failure_after_edits']);

/**
 * QA R9 (G3): the engine's stop after its edits failed 3 times in a row
 * (engine StopEditsFailed, failed_edits.go). Worded like edits_refused, by the
 * rule of the last failed edit. TWIN: the frontend's isRefusalStop
 * (layout/refusalReason.ts).
 */
const EDITS_FAILED_STOP = 'edits_failed';

/** A run that ended because its edits were refused, or kept failing. */
function isRefusalStop(stopReason) {
  return stopReason === 'edits_refused' || stopReason === EDITS_FAILED_STOP;
}

/** A chat (freeform) run's edits were all refused by the engine. */
const FREEFORM_REFUSED_LINE = 'The AI did not make that change. Nothing was changed.';
/** ... and the refusal was the size budget. */
const FREEFORM_SIZE_REFUSED_LINE = 'It would have removed most of the article. Ask for the removal explicitly if you want it.';
/**
 * ... and the refusal was a typed run's link rule (QA R8 N14, the engine's
 * link_guard.go): the edit would have removed or re-pointed a link the article
 * already had (refusalRule "link_changed"), or added a link to an address that
 * came from nowhere ("invented_link"). Each line says how to ask for it.
 * TWIN: the frontend's FREEFORM_LINK_CHANGED_LINE / FREEFORM_INVENTED_LINK_LINE.
 */
const FREEFORM_LINK_CHANGED_LINE = 'It would have changed a link that is already in the article. Ask for the link change explicitly if you want it.';
const FREEFORM_INVENTED_LINK_LINE = 'It tried to link to a page whose address it could not confirm. Put the address in your message if you want that link.';

/** The line of a chat (freeform) run whose edits were all refused, by the rule
 *  of its last refused edit. Twin of the frontend's freeformRefusedReply. */
function freeformRefusedLine(run) {
  const r = run || {};
  if (r.refusedReason === 'size') return FREEFORM_SIZE_REFUSED_LINE;
  if (r.refusalRule === 'link_changed') return FREEFORM_LINK_CHANGED_LINE;
  if (r.refusalRule === 'invented_link') return FREEFORM_INVENTED_LINK_LINE;
  return FREEFORM_REFUSED_LINE;
}
/**
 * QA R10 M3: a typed or chat run kept an edit after the engine took off its
 * links to addresses it could not confirm (completion.unlinked, the engine's
 * link_guard.go checkOrUnlink). The reply names them, at most
 * UNLINKED_MAX_NAMES, then "and N more". TWIN: the frontend's unlinkedLine /
 * withUnlinkedLine (EditorChatBar.tsx); the parts are compared by
 * tests/refusalReasonsTwin.test.js.
 */
const UNLINKED_LEAD = 'I left';
const UNLINKED_TAIL_ONE = 'unlinked because I could not confirm its address.';
const UNLINKED_TAIL_MANY = 'unlinked because I could not confirm their addresses.';
const UNLINKED_MAX_NAMES = 3;

/** "I left Nimbus CRM and Orbit unlinked because …", or '' for none. */
function unlinkedLine(names) {
  const list = (Array.isArray(names) ? names : [])
    .filter((n) => typeof n === 'string' && n.trim())
    .map((n) => n.trim());
  if (list.length === 0) return '';
  const shown = list.slice(0, UNLINKED_MAX_NAMES);
  const more = list.length - shown.length;
  let joined = shown[0];
  if (more > 0) joined = `${shown.join(', ')} and ${more} more`;
  else if (shown.length > 1) joined = `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
  return `${UNLINKED_LEAD} ${joined} ${list.length === 1 ? UNLINKED_TAIL_ONE : UNLINKED_TAIL_MANY}`;
}

/** The reply with the unlinked line after it, unless it already says "unlinked". */
function withUnlinkedLine(text, names) {
  const s = typeof text === 'string' ? text : '';
  const line = unlinkedLine(names);
  if (!line || /\bunlinked\b/i.test(s)) return s;
  return s.trim() ? `${s.trim()} ${line}` : line;
}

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
 * QA R6 (set F item 2): a slash command whose edits the editor held until the
 * end, that wrote and then ended on an engine error. The editor never applied
 * the edits; the run was settled as not received. Followed by the charge tail.
 */
const UNDELIVERED_LEAD = 'The command stopped on an error before its edits were applied.';
/**
 * QA R8 N19: the run's edits reached the editor, and the editor could not
 * save them (another tab had changed the article). Stored over the run's row
 * when the editor reports the outcome "save_failed" (unsavedRunLine). TWIN:
 * the frontend's SAVE_FAILED_LEAD (runOutcome.ts), compared by
 * tests/refusalReasonsTwin.test.js.
 */
const SAVE_FAILED_LEAD = "The AI's edits were not saved, because the article was changed in another tab while the AI was working.";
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
 * Phase p4's other unanswered stop: the Auto-write checklist (CreatePlan) got
 * no answer within 10 minutes (engine `plan_timeout`; nothing written, no
 * charge). No command whitelist includes CreatePlan today, so a command run
 * never ends this way, but the reply rules key on stop reasons and treat it
 * like clarify_timeout. TWIN: the frontend's PLAN_TIMEOUT_*.
 */
const PLAN_TIMEOUT_STOP = 'plan_timeout';
const PLAN_TIMEOUT_KEPT_LINE = 'The command stopped because its plan got no answer. The edits it made before that are kept.';
const PLAN_TIMEOUT_NOTHING_LINE = 'The command stopped because its plan got no answer. Nothing was changed and you were not charged.';
/**
 * The two endings of a line about a run that changed nothing. "Not charged"
 * only when the run settles at 0 (p9 verify V8): a run that bought images, or
 * an /image run, is charged even when its edits cancel out
 * (computeSettlement's no-net-change rule leaves image runs out).
 */
const NOT_CHARGED_TAIL = 'Nothing was changed and you were not charged.';
const NOTHING_CHANGED_TAIL = 'Nothing was changed.';

/**
 * QA B81: the sentence after the line of a command that settled at the small
 * edit fee (computeSettlement rule 5b: it changed the document but delivered
 * none of what it is for, such as /external-link adding no new link). The live
 * chat appended it, the stored row did not, so a reload lost why the run cost
 * less than its label (QA R5 integration, F9). TWIN: the frontend's
 * settledFeeNote (components/editor/runOutcome.ts); the parts are compared by
 * tests/refusalReasonsTwin.test.js.
 */
const FEE_NOTE_NO_NEW_LINKS = 'It added no new links';
const FEE_NOTE_NOTHING_NEW = 'It added nothing new';
const FEE_NOTE_CHARGED = 'so you were charged a small edit fee of';

/**
 * p9 last round (Y1): a run that wrote can use one of the writer's articles
 * (articleQuotaService.claimArticleSlot counts a never-counted draft on its
 * first write; a regeneration counts another). On the Free plan the article
 * costs 0 credits, so "you were not charged" was true in credits and wrong
 * about the article. Such a line never claims "not charged" and says what the
 * run used instead. Kinds: 'free' (the Free plan's lifetime articles) and
 * 'monthly'. TWIN: the frontend's ARTICLE_USED_* (components/editor/
 * runOutcome.ts), compared by tests/refusalReasonsTwin.test.js.
 */
const ARTICLE_USED_FREE = 'This draft used one of your free articles.';
const ARTICLE_USED_MONTHLY = 'This draft used one of your monthly articles.';

/** The sentence for an article the run used, or '' for none. */
function articleUsedSentence(kind) {
  if (kind === 'free') return ARTICLE_USED_FREE;
  if (kind === 'monthly') return ARTICLE_USED_MONTHLY;
  return '';
}

/** `line` with the article sentence after it, when the run used one. */
function withArticleUsed(line, kind) {
  const used = articleUsedSentence(kind);
  return used ? `${line} ${used}` : line;
}

/**
 * p9 follow-up (E2E E7) + last round (Y5): the row of a typed run the writer
 * stopped (not reverted). Reported speech, like runSummaryLine: the row is the
 * model's memory when typed runs replay the thread, so it carries no charge
 * sentence in the assistant's voice. The writer's line ("Stopped. The edits
 * the AI made before you stopped it are kept. …") is built by the editor from
 * the row's meta (stopped, charged, articleUsed), live from the Stop answer and
 * on a reload in the history (components/editor/runOutcome.ts stoppedRunLine).
 */
function stoppedRunSummary({ kept, planning, docWrites } = {}) {
  if (kept) {
    const n = Math.max(1, Math.floor(Number(docWrites) || 0));
    return `(run summary: stopped by the writer; ${n} document edit${n === 1 ? ' was' : 's were'} kept)`;
  }
  return planning
    ? '(run summary: stopped by the writer; the outline is saved)'
    : '(run summary: stopped by the writer before any document change)';
}

/** The fee sentence for `settled` ({charged, full}, charged below full), or ''. */
function settledFeeNote(settled, commandName) {
  if (!settled || typeof settled !== 'object') return '';
  const charged = Number(settled.charged);
  const full = Number(settled.full);
  if (!Number.isFinite(charged) || !Number.isFinite(full) || charged < 0 || charged >= full) return '';
  const what = commandName === 'external-link' ? FEE_NOTE_NO_NEW_LINKS : FEE_NOTE_NOTHING_NEW;
  return `${what}, ${FEE_NOTE_CHARGED} ${charged} credit${charged === 1 ? '' : 's'}, not ${full}.`;
}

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
  not_a_correction: 'A grammar fix may only correct a mistake, not reword the text or change its links, numbers or formatting.',
  invented_fact: 'A rewrite must keep the same links and numbers.',
  not_link_only: 'A link can only go on words the sentence already has, with a full web address.',
  link_not_read: 'A link must go to a page the AI opened and read in this run.',
  link_duplicate: 'The article already links that page, and each page is linked once.',
  // QA R9 (items 7, 9): history only. The next four are the rules of the
  // removed headings and refresh commands; old thread rows still carry them.
  outside_headings: 'Only the wording or level of existing headings may change.',
  keyword_headings: 'Too many headings would repeat the keyword.',
  heading_wording: 'A heading change must improve the heading and keep its promise, question, FAQ name and score, with no stock phrase or copy of another.',
  not_a_refresh: 'Only out-of-date details (a year, figure, link or source) can change, other words stay, and new figures need a page the AI read.',
  not_readability: 'Numbers, links, headings and formatting must stay the same, and a sentence the edit changes must come out at 25 words or fewer.',
  not_additive: 'This command may only add new text. It may not change existing text or repeat a heading or FAQ the article already has.',
  not_cited: 'Each new fact needs a figure from a page the AI read, a link that names that site, and no year in the future.',
  fact_limit: 'That would add more facts than you asked for.',
  outside_scope: 'You said where the new text goes, and this edit put it somewhere else.',
  add_limit: 'That would add more than you asked for.',
  invented_link: 'The AI tried to add a made-up link.',
  // Brand Voice round 3 (M1): the duplicated heading was the one the model
  // pasted into its own edit (the FAQ heading of "before the FAQ"), never
  // the section the writer asked for, so the old line read as false.
  duplicate_section: 'It would have repeated a heading the article already has.',
  // Brand Voice round 3 (M1): the add-only guard ("change nothing else").
  kept_existing: 'You asked to change nothing else, and it tried to change text the article already has.',
  duplicate_text: 'It would have repeated text the article already has.',
  policy_unknown: "This command's rules are not available right now.",
  // QA R8 B108: an edit that failed for a reason other than a rule (the engine
  // reports it like a refusal now, see the frontend twin).
  not_found: 'It could not find the text it meant to change in the article.',
  ambiguous: 'The text it meant to change is in the article more than once.',
  // QA R8 N10: /faq wrote only questions the article already asks.
  faq_repeat: 'The questions it wrote are ones the article already asks.',
  // QA R9 (item 1): one code per check of the block tools (AddFact, AddLink,
  // EditTool with a block id), so the line says which check failed.
  block_not_found: "The AI pointed at a part of the article that isn't there.",
  block_locked: "That part of the article (a heading, a table, an image or the FAQ) can't take this change.",
  fact_no_figure: 'Each new fact needs a number from the page the AI read.',
  fact_figure_not_in_sentence: 'Each new fact needs a number from the page the AI read.',
  fact_figure_not_on_page: "The figure wasn't on the page the AI read.",
  fact_future_year: "A fact can't name a year later than this one.",
  fact_has_link: 'Each new fact must be one sentence. The app adds its source link.',
  fact_not_one_sentence: 'Each new fact must be one sentence. The app adds its source link.',
  anchor_not_in_block: 'A link can only go on words that part of the article already has.',
  anchor_in_link: 'Those words already have a link.',
  not_full_url: 'A link needs a full web address that starts with https://.',
  link_limit: 'That would add more links than you asked for.',
  invalid_input: 'The AI sent the change in a form the app could not read.',
  empty_document: 'The article is empty, so there is nothing to change.',
  // QA R9 5: a change outside the part of the article the writer chose
  // ("Apply to", or the part the instruction names).
  scope_outside: 'Each change had to stay inside the part of the article you chose, and the AI tried to change text outside it.',
  // Brand Voice QA (Dec 2026, D4): /writer-tone (engine policy "tone") refuses
  // an edit that changes only formatting or punctuation, such as a bolded
  // sentence. Such a run writes nothing and is free; this says why.
  not_a_tone_edit: 'Each edit must change the wording, not only the formatting.',
};

/** The plain sentence for a refusal rule, or '' for none or an unknown rule. */
function refusalReasonText(rule) {
  return typeof rule === 'string' && Object.prototype.hasOwnProperty.call(REFUSAL_REASONS, rule)
    ? REFUSAL_REASONS[rule]
    : '';
}

/** A command run's edits were all refused by the command's rules. `free`: the
 *  run settles at 0, so the line may say so (false for an image run). */
function rulesRefusedLine(rule, free = true) {
  const reason = refusalReasonText(rule);
  const tail = free ? NOT_CHARGED_TAIL : NOTHING_CHANGED_TAIL;
  return reason
    ? `The AI could not make this change. ${reason} ${tail}`
    : `The AI could not make this change within the command's rules. ${tail}`;
}

/** The line of a command that ended on an unanswered question or plan
 *  (phase p4's clarify_timeout / plan_timeout), or '' for any other stop. */
function unansweredLine(stopReason, wrote, free = true) {
  if (stopReason === QUESTION_TIMEOUT_STOP) {
    if (wrote) return QUESTION_TIMEOUT_KEPT_LINE;
    return free ? QUESTION_TIMEOUT_NOTHING_LINE : QUESTION_TIMEOUT_NOTHING_LINE.replace(NOT_CHARGED_TAIL, NOTHING_CHANGED_TAIL);
  }
  if (stopReason === PLAN_TIMEOUT_STOP) {
    if (wrote) return PLAN_TIMEOUT_KEPT_LINE;
    return free ? PLAN_TIMEOUT_NOTHING_LINE : PLAN_TIMEOUT_NOTHING_LINE.replace(NOT_CHARGED_TAIL, NOTHING_CHANGED_TAIL);
  }
  return '';
}

/**
 * May a line about a run that changed nothing say "you were not charged"?
 * p9 verify V8: computeSettlement settles nothing written, and edits that
 * cancel out, at 0, except a run that bought images or an /image run. The
 * live twin applies the same rule; here a settlement the caller knows was
 * charged also rules the claim out.
 */
function settlesFree(r) {
  if (typeof r.settledCredits === 'number' && r.settledCredits > 0) return false;
  return !r.imageRun && !(Number(r.images) > 0);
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

/**
 * The stored row of a run whose edits the editor could not save, with what
 * the run cost when the server knows (0 is "not charged"; a held run that
 * settled later has no figure here, and the line then makes no claim).
 */
function unsavedRunLine(charged) {
  const n = Number(charged);
  if (typeof charged !== 'number' || !Number.isFinite(n) || n < 0) return SAVE_FAILED_LEAD;
  return n === 0
    ? `${SAVE_FAILED_LEAD} You were not charged for this run.`
    : `${SAVE_FAILED_LEAD} You were charged ${n} credit${n === 1 ? '' : 's'} for this run.`;
}

function madeEditsLine(n) {
  return `The AI made ${n} edit${n === 1 ? '' : 's'}.`;
}

/**
 * The fallback row of a run that narrated nothing (tools only). Parenthetical
 * reported speech, not assistant voice: seeded exemplars written as "[Run
 * completed…]" invite register imitation from exemplar-biased models. It is
 * conversation memory for the model; the editor's history never shows it
 * (p9 follow-up, E2E E2: it shows the line the live chat showed).
 */
function runSummaryLine(docWrites, stopReason) {
  const n = Number(docWrites) || 0;
  // QA R11 C2: a run cut off by a ceiling did not "complete": the next run
  // (Continue) must know the work is unfinished, and the editor shows the
  // partial line for it (FREEFORM_PARTIAL_LINE), never "Done!".
  const cut = TRUNCATED_STOPS.has(stopReason);
  if (n > 0) {
    const edits = `${n} document edit${n === 1 ? ' was' : 's were'} applied`;
    return cut ? `(run summary: ${edits}; the run stopped at a limit before it finished)` : `(run summary: ${edits})`;
  }
  return cut
    ? '(run summary: the run stopped at a limit before it finished, with no document changes)'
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
  AddFAQ: ['new questions step', true],
  // QA R9 (item 1): the /facts and /external-link tools.
  AddFact: ['facts step', true],
  AddLink: ['links step', true],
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
  block_id: ['block reference', true],
  source_url: ['source address', true],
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
// A name, with an "a"/"an" written right before it ("an UpdatePlan call"): the
// article is matched too, so it can follow the plain words ("a plan update").
const ENGINE_TERM_RE = new RegExp(`(?:\\b([Aa]n?)(\\s+["“'‘(\\[*_]*))?\\b(${ENGINE_TERM_NAMES.join('|')})\\b`, 'g');
// Opening quotes, brackets and emphasis right before a name.
const OPENERS_TAIL_RE = /["“'‘(\[*_]+$/;
// A determiner (or a possessive) right before the name: no "the" is added.
const DETERMINER_RE = /(?:\b(?:the|a|an|this|that|these|those|its|your|my|our|their|his|her|each|every|any|no|another)|['’]s)\s+$/i;
// The start of a line or a sentence (Latin stops need a space, CJK stops do
// not), a list marker, a quote marker or a heading.
const SENTENCE_START_RE = /(?:^\s*|[.!?]\s+|[。！？]\s*|^\s*(?:[-*•>]|\d+[.)]|#{1,6})\s+)$/;
// "e.g. EditTool": an abbreviation's stop does not end the sentence.
const ABBREVIATION_TAIL_RE = /\b(?:e\.g|i\.e|etc|vs|cf|incl|approx|ca)\.\s+$/i;
const LATIN_LETTER_RE = /[A-Za-zÀ-ɏ]/;
// Kept exactly as written: inline code (unless it is just a name), a link
// target "](…)", an autolink and a bare web address.
const PROTECTED_RE = /(`[^`\n]+`|\]\([^)\n]*\)|<(?:https?:\/\/|www\.)[^>\s]*>|(?:https?:\/\/|www\.)[^\s<>()[\]]+)/;

/** Does this text name the engine's tools or their parameters? */
function namesEngineInternals(text) {
  return typeof text === 'string' && ENGINE_TERM_TEST_RE.test(text);
}

/** "a" or "an" for these words, in the case the text wrote it. */
function articleFor(written, words) {
  return (written[0] === 'A' ? 'A' : 'a') + (/^[aeiou]/i.test(words) ? 'n' : '');
}

/** The name sits in Thai, CJK or other non-Latin text ("…했습니다. EditTool로"). */
function inNonLatinText(lead, after) {
  const next = /^\p{L}/u.exec(after);
  if (next && !LATIN_LETTER_RE.test(next[0])) return true;
  const prev = /(\p{L})[^\p{L}]*$/u.exec(lead);
  return !!prev && !LATIN_LETTER_RE.test(prev[1]);
}

/** "The Windows ReadFile function": a capitalised word mid-sentence before the
 *  name is a proper noun that already says which one, so no "the". */
function afterProperNoun(lead) {
  const m = /(\S+)\s+$/.exec(lead);
  if (!m || !/^[A-Z]/.test(m[1])) return false;
  return !SENTENCE_START_RE.test(lead.slice(0, lead.length - m[0].length));
}

/** One engine name in plain words, given the text before it on its line and
 *  the text after it. */
function plainEngineTerm(name, before, after) {
  const [words, takesArticle] = ENGINE_TERM_WORDS[name];
  const lead = before.replace(OPENERS_TAIL_RE, '');
  if (inNonLatinText(lead, after)) return words;
  const determined = DETERMINER_RE.test(lead);
  const out = takesArticle && !determined && !afterProperNoun(lead) ? `the ${words}` : words;
  return !determined && SENTENCE_START_RE.test(lead) && !ABBREVIATION_TAIL_RE.test(lead)
    ? out[0].toUpperCase() + out.slice(1)
    : out;
}

function lineTail(s) {
  return s.slice(s.lastIndexOf('\n') + 1);
}

/** Prose: names in plain words. Inline code is left as it is unless it is
 *  exactly a name ("`EditTool`"); web addresses and link targets always are. */
function plainProse(part) {
  const pieces = part.split(PROTECTED_RE);
  let out = '';
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i];
    if (!p) continue;
    if (i % 2) {
      const inner = p[0] === '`' ? p.slice(1, -1) : '';
      if (!inner || !Object.prototype.hasOwnProperty.call(ENGINE_TERM_WORDS, inner)) { out += p; continue; }
      const art = /\b([Aa]n?)(\s+)$/.exec(out);
      out = art
        ? `${out.slice(0, art.index)}${articleFor(art[1], ENGINE_TERM_WORDS[inner][0])}${art[2]}${ENGINE_TERM_WORDS[inner][0]}`
        : out + plainEngineTerm(inner, lineTail(out), pieces[i + 1] || '');
    } else {
      const head = out;
      out += p.replace(ENGINE_TERM_RE, (m, art, gap, name, offset) => (art
        ? `${articleFor(art, ENGINE_TERM_WORDS[name][0])}${gap}${ENGINE_TERM_WORDS[name][0]}`
        : plainEngineTerm(name, lineTail(head + p.slice(0, offset)), p.slice(offset + m.length))));
    }
  }
  return out;
}

/**
 * The text cut into prose and code. Fenced code (``` or ~~~ at the start of a
 * line, to its closing fence or the end) and indented code (4 spaces or a tab,
 * after a blank line) are code. A ``` inside a line is prose (p9 verify V4).
 */
function codeSegments(text) {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) || [];
  const segs = [];
  const push = (code, s) => {
    const last = segs[segs.length - 1];
    if (last && last.code === code) last.text += s;
    else segs.push({ code, text: s });
  };
  let fence = '';
  let prevBlank = true;
  let indented = false;
  for (const line of lines) {
    const body = line.replace(/\r?\n$/, '');
    if (fence) {
      push(true, line);
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(body);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = '';
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(body);
    if (open && !(open[1][0] === '`' && body.slice(open[0].length).includes('`'))) {
      fence = open[1];
      indented = false;
      push(true, line);
      continue;
    }
    const blank = body.trim() === '';
    indented = !blank && /^(?: {4}|\t)/.test(body) && (prevBlank || indented);
    push(indented, line);
    prevBlank = blank;
  }
  return segs;
}

/**
 * The text with every engine tool or parameter name in plain words ("Should I
 * call the plan update to add a pricing section?"). Nothing else changes: no
 * sentence is dropped, code (fenced, indented or inline), web addresses and
 * link targets are left as they are, and a reply is never emptied. Text
 * without engine names is returned as it is.
 */
function withoutEngineVocabulary(text) {
  if (typeof text !== 'string' || !text) return '';
  if (!namesEngineInternals(text)) return text;
  return codeSegments(text).map((s) => (s.code ? s.text : plainProse(s.text))).join('');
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
 * @param {number}  [run.images]           images the run bought (p9 verify V8)
 * @param {boolean} [run.imageRun]         an /image run (billed per image)
 * @param {number|null} [run.settledCredits] what the run was settled at, when known
 * @param {{charged: number, full: number}|null} [run.settledFee] settled at the small edit fee (B81)
 * @param {string}  [run.commandName]      the command (the fee sentence names what it added)
 * @param {'free'|'monthly'|null} [run.articleUsed] the run counted one of the writer's articles (Y1)
 * @param {string}  modelText              the model's text: kept only to explain a run that wrote nothing
 * @returns {string} never empty
 */
function commandRunReply(run, modelText) {
  const line = commandRunLine(run, modelText);
  // F9: the live chat's fee sentence, after whatever the line says.
  const fee = settledFeeNote(run && run.settledFee, run && run.commandName);
  return fee ? `${line} ${fee}` : line;
}

function commandRunLine(run, modelText) {
  const r = run || {};
  if (r.reverted) return STOPPED_LINE;
  if (r.undelivered) {
    // "Not charged" only when the run was settled at 0 (its edits netted out).
    const free = r.settledCredits === 0 && !articleUsedSentence(r.articleUsed);
    return `${UNDELIVERED_LEAD} ${free ? NOT_CHARGED_TAIL : NOTHING_CHANGED_TAIL}`;
  }
  const writes = Math.max(0, Math.floor(Number(r.docWrites) || 0));
  const rule = runRefusalRule(r);
  // p9 review M3: an engine-built closing line (block-lock /humanize: "Rewrote
  // 12 of 15 passages… Run the command again to continue with the rest.") says
  // more than an edit count: that whole rewrite lands as ONE document write.
  const summary = withoutEngineVocabulary(typeof r.closingSummary === 'string' ? r.closingSummary : '').trim();
  if (writes > 0 && r.documentChanged !== false) {
    if (isRefusalStop(r.stopReason)) return rulesUnfinishedLine(rule);
    const made = madeEditsLine(writes);
    if (r.interrupted) return `${RUN_ENDED_EARLY_LINE} ${made}`;
    const unanswered = unansweredLine(r.stopReason, true);
    if (unanswered) return unanswered;
    if (summary) return summary;
    if (TRUNCATED_STOPS.has(r.stopReason)) return `${COMMAND_CUT_SHORT_LINE} ${made}`;
    return `${COMMAND_DONE_LINE} ${made}`;
  }
  // Nothing written, or the edits cancelled out.
  if (r.interrupted) return `${RUN_ENDED_EARLY_LINE} ${NO_CHANGES_LINE}`;
  // p9 last round (Y1): edits that cancelled out still count a never-counted
  // draft (the slot rule reads the writes), so no "not charged" then.
  const free = settlesFree(r) && !articleUsedSentence(r.articleUsed);
  // The unanswered question or plan ended the run, whatever was refused before it.
  const unanswered = unansweredLine(r.stopReason, false, free);
  if (unanswered) return withArticleUsed(unanswered, r.articleUsed);
  if (r.documentChanged !== true && (isRefusalStop(r.stopReason) || (Number(r.refusedEdits) || 0) > 0)) {
    return withArticleUsed(rulesRefusedLine(rule, free), r.articleUsed);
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
  // QA R10 M3: a typed run that kept edits with unconfirmed links taken off
  // says which.
  if ((Number(r.docWrites) || 0) > 0) return withUnlinkedLine(text, r.unlinked);
  // A chat (freeform) run whose edits were ALL refused and that wrote nothing:
  // never store the model's claim of an edit. Twin of the frontend's
  // freeformRefusedReply.
  if (r.documentChanged !== true && (Number(r.refusedEdits) || 0) > 0) {
    return freeformRefusedLine(r);
  }
  return text;
}

module.exports = {
  storedCommandReply, commandRunReply, claimsEdits, RULES_REFUSED_LINE, RULES_UNFINISHED_LINE, NO_CHANGES_LINE,
  FREEFORM_REFUSED_LINE, FREEFORM_SIZE_REFUSED_LINE, FREEFORM_LINK_CHANGED_LINE, FREEFORM_INVENTED_LINK_LINE,
  COMMAND_DONE_LINE, COMMAND_CUT_SHORT_LINE,
  RUN_ENDED_EARLY_LINE, STOPPED_LINE, UNDELIVERED_LEAD, REFUSAL_REASONS, refusalReasonText, rulesRefusedLine, rulesUnfinishedLine,
  runSummaryLine, namesEngineInternals, withoutEngineVocabulary, ENGINE_TERM_WORDS, ENGINE_COMMAND_LINE_RE,
  TRUNCATED_STOPS, KEPT_EDITS_STOPS, QUESTION_TIMEOUT_STOP, QUESTION_TIMEOUT_KEPT_LINE, QUESTION_TIMEOUT_NOTHING_LINE,
  PLAN_TIMEOUT_STOP, PLAN_TIMEOUT_KEPT_LINE, PLAN_TIMEOUT_NOTHING_LINE, NOT_CHARGED_TAIL, NOTHING_CHANGED_TAIL,
  settledFeeNote, FEE_NOTE_NO_NEW_LINKS, FEE_NOTE_NOTHING_NEW, FEE_NOTE_CHARGED,
  stoppedRunSummary, articleUsedSentence, ARTICLE_USED_FREE, ARTICLE_USED_MONTHLY,
  SAVE_FAILED_LEAD, unsavedRunLine, EDITS_FAILED_STOP, isRefusalStop,
  UNLINKED_LEAD, UNLINKED_TAIL_ONE, UNLINKED_TAIL_MANY, UNLINKED_MAX_NAMES, unlinkedLine, withUnlinkedLine,
};
