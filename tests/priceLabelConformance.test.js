/**
 * QA Nov 2026 (B42, B60, B81): every price LABEL in the editor must read the
 * same credit-cost key the server gates and charges with.
 *
 * Each price used to be looked up in two places that nothing tied together:
 * the inline toolbar showed the inlineAction price while the route charged the
 * chat price, and Import from URL charged 5 with no label at all. This test
 * reads the frontend's label keys from source and compares them with the
 * server's keys, so chat, slash commands, inline edit, image and import cannot
 * drift apart again.
 *
 * Source-level on purpose (the frontend is TypeScript in another repo): it
 * skips, loudly, when the frontend checkout is not next to the backend.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { COMMAND_BILLING, classifyAgentRun } = require('../src/config/agentBilling');
const { ACTIVE_ACTIONS } = require('../src/config/creditCosts');
const aiController = require('../src/controllers/aiController');
const { REPLY_ONLY_PRICE_KEY, replyOnlyChatCredits } = require('../src/config/creditRules');
const { computeSettlement } = require('../src/services/billing/computeSettlement');

const FE = path.resolve(__dirname, '../../suparank');
const read = (rel) => fs.readFileSync(path.join(FE, rel), 'utf8');
const feAvailable = fs.existsSync(path.join(FE, 'components/editor/commands/commandCost.ts'));
const skip = feAvailable ? false : 'frontend checkout not found next to the backend';

const routesSrc = fs.readFileSync(path.resolve(__dirname, '../src/routes/workspaceRoutes.js'), 'utf8');

/** The action key a route's credit gate reserves: rc('<featureKey>', estFixed(<expr>)) on the line of `routePath`. */
function routeEstimateExpr(routePath) {
  const line = routesSrc.split('\n').find((l) => l.includes(`${routePath}'`) && l.includes('router.post('));
  assert.ok(line, `route ${routePath} not found`);
  const m = line.match(/estFixed\(([^)]+)\)/);
  return m ? m[1].trim() : null;
}

function feConst(src, name) {
  const m = src.match(new RegExp(`export const ${name}\\s*=\\s*"([^"]+)"`));
  assert.ok(m, `frontend constant ${name} not found`);
  return m[1];
}

function feCommandMap(src) {
  const start = src.indexOf('export const COMMAND_COST_ACTION');
  assert.ok(start >= 0, 'COMMAND_COST_ACTION not found');
  const body = src.slice(src.indexOf('{', start) + 1, src.indexOf('};', start));
  const map = {};
  for (const m of body.matchAll(/^\s*(?:"([^"]+)"|([A-Za-z][\w-]*))\s*:\s*"([^"]+)"/gm)) {
    map[m[1] || m[2]] = m[3];
  }
  return map;
}

test('slash commands: every label key equals the key the agent run is billed with', { skip }, () => {
  const registrySrc = read('components/editor/commands/registry.ts');
  const map = feCommandMap(read('components/editor/commands/commandCost.ts'));
  assert.ok(Object.keys(map).length >= 10, 'parsed the command map');
  for (const [cmd, labelKey] of Object.entries(map)) {
    if (Object.prototype.hasOwnProperty.call(COMMAND_BILLING, cmd)) {
      assert.ok(ACTIVE_ACTIONS.includes(labelKey), `/${cmd} label key ${labelKey} is not a published price`);
      assert.equal(labelKey, COMMAND_BILLING[cmd], `/${cmd}: label reads ${labelKey}, server bills ${COMMAND_BILLING[cmd]}`);
      assert.equal(classifyAgentRun({ mode: 'sequential', commandName: cmd }, {}), COMMAND_BILLING[cmd]);
    } else {
      // QA B81 (R6): not an agent command. It is a chatMode command, which the
      // editor runs through /ai/chat with replyOnly: true; that turn writes
      // nothing and settles 0, and the route reserves the reply-only price. The
      // label read the ordinary chat price ("~2") and the run charged 0.
      assert.equal(labelKey, REPLY_ONLY_PRICE_KEY, `/${cmd} is not in COMMAND_BILLING, so it must be labelled with the reply-only chat price`);
      assert.match(registrySrc, new RegExp(`name: "${cmd}",[\\s\\S]*?chatMode: true`), `/${cmd} must be a chatMode command`);
    }
  }
  // And the other way round: a billed command must not be shown without a price.
  for (const cmd of Object.keys(COMMAND_BILLING)) {
    assert.ok(map[cmd], `/${cmd} is billed (${COMMAND_BILLING[cmd]}) but has no price label key in commandCost.ts`);
  }
});

test('inline edit: the toolbar label key is the key the route reserves and settles', { skip }, () => {
  const src = read('components/editor/commands/commandCost.ts');
  const labelKey = feConst(src, 'INLINE_COST_ACTION');
  assert.equal(typeof aiController.INLINE_EDIT_COST_ACTION, 'string');
  assert.equal(labelKey, aiController.INLINE_EDIT_COST_ACTION);
  // The inline price is composed (creditRules.inlineEditCredits, the chat
  // floor), not a Table 2 row: the route reserves that function, the handler
  // settles it, and tier-info publishes it under the label key.
  // Review: compare KEYS, never numbers or one particular wiring, so this
  // holds whichever way the inline price is expressed (a composed
  // creditRules.inlineEditCredits published under INLINE_EDIT_PRICE_KEY, or a
  // plain Table 2 row reserved with estFixed / the chat estimate).
  const creditRules = require('../src/config/creditRules');
  const line = routesSrc.split('\n').find((l) => l.includes("/ai/inline-edit'") && l.includes('router.post('));
  assert.ok(line, 'inline-edit route not found');
  assert.match(line, /rc\('[A-Za-z]+',\s*[A-Za-z]+/, 'the inline-edit route reserves credits');
  const fixed = line.match(/estFixed\('([^']+)'\)/);
  if (fixed) assert.equal(fixed[1], labelKey, 'route reserves a different key than the label reads');
  if (typeof creditRules.INLINE_EDIT_PRICE_KEY === 'string') {
    assert.equal(labelKey, creditRules.INLINE_EDIT_PRICE_KEY);
    const tierSrc = fs.readFileSync(path.resolve(__dirname, '../src/controllers/tierController.js'), 'utf8');
    assert.match(tierSrc, /creditCosts\[INLINE_EDIT_PRICE_KEY\]/, 'tier-info publishes the composed inline price under the label key');
  } else {
    assert.ok(ACTIVE_ACTIONS.includes(labelKey), `inline label key ${labelKey} is not a published price`);
  }
});

test('import from URL: the button label key is the key the route charges (B60)', { skip }, () => {
  const src = read('components/editor/commands/commandCost.ts');
  const labelKey = feConst(src, 'IMPORT_URL_COST_ACTION');
  assert.equal(routeEstimateExpr('/import-url'), `'${labelKey}'`);
  assert.ok(ACTIVE_ACTIONS.includes(labelKey));
  // The label is actually rendered: the modal takes it and the editor passes it.
  assert.match(read('components/editor/layout/ImportUrlModal.tsx'), /importLabel/);
  assert.match(read('components/editor/SupaEditor.tsx'), /importLabel=\{importButtonLabel\(creditCosts\)\}/);
  assert.match(read('components/NewArticleModal.tsx'), /importCostHint\(creditCosts\)/);
});

test('internal links: the button label key is the key the route charges (B102)', { skip }, () => {
  const src = read('components/editor/commands/commandCost.ts');
  const labelKey = feConst(src, 'INTERNAL_LINKS_COST_ACTION');
  assert.equal(routeEstimateExpr('/internal-links'), `'${labelKey}'`);
  assert.ok(ACTIVE_ACTIONS.includes(labelKey));
  // The label is actually rendered on the panel's button.
  assert.match(read('components/editor/sidebar/InternalLinksPanel.tsx'), /internalLinksButtonLabel\(creditCosts/);
});

test('one-shot image: the block label key is the key the route charges', { skip }, () => {
  const src = read('components/editor/blocks/ImageBlock.tsx');
  const keys = [...src.matchAll(/(?:costForAction|shapeForAction)\("([^"]+)"/g)].map((m) => m[1]);
  assert.ok(keys.length >= 1, 'ImageBlock reads a price key');
  for (const k of keys) assert.equal(`'${k}'`, routeEstimateExpr('/ai/generate-image'));
});

test('auto-write: the article label key is the class an auto-write run is billed as', { skip }, () => {
  const labelKey = feConst(read('components/editor/commands/commandCost.ts'), 'ARTICLE_COST_ACTION');
  assert.equal(labelKey, classifyAgentRun({ mode: 'freeform', intent: 'auto-write' }, {}));
  assert.ok(ACTIVE_ACTIONS.includes(labelKey));
});

test('reply-only chat (B81 R6): the label, the reservation and the settlement are one number', { skip }, () => {
  // The editor sends every chatMode command with replyOnly: true.
  assert.match(read('components/editor/layout/EditorChatBar.tsx'), /commandName: cmd\.name, replyOnly: true/);
  // The route reserves the reply-only price for such a turn.
  const line = routesSrc.split('\n').find((l) => l.includes("/ai/chat'") && l.includes('router.post('));
  assert.ok(line && /estChat/.test(line), 'the chat route reserves with estChat');
  assert.match(routesSrc, /replyOnly === true\s*\n?\s*\?\s*replyOnlyChatCredits\(/, 'estChat reserves the reply-only price for a replyOnly turn');
  // tier-info publishes it under the label key.
  const tierSrc = fs.readFileSync(path.resolve(__dirname, '../src/controllers/tierController.js'), 'utf8');
  assert.match(tierSrc, /creditCosts\[REPLY_ONLY_PRICE_KEY\] = replyOnlyChatCredits\(/);
  // And the settlement of such a turn (aiController.chat: wrote is false for replyOnly) is that price.
  for (const tier of ['free', 'standard']) {
    const { credits } = computeSettlement({ kind: 'chat', reserved: 2, wrote: false, tokens: 9000, tier });
    assert.equal(credits, replyOnlyChatCredits({ tier }));
  }
});
