'use strict';

/**
 * Reviewer test (QA B63/B70 follow-up): a slash command whose edits were all
 * refused by the engine's edit policy ends with stopReason "edits_refused".
 * Nothing was written, so the run settles at 0 credits, on every command
 * class and tier. Pure function: no database, no network.
 */

const test = require('node:test');
const assert = require('node:assert');

const { computeSettlement, isErrorStop } = require('../src/services/billing/computeSettlement');
const { resolveAgentRun, COMMAND_EDIT_POLICY, ENGINE_EDIT_POLICIES, NO_EDIT_POLICY } = require('../src/config/agentBilling');

test('a refused-forever command run charges 0 (zero document writes)', () => {
  for (const billingClass of ['fullDocPass', 'inlineAction']) {
    for (const tier of ['free', 'pro', undefined]) {
      const s = computeSettlement({ kind: 'agent', billingClass, reserved: 5, stopReason: 'edits_refused', wrote: false, tier });
      assert.deepStrictEqual(s, { credits: 0, reason: 'no_write', errored: false }, `${billingClass}/${tier}`);
    }
  }
});

test('the engine saying "document unchanged" also charges 0, even if a write event was seen', () => {
  const s = computeSettlement({ kind: 'agent', billingClass: 'fullDocPass', reserved: 5, stopReason: 'edits_refused', wrote: true, documentChanged: false });
  assert.strictEqual(s.credits, 0);
  assert.strictEqual(s.reason, 'no_net_change');
});

// ce10 Major 5 (owner rule): a run that could not finish is free, even when
// some of its edits reached the writer. It used to keep the normal charge.
test('edits_refused after some accepted edits could not finish: free (ce10 rule 2e)', () => {
  const s = computeSettlement({ kind: 'agent', billingClass: 'fullDocPass', reserved: 5, stopReason: 'edits_refused', wrote: true, documentChanged: true });
  assert.strictEqual(s.credits, 0);
  assert.strictEqual(s.reason, 'unfinished');
  assert.strictEqual(s.errored, false);
});

test('edits_refused is a clean stop, not an engine error', () => {
  assert.strictEqual(isErrorStop('edits_refused'), false);
});

test('"none" is never sent to the engine; every sent policy is one the engine knows', () => {
  for (const [name, policy] of Object.entries(COMMAND_EDIT_POLICY)) {
    const run = resolveAgentRun({ commandName: name, mode: 'sequential' }, null, new Set());
    if (!run.ok) continue;
    if (policy === NO_EDIT_POLICY) {
      assert.strictEqual(run.editPolicy, undefined, `/${name} must send no policy`);
      assert.ok(!('editPolicy' in JSON.parse(JSON.stringify(run))), `/${name}: the key is dropped on the wire`);
    } else {
      assert.ok(ENGINE_EDIT_POLICIES.includes(run.editPolicy), `/${name} sends ${run.editPolicy}`);
    }
  }
});

test('an instruction that does not answer the questions still removes AskUserTool only for the four commands', () => {
  const research = resolveAgentRun({ commandName: 'research', mode: 'sequential', instruction: 'make it good' }, null, new Set());
  assert.ok(research.ok);
  assert.ok(!research.allowedTools.includes('AskUserTool'));
  assert.ok(research.allowedTools.includes('EditTool'));
  const blank = resolveAgentRun({ commandName: 'research', mode: 'sequential', instruction: '   ' }, null, new Set());
  assert.ok(blank.allowedTools.includes('AskUserTool'), 'a blank instruction is no instruction');
  // QA R8 B53: /faq never asks, so a blank instruction changes nothing for it.
  const faq = resolveAgentRun({ commandName: 'faq', mode: 'sequential', instruction: '   ' }, null, new Set());
  assert.deepStrictEqual(faq.allowedTools, ['AddFAQ']);
  const opt = resolveAgentRun({ commandName: 'auto-optimize', mode: 'sequential', instruction: 'focus on headings' }, null, new Set());
  if (opt.ok) assert.ok(opt.allowedTools.includes('AskUserTool'), '/auto-optimize keeps its questions');
});
