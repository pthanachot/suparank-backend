'use strict';
/**
 * QA R8 N14: the stored row of a TYPED run (the editor's chat message, sent to
 * the agent route as mode "freeform").
 *
 * The writer typed "Add an FAQ section…" and the reply said "The FAQ section
 * has been added… and the unapproved internal links have been removed." over
 * an article with no FAQ. Two things reach this tier:
 *
 *  1. The engine now checks a typed run's closing words against the document
 *     and, when they claim a change it does not show, sends its own line as
 *     completion.closingSummary. The tap must store that line, not the claim.
 *  2. A typed run may no longer change a link the writer did not ask about or
 *     add one from nowhere. When that is all a run tried, the stored row (and
 *     the live bubble, its twin) says which, and how to ask for it.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'test-key';
const {
  storedCommandReply, NO_CHANGES_LINE,
  FREEFORM_REFUSED_LINE, FREEFORM_SIZE_REFUSED_LINE, FREEFORM_LINK_CHANGED_LINE, FREEFORM_INVENTED_LINK_LINE,
} = require('../src/services/commandRunReply');
const { makeUsageTap } = require('../src/controllers/aiController');

const CLAIM = 'The FAQ section has been added at the end of the article, and the unapproved internal links have been removed.';
const typed = (over = {}) => ({ commandRun: false, docWrites: 0, documentChanged: false, stopReason: 'done', refusedEdits: 0, ...over });

/** A typed run's stream: the model's narration, then the engine's completion. */
function tapOf(completion, docWrites = 0) {
  const tap = makeUsageTap();
  const send = (ev) => tap.addChunk(Buffer.from(`data: ${JSON.stringify(ev)}\n\n`));
  send({ type: 'agent_commentary', textDelta: CLAIM });
  send({ type: 'usage', usage: { input_tokens: 10, output_tokens: 5 } });
  for (let i = 0; i < docWrites; i++) send({ type: 'document_diff', documentContent: `# Doc ${i}` });
  send({ type: 'complete', completion });
  return tap;
}

/** What the agent handler stores for the run (aiController: storedCommandReply over the tap). */
function storedRow(tap) {
  const t = tap.snapshot();
  return storedCommandReply(typed({
    docWrites: t.docWrites, documentChanged: t.documentChanged, stopReason: t.stopReason,
    refusedEdits: t.refusedEdits, refusedReason: t.refusedReason, refusalRule: t.refusalRule,
    closingSummary: tap.closingSummary(),
  }), tap.finalAssistantText());
}

test('typed run: the engine\'s closing line is stored in place of a claim the article does not show', () => {
  // Nothing changed, and the model said the FAQ was added.
  const unchanged = tapOf({ stopReason: 'done', documentChanged: false, finalText: CLAIM, closingSummary: NO_CHANGES_LINE });
  assert.strictEqual(storedRow(unchanged), NO_CHANGES_LINE);
  // The run made other edits and added no text: the engine's line, with those edits kept.
  const line = 'I did not add the new text I described: this run added no text to the article. The edits it did make are in the article. Review them, then tell me again what to add.';
  const changed = tapOf({ stopReason: 'done', documentChanged: true, finalText: CLAIM, closingSummary: line }, 2);
  assert.strictEqual(storedRow(changed), line);
  // A true reply is the model's own (the engine sends no closing line).
  const truthful = tapOf({ stopReason: 'done', documentChanged: true, finalText: 'Added an FAQ section with three questions at the end.' }, 1);
  assert.strictEqual(storedRow(truthful), 'Added an FAQ section with three questions at the end.');
});

test('typed run: every edit refused by a link rule stores what was refused and how to ask for it', () => {
  const refused = (rule) => tapOf({ stopReason: 'done', documentChanged: false, refusedEdits: 3, refusalRule: rule, finalText: CLAIM, closingSummary: NO_CHANGES_LINE });
  assert.strictEqual(storedRow(refused('link_changed')), FREEFORM_LINK_CHANGED_LINE);
  assert.strictEqual(storedRow(refused('invented_link')), FREEFORM_INVENTED_LINK_LINE);
  // Any other rule keeps the plain line, and the size budget its own.
  assert.strictEqual(storedRow(refused('duplicate_text')), FREEFORM_REFUSED_LINE);
  assert.strictEqual(storedCommandReply(typed({ refusedEdits: 1, refusedReason: 'size', refusalRule: 'size' }), CLAIM), FREEFORM_SIZE_REFUSED_LINE);
  // A run that also landed an edit keeps its reply (the engine checked it).
  assert.strictEqual(storedCommandReply(typed({ refusedEdits: 1, refusalRule: 'link_changed', docWrites: 1, documentChanged: true }), 'Added the FAQ.'), 'Added the FAQ.');
  for (const line of [FREEFORM_LINK_CHANGED_LINE, FREEFORM_INVENTED_LINK_LINE]) {
    assert.ok(!/—/.test(line), 'no em dash in writer-facing copy');
    assert.ok(!/approved/i.test(line), 'a link is never called approved or unapproved');
  }
});

// The frontend and the engine are read from beside the backend when they are
// checked out there (the other mirror tests do the same).
const FE = path.join(__dirname, '../../suparank/components/editor/layout/EditorChatBar.tsx');
const WE = path.join(__dirname, '../../writing-engine/internal/engine/agent_reply.go');

test('the live bubble words the same refusals (frontend twin)', (t) => {
  if (!fs.existsSync(FE)) {
    console.log(`# SKIP frontend not found at ${FE}`);
    t.skip('frontend not checked out beside the backend');
    return;
  }
  const src = fs.readFileSync(FE, 'utf8');
  const constant = (name) => {
    const m = new RegExp(`export const ${name} = "((?:[^"\\\\]|\\\\.)*)";`).exec(src);
    assert.ok(m, `${name} not found`);
    return m[1];
  };
  assert.strictEqual(constant('FREEFORM_REFUSED_LINE'), FREEFORM_REFUSED_LINE);
  assert.strictEqual(constant('FREEFORM_SIZE_REFUSED_LINE'), FREEFORM_SIZE_REFUSED_LINE);
  assert.strictEqual(constant('FREEFORM_LINK_CHANGED_LINE'), FREEFORM_LINK_CHANGED_LINE);
  assert.strictEqual(constant('FREEFORM_INVENTED_LINK_LINE'), FREEFORM_INVENTED_LINK_LINE);
  assert.strictEqual(constant('NO_CHANGES_LINE'), NO_CHANGES_LINE);
});

test('the engine\'s line for a false claim over an unchanged article is NO_CHANGES_LINE (engine twin)', (t) => {
  if (!fs.existsSync(WE)) {
    console.log(`# SKIP writing engine not found at ${WE}`);
    t.skip('writing engine not checked out beside the backend');
    return;
  }
  const m = /const noChangesLine = "((?:[^"\\]|\\.)*)"/.exec(fs.readFileSync(WE, 'utf8'));
  assert.ok(m, 'noChangesLine not found');
  assert.strictEqual(m[1], NO_CHANGES_LINE);
});
