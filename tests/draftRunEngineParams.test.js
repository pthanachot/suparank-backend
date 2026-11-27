'use strict';

// QA B64: what POST /ai/agent sends the engine for a plan draft run.
// "Write the draft" arrives from the editor as mode "sequential", no
// commandName, maxIterations 5. Forwarded as-is the engine ran its legacy
// sequential pipeline under a 5-iteration cap, so a 6-section draft ended
// "Turn limit reached". A draft run must select the engine's execute mode.
// QA R6 (N1): only the explicit draft actions are draft runs. A typed message
// on an article in execute mode used to be one, so a question wrote the draft.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const {
  resolveAgentRun, classifyAgentRun, engineAgentParams, isDraftRun, engineSessionMode, requestsDraft,
} = require('../src/config/agentBilling');

const draftContent = { mode: 'execute', activePlanId: 'plan-1', articleGeneratedPlanId: null };
const halfDoneContent = { mode: 'execute', activePlanId: 'plan-1', articleGeneratedPlanId: 'plan-1' };
const chatContent = { mode: 'chat', activePlanId: null };

test('plan-approve draft run is sent to the engine as execute mode', () => {
  const body = { goal: 'Write the full draft from the approved plan.', targetScore: 75, maxIterations: 5, mode: 'sequential' };
  const gate = resolveAgentRun(body, draftContent, []);
  assert.equal(gate.ok, true);
  const p = engineAgentParams(gate, draftContent, 5, body);
  assert.equal(p.mode, 'execute');
  assert.equal(p.draftRun, true);
  assert.notEqual(p.mode, 'sequential', 'sequential is the mode whose 5-iteration cap ended the draft early');
  // Price class unchanged.
  assert.equal(classifyAgentRun(body, draftContent), 'articleGenerate');
});

test('R6 N1: a typed message on an article in execute mode is not a draft run, and the engine gets chat mode', () => {
  for (const body of [
    { goal: 'Question only, do not edit anything: how many H2 headings are there?', mode: 'freeform' },
    { goal: 'Continue writing the draft.', mode: 'freeform' },
    { goal: 'no mode at all' },
  ]) {
    for (const content of [draftContent, halfDoneContent]) {
      const gate = resolveAgentRun(body, content, []);
      assert.equal(isDraftRun(gate, content, body), false, body.goal);
      assert.deepEqual(engineAgentParams(gate, content, 5, body), { mode: 'freeform', maxIterations: 5, draftRun: false });
      assert.equal(engineSessionMode(content, false), 'chat', 'ExecuteModeStrategy is never selected for it');
      assert.equal(classifyAgentRun(body, content), 'inlineAction', 'never the outline\'s article write');
    }
  }
});

test('R6 N1: the draft actions are Write the draft / Continue writing (mode execute), Auto-write and the old approve shape', () => {
  assert.equal(requestsDraft({ mode: 'execute' }), true);
  assert.equal(requestsDraft({ mode: ' Execute ' }), true);
  assert.equal(requestsDraft({ mode: 'freeform', intent: 'auto-write' }), true);
  assert.equal(requestsDraft({ mode: 'sequential' }), true);
  assert.equal(requestsDraft({ mode: 'sequential', commandName: 'grammar' }), false);
  assert.equal(requestsDraft({ mode: 'freeform' }), false);
  assert.equal(requestsDraft({}), false);
  assert.equal(requestsDraft(undefined), false);
  // Auto-write on an article in execute mode drafts its plan.
  const autoWrite = { goal: 'write it', mode: 'freeform', intent: 'auto-write' };
  assert.equal(engineAgentParams(resolveAgentRun(autoWrite, draftContent, []), draftContent, 5, autoWrite).mode, 'execute');
  // Only an article in execute mode gets execute mode, for a draft run only.
  assert.equal(engineSessionMode(draftContent, true), 'execute');
  assert.equal(engineSessionMode({ mode: 'plan' }, false), 'plan');
  assert.equal(engineSessionMode(chatContent, true), 'chat');
  assert.equal(engineSessionMode({}, false), 'chat');
});

test('a chat-mode run and a slash command are not draft runs', () => {
  const body = { goal: 'x', mode: 'freeform' };
  const chat = resolveAgentRun(body, chatContent, []);
  assert.deepEqual(engineAgentParams(chat, chatContent, 5, body), { mode: 'freeform', maxIterations: 5, draftRun: false });
  const cmdBody = { goal: 'x', mode: 'sequential', commandName: 'grammar' };
  const cmd = resolveAgentRun(cmdBody, halfDoneContent, []);
  assert.equal(cmd.ok, true);
  assert.equal(isDraftRun(cmd, halfDoneContent, cmdBody), false);
  assert.equal(engineAgentParams(cmd, halfDoneContent, 8, cmdBody).mode, 'sequential');
  assert.equal(engineAgentParams(cmd, halfDoneContent, 8, cmdBody).maxIterations, 8);
});

test('the controller forwards engineAgentParams to startAgent, not the raw request mode', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/controllers/aiController.js'), 'utf8');
  assert.match(src, /engineAgentParams\(runGate, content, safeIterations, req\.body\)/);
  assert.match(src, /startAgent\(\s*sessionId, goal, safeTargetScore, engineParams\.maxIterations, abortCtrl\.signal, enforcedTools, engineParams\.mode,/);
  // The engine session mode follows the same draft decision.
  assert.match(src, /const draftRun = isDraftRun\(runGate, content, req\.body\)/);
  assert.match(src, /setupSession\(content, \{ avatarId, reuseSession: isFreeform, memoryRun: isFreeform, draftRun \}\)/);
});

test('the editor draft body (mode "execute") is accepted, priced as freeform, and never more than before', () => {
  const body = { goal: 'Write the full draft from the approved plan.', targetScore: 75, maxIterations: 5, mode: 'execute' };
  const gate = resolveAgentRun(body, draftContent, []);
  assert.equal(gate.ok, true);
  assert.equal(gate.mode, 'freeform');
  assert.equal(gate.allowedTools, undefined);
  assert.equal(engineAgentParams(gate, draftContent, 5, body).mode, 'execute');
  // First draft: the plan's article write, as the sequential shape was.
  assert.equal(classifyAgentRun(body, draftContent), 'articleGenerate');
  // Continue after the article was produced: the cheap adjustment, as freeform Continue was.
  assert.equal(classifyAgentRun(body, halfDoneContent), 'inlineAction');
  assert.equal(engineAgentParams(gate, halfDoneContent, 5, body).mode, 'execute', 'Continue writing drafts the missing sections');
  // Outside execute mode the word buys nothing: an ordinary freeform run.
  const chat = resolveAgentRun(body, chatContent, []);
  assert.deepEqual(engineAgentParams(chat, chatContent, 5, body), { mode: 'freeform', maxIterations: 5, draftRun: false });
  assert.equal(classifyAgentRun(body, chatContent), 'inlineAction');
});
