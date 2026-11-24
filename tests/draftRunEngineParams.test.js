'use strict';

// QA B64: what POST /ai/agent sends the engine for a plan draft run.
// "Write the draft" arrives from the editor as mode "sequential", no
// commandName, maxIterations 5. Forwarded as-is the engine ran its legacy
// sequential pipeline under a 5-iteration cap, so a 6-section draft ended
// "Turn limit reached". A draft run must select the engine's execute mode.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const {
  resolveAgentRun, classifyAgentRun, engineAgentParams, isDraftRun,
} = require('../src/config/agentBilling');

const draftContent = { mode: 'execute', activePlanId: 'plan-1', articleGeneratedPlanId: null };
const halfDoneContent = { mode: 'execute', activePlanId: 'plan-1', articleGeneratedPlanId: 'plan-1' };
const chatContent = { mode: 'chat', activePlanId: null };

test('plan-approve draft run is sent to the engine as execute mode', () => {
  const body = { goal: 'Write the full draft from the approved plan.', targetScore: 75, maxIterations: 5, mode: 'sequential' };
  const gate = resolveAgentRun(body, draftContent, []);
  assert.equal(gate.ok, true);
  const p = engineAgentParams(gate, draftContent, 5);
  assert.equal(p.mode, 'execute');
  assert.equal(p.draftRun, true);
  assert.notEqual(p.mode, 'sequential', 'sequential is the mode whose 5-iteration cap ended the draft early');
  // Price class unchanged.
  assert.equal(classifyAgentRun(body, draftContent), 'articleGenerate');
});

test('Continue (freeform body, no intent) on an unfinished draft is an execute run', () => {
  const body = { goal: 'Continue writing the draft.', mode: 'freeform' };
  for (const content of [draftContent, halfDoneContent]) {
    const gate = resolveAgentRun(body, content, []);
    const p = engineAgentParams(gate, content, 5);
    assert.equal(p.mode, 'execute');
  }
});

test('a chat-mode run and a slash command are not draft runs', () => {
  const chat = resolveAgentRun({ goal: 'x', mode: 'freeform' }, chatContent, []);
  assert.deepEqual(engineAgentParams(chat, chatContent, 5), { mode: 'freeform', maxIterations: 5, draftRun: false });
  const cmd = resolveAgentRun({ goal: 'x', mode: 'sequential', commandName: 'grammar' }, halfDoneContent, []);
  assert.equal(cmd.ok, true);
  assert.equal(isDraftRun(cmd, halfDoneContent), false);
  assert.equal(engineAgentParams(cmd, halfDoneContent, 8).mode, 'sequential');
  assert.equal(engineAgentParams(cmd, halfDoneContent, 8).maxIterations, 8);
});

test('the controller forwards engineAgentParams to startAgent, not the raw request mode', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/controllers/aiController.js'), 'utf8');
  assert.match(src, /engineAgentParams\(runGate, content, safeIterations\)/);
  assert.match(src, /startAgent\(\s*sessionId, goal, safeTargetScore, engineParams\.maxIterations, abortCtrl\.signal, enforcedTools, engineParams\.mode,/);
});

test('the editor draft body (mode "execute") is accepted, priced as freeform, and never more than before', () => {
  const body = { goal: 'Write the full draft from the approved plan.', targetScore: 75, maxIterations: 5, mode: 'execute' };
  const gate = resolveAgentRun(body, draftContent, []);
  assert.equal(gate.ok, true);
  assert.equal(gate.mode, 'freeform');
  assert.equal(gate.allowedTools, undefined);
  assert.equal(engineAgentParams(gate, draftContent, 5).mode, 'execute');
  // First draft: the plan's article write, as the sequential shape was.
  assert.equal(classifyAgentRun(body, draftContent), 'articleGenerate');
  // Continue after the article was produced: the cheap adjustment, as freeform Continue was.
  assert.equal(classifyAgentRun(body, halfDoneContent), 'inlineAction');
  // Outside execute mode the word buys nothing: an ordinary freeform run.
  const chat = resolveAgentRun(body, chatContent, []);
  assert.deepEqual(engineAgentParams(chat, chatContent, 5), { mode: 'freeform', maxIterations: 5, draftRun: false });
  assert.equal(classifyAgentRun(body, chatContent), 'inlineAction');
});
