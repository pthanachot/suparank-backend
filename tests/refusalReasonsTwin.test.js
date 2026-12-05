'use strict';
/**
 * p9 review N4: the live chat (frontend) and the stored thread row (backend)
 * word a command run's ending with hand-kept twin tables. A key or a sentence
 * changed on one side only would make a reload read differently from the live
 * chat. Same monorepo layout as the other mirror tests (locales.test.js,
 * agentBilling CONFORMANCE): the frontend is read from ../../suparank.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const {
  REFUSAL_REASONS, ENGINE_TERM_WORDS, TRUNCATED_STOPS,
  QUESTION_TIMEOUT_STOP, QUESTION_TIMEOUT_KEPT_LINE, QUESTION_TIMEOUT_NOTHING_LINE,
  PLAN_TIMEOUT_STOP, PLAN_TIMEOUT_KEPT_LINE, PLAN_TIMEOUT_NOTHING_LINE, NOT_CHARGED_TAIL, NOTHING_CHANGED_TAIL,
  FEE_NOTE_NO_NEW_LINKS, FEE_NOTE_NOTHING_NEW, FEE_NOTE_CHARGED,
  STOPPED_LINE, ARTICLE_USED_FREE, ARTICLE_USED_MONTHLY, stoppedRunSummary,
} = require('../src/services/commandRunReply');
const AiThreadMessage = require('../src/models/AiThreadMessage');

const FE = path.join(__dirname, '../../suparank/components/editor/layout');
const read = (file) => fs.readFileSync(path.join(FE, file), 'utf8');
// The frontend is not always checked out beside the backend (CI): say so
// loudly instead of failing, like locales.test.js.
const haveFrontend = fs.existsSync(path.join(FE, 'refusalReason.ts'));
function frontendOrSkip(t) {
  if (haveFrontend) return true;
  console.log(`# SKIP frontend twin tables not found at ${FE}`);
  t.skip('frontend not checked out beside the backend');
  return false;
}

/** The body of `export const NAME … = { … };` in a TS file. */
function block(src, name) {
  const at = src.indexOf(`export const ${name}`);
  assert.ok(at >= 0, `${name} not found`);
  const open = src.indexOf('{', src.indexOf('=', at));
  const close = src.indexOf('\n};', open);
  return src.slice(open + 1, close);
}

test('REFUSAL_REASONS: same rules, same sentences, live and stored', (t) => {
  if (!frontendOrSkip(t)) return;
  const fe = {};
  for (const m of block(read('refusalReason.ts'), 'REFUSAL_REASONS').matchAll(/^\s+([a-z_]+):\s*"((?:[^"\\]|\\.)*)",?\s*$/gm)) {
    fe[m[1]] = m[2];
  }
  assert.deepStrictEqual(Object.keys(fe).sort(), Object.keys(REFUSAL_REASONS).sort(), 'rule keys differ');
  for (const [rule, sentence] of Object.entries(REFUSAL_REASONS)) assert.strictEqual(fe[rule], sentence, `${rule} is worded differently`);
});

test('ENGINE_TERM_WORDS: same engine names, same plain words, live and stored', (t) => {
  if (!frontendOrSkip(t)) return;
  const fe = {};
  for (const m of block(read('commentaryPolicy.ts'), 'ENGINE_TERM_WORDS').matchAll(/^\s+(\w+):\s*\["([^"]+)",\s*(true|false)\],?\s*$/gm)) {
    fe[m[1]] = [m[2], m[3] === 'true'];
  }
  assert.deepStrictEqual(Object.keys(fe).sort(), Object.keys(ENGINE_TERM_WORDS).sort(), 'engine names differ');
  for (const [name, words] of Object.entries(ENGINE_TERM_WORDS)) assert.deepStrictEqual(fe[name], words, `${name} reads differently`);
});

test('the unanswered endings (phase p4 clarify_timeout, plan_timeout), the charge tails and the cut-short stops match', (t) => {
  if (!frontendOrSkip(t)) return;
  const constantIn = (src) => (name) => {
    const m = new RegExp(`export const ${name} = "((?:[^"\\\\]|\\\\.)*)";`).exec(src);
    assert.ok(m, `${name} not found`);
    return m[1];
  };
  const constant = constantIn(read('EditorChatBar.tsx'));
  assert.strictEqual(constant('QUESTION_TIMEOUT_STOP'), QUESTION_TIMEOUT_STOP);
  assert.strictEqual(constant('QUESTION_TIMEOUT_KEPT_LINE'), QUESTION_TIMEOUT_KEPT_LINE);
  assert.strictEqual(constant('QUESTION_TIMEOUT_NOTHING_LINE'), QUESTION_TIMEOUT_NOTHING_LINE);
  assert.strictEqual(constant('PLAN_TIMEOUT_STOP'), PLAN_TIMEOUT_STOP);
  assert.strictEqual(constant('PLAN_TIMEOUT_KEPT_LINE'), PLAN_TIMEOUT_KEPT_LINE);
  assert.strictEqual(constant('PLAN_TIMEOUT_NOTHING_LINE'), PLAN_TIMEOUT_NOTHING_LINE);
  // p9 verify V8: the "not charged" ending and the one without the claim.
  const reason = constantIn(read('refusalReason.ts'));
  assert.strictEqual(reason('NOT_CHARGED_TAIL'), NOT_CHARGED_TAIL);
  assert.strictEqual(reason('NOTHING_CHANGED_TAIL'), NOTHING_CHANGED_TAIL);
  const codes = [...read('truncation.ts').matchAll(/^\s+"([a-z_]+)",/gm)].map((m) => m[1]).sort();
  assert.deepStrictEqual(codes, [...TRUNCATED_STOPS].sort(), 'TRUNCATION_CODES and TRUNCATED_STOPS differ');
  // QA R9 (G3): the failed-edits stop, worded like edits_refused on both sides.
  const { EDITS_FAILED_STOP } = require('../src/services/commandRunReply');
  assert.strictEqual(reason('EDITS_FAILED_STOP'), EDITS_FAILED_STOP);
  assert.match(read('refusalReason.ts'), /return stopReason === "edits_refused" \|\| stopReason === EDITS_FAILED_STOP;/);
});

test('the B81 fee sentence (live note, stored row) is built from the same parts', (t) => {
  if (!frontendOrSkip(t)) return;
  // QA R5 integration (F9): frontend components/editor/runOutcome.ts
  // settledFeeNote and commandRunReply.js settledFeeNote.
  const src = read('../runOutcome.ts');
  const fee = (name) => {
    const m = new RegExp(`export const ${name} = "((?:[^"\\\\]|\\\\.)*)";`).exec(src);
    assert.ok(m, `${name} not found`);
    return m[1];
  };
  assert.strictEqual(fee('FEE_NOTE_NO_NEW_LINKS'), FEE_NOTE_NO_NEW_LINKS);
  assert.strictEqual(fee('FEE_NOTE_NOTHING_NEW'), FEE_NOTE_NOTHING_NEW);
  assert.strictEqual(fee('FEE_NOTE_CHARGED'), FEE_NOTE_CHARGED);
  assert.match(src, /return `\$\{what\}, \$\{FEE_NOTE_CHARGED\} \$\{s\.charged\} credit\$\{s\.charged === 1 \? "" : "s"\}, not \$\{s\.full\}\.`;/,
    'the frontend assembles the sentence as the backend does');
});

test('a stopped typed run: the stored row and meta the editor words (p9 follow-up E7, last round Y5)', (t) => {
  if (!frontendOrSkip(t)) return;
  // p9 last round (Y5): the backend stores reported speech for the model and
  // meta.stopped; the editor builds the writer's line (runOutcome.ts
  // stoppedRunLine, live and in the history via stoppedLineOfRow). So the
  // twins are the meta.stopped kinds, and the row must be a "(run summary: …)"
  // line the history maps (EditorChatBar RUN_SUMMARY_RE), never shown raw.
  const src = read('../runOutcome.ts');
  const constant = (name) => {
    const m = new RegExp(`export const ${name} = "((?:[^"\\\\]|\\\\.)*)";`).exec(src);
    assert.ok(m, `${name} not found`);
    return m[1];
  };
  // A command's stopped line (STOPPED_LINE) is the editor's "nothing" lead.
  assert.strictEqual(constant('STOPPED_NOTHING_LINE'), STOPPED_LINE);
  const kinds = /export const STOPPED_KINDS = \[([^\]]*)\] as const;/.exec(src);
  assert.ok(kinds, 'STOPPED_KINDS not found');
  const feKinds = [...kinds[1].matchAll(/"([a-z]+)"/g)].map((m) => m[1]).sort();
  assert.deepStrictEqual(feKinds, [...AiThreadMessage.schema.path('meta.stopped').enumValues].sort(), 'meta.stopped kinds differ');
  assert.match(src, /\(STOPPED_KINDS as readonly unknown\[\]\)\.includes\(kind\)/, 'stoppedLineOfRow reads the kinds from STOPPED_KINDS');
  const re = /const RUN_SUMMARY_RE = \/(.+)\/;/.exec(read('EditorChatBar.tsx'));
  assert.ok(re, 'RUN_SUMMARY_RE not found');
  const runSummary = new RegExp(re[1]);
  for (const row of [stoppedRunSummary({ kept: true, docWrites: 2 }), stoppedRunSummary({ kept: false, planning: true }), stoppedRunSummary({ kept: false })]) {
    assert.match(row, runSummary, `${row} is not a run summary the history maps`);
    assert.doesNotMatch(row, /charged|credit/i, 'no charge sentence in the model\'s memory');
  }
});

test('a run that used one of the writer\'s articles says so, live and stored (p9 last round, Y1)', (t) => {
  if (!frontendOrSkip(t)) return;
  // Frontend runOutcome.ts ARTICLE_USED_* / withArticleUsed and
  // commandRunReply.js ARTICLE_USED_* / withArticleUsed; the kinds on the wire
  // (Stop answer, `article_used`, meta.articleUsed) are the model's enum.
  const src = read('../runOutcome.ts');
  const constant = (name) => {
    const m = new RegExp(`export const ${name} = "((?:[^"\\\\]|\\\\.)*)";`).exec(src);
    assert.ok(m, `${name} not found`);
    return m[1];
  };
  assert.strictEqual(constant('ARTICLE_USED_FREE'), ARTICLE_USED_FREE);
  assert.strictEqual(constant('ARTICLE_USED_MONTHLY'), ARTICLE_USED_MONTHLY);
  assert.match(src, /return used \? `\$\{line\} \$\{used\}` : line;/, 'the frontend appends the sentence as the backend does');
  const type = /export type ArticleUsed = ([^;]+);/.exec(src);
  assert.ok(type, 'ArticleUsed not found');
  const feKinds = [...type[1].matchAll(/"([a-z]+)"/g)].map((m) => m[1]).sort();
  assert.deepStrictEqual(feKinds, [...AiThreadMessage.schema.path('meta.articleUsed').enumValues].sort(), 'article kinds differ');
});

test('edits that could not be saved read the same live and stored, and the lock copy is the editor\'s (QA R8 N19)', (t) => {
  if (!frontendOrSkip(t)) return;
  const { SAVE_FAILED_LEAD, unsavedRunLine } = require('../src/services/commandRunReply');
  const aiRunLock = require('../src/services/aiRunLock');
  const constant = (src, name) => {
    const m = new RegExp(`export const ${name} = "((?:[^"\\\\]|\\\\.)*)";`).exec(src);
    assert.ok(m, `${name} not found`);
    return m[1];
  };
  const outcome = read('../runOutcome.ts');
  assert.strictEqual(constant(outcome, 'SAVE_FAILED_LEAD'), SAVE_FAILED_LEAD);
  // The stored row's charge sentences are the live chat's (stoppedChargeSentence).
  assert.strictEqual(unsavedRunLine(0), `${SAVE_FAILED_LEAD} ${constant(outcome, 'STOPPED_NOT_CHARGED')}`);
  assert.strictEqual(unsavedRunLine(2), `${SAVE_FAILED_LEAD} ${constant(outcome, 'STOPPED_CHARGED_LEAD')} 2 credits for this run.`);
  // The other tab's banner and the server's 409 say the same thing.
  assert.strictEqual(constant(read('../hooks/useAutoSave.ts'), 'AI_LOCKED_ELSEWHERE_MESSAGE'), aiRunLock.MESSAGE);
  // QA R9 4: the next step of the server-built message is the live chat's.
  assert.strictEqual(constant(outcome, 'SAVE_FAILED_NEXT'), require('../src/services/runEnd').SAVE_FAILED_NEXT);
});

// QA R9 4: the stop reasons the editor's twin sets know (layout/runEnd.ts).
test('the run_end states and stop sets are the editor\'s (QA R9 4)', (t) => {
  if (!frontendOrSkip(t)) return;
  const src = read('runEnd.ts');
  const list = (name) => {
    const m = new RegExp(`export const ${name}[^=]*= \\[([^\\]]*)\\]`).exec(src);
    assert.ok(m, `${name} not found`);
    return [...m[1].matchAll(/"([a-z_]+)"/g)].map((x) => x[1]).sort();
  };
  const runEnd = require('../src/services/runEnd');
  assert.deepStrictEqual(list('RUN_END_STATES'), [...runEnd.RUN_END_STATES].sort());
  assert.deepStrictEqual(list('RUN_STATES'), [...runEnd.RUN_STATES].sort());
  assert.deepStrictEqual(list('RUN_STATES'), [...AiThreadMessage.schema.path('meta.runState').enumValues].sort());
});

test('QA R10 M3: the unlinked line is built from the same parts, live and stored', (t) => {
  if (!frontendOrSkip(t)) return;
  const {
    UNLINKED_LEAD, UNLINKED_TAIL_ONE, UNLINKED_TAIL_MANY, UNLINKED_MAX_NAMES,
  } = require('../src/services/commandRunReply');
  const src = read('EditorChatBar.tsx');
  const constant = (name) => {
    const m = new RegExp(`export const ${name} = "((?:[^"\\\\]|\\\\.)*)";`).exec(src);
    assert.ok(m, `${name} not found`);
    return m[1];
  };
  assert.strictEqual(constant('UNLINKED_LEAD'), UNLINKED_LEAD);
  assert.strictEqual(constant('UNLINKED_TAIL_ONE'), UNLINKED_TAIL_ONE);
  assert.strictEqual(constant('UNLINKED_TAIL_MANY'), UNLINKED_TAIL_MANY);
  const max = /export const UNLINKED_MAX_NAMES = (\d+);/.exec(src);
  assert.ok(max, 'UNLINKED_MAX_NAMES not found');
  assert.strictEqual(Number(max[1]), UNLINKED_MAX_NAMES);
  // The same joins and the same "already says unlinked" rule.
  assert.ok(src.includes('if (more > 0) joined = `${shown.join(", ")} and ${more} more`;'), 'the "and N more" join differs');
  assert.ok(src.includes('else if (shown.length > 1) joined = `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;'), 'the "A, B and C" join differs');
  assert.ok(src.includes('return `${UNLINKED_LEAD} ${joined} ${list.length === 1 ? UNLINKED_TAIL_ONE : UNLINKED_TAIL_MANY}`;'), 'the sentence is assembled differently');
  assert.ok(src.includes('if (!line || /\\bunlinked\\b/i.test(s)) return s;'), 'the repeat rule differs');
});

test('QA R11 C2: a cut-off run\'s stored summary is hidden like any run summary, and never reads "Done!"', (t) => {
  if (!frontendOrSkip(t)) return;
  const { runSummaryLine } = require('../src/services/commandRunReply');
  const src = read('EditorChatBar.tsx');
  // The editor hides a "(run summary: …)" row by this expression and shows
  // silentRunLine for it: a cut-off run's summary must still match it.
  const re = /const RUN_SUMMARY_RE = \/(.+)\/;/.exec(src);
  assert.ok(re, 'RUN_SUMMARY_RE not found');
  const feRe = new RegExp(re[1]);
  for (const stop of TRUNCATED_STOPS) {
    assert.match(runSummaryLine(9, stop), feRe, `${stop}: the editor would show the raw summary`);
    assert.match(runSummaryLine(0, stop), feRe);
  }
  // The editor words a cut-off run by the same stop set (TRUNCATION_CODES,
  // compared above), with its partial line, not FREEFORM_DONE_LINE.
  assert.match(src, /export const FREEFORM_PARTIAL_LINE = "[^"!]+";/);
  assert.ok(src.includes('return c && isTruncationCode(c.stopReason) ? FREEFORM_PARTIAL_LINE : FREEFORM_DONE_LINE;'), 'silentRunLine no longer checks the stop');
});
