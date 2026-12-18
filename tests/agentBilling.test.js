/**
 * Phase 6 (money#1) — agent-run billing classification + article count-gate.
 *
 * AT-1 (PRIMARY): the honest write path — auto-write intent / unknown command —
 * classifies articleGenerate and HARD-BLOCKS past the article allowance,
 * regardless of credit balance. AT-2 (backstop): spoofing down lands on finite
 * pools; unknown commands land on the expensive, count-gated action.
 *
 * Conformance: every agent-invoking slash command in the frontend registry MUST
 * have a billing classification — this test parses registry.ts from the monorepo
 * and fails CI when a new command ships unclassified.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  COMMAND_BILLING, COMMAND_TOOLS, COMMAND_IMAGE_PASS, COMMAND_IMAGE_BUDGET,
  IMAGE_BUDGET_PER_RUN, DEFAULT_DISABLED_AGENT_COMMANDS,
  classifyAgentRun, resolveAgentRun, canonicalMode,
} = require('../src/config/agentBilling');
const { CREDIT_COSTS } = require('../src/config/creditCosts');
const { resolveCredits } = require('../src/config/creditRules');
const tierService = require('../src/services/tierService');
const UsageTracker = require('../src/models/UsageTracker');
const UserUsageTracker = require('../src/models/UserUsageTracker');
const aiController = require('../src/controllers/aiController');

// ─── Classification ─────────────────────────────────────────

test('AT-1a: honest write paths classify articleGenerate', () => {
  assert.equal(classifyAgentRun({ mode: 'freeform', intent: 'auto-write' }), 'articleGenerate');
  assert.equal(classifyAgentRun({ intent: 'auto-write' }), 'articleGenerate'); // mode defaults freeform
  // Default-to-expensive: sequential without/with unknown command
  assert.equal(classifyAgentRun({ mode: 'sequential' }), 'articleGenerate');
  assert.equal(classifyAgentRun({ mode: 'sequential', commandName: 'tighten-intro' }), 'articleGenerate');
});

test('known slash commands classify as their mapped edit-pass action', () => {
  assert.equal(classifyAgentRun({ mode: 'sequential', commandName: 'auto-optimize' }), 'fullDocPass');
  assert.equal(classifyAgentRun({ mode: 'sequential', commandName: 'grammar' }), 'inlineAction');
  assert.equal(classifyAgentRun({ mode: 'sequential', commandName: 'image' }), 'imageGenerate');
});

test('plain freeform (chat-style) classifies inlineAction', () => {
  assert.equal(classifyAgentRun({ mode: 'freeform' }), 'inlineAction');
  assert.equal(classifyAgentRun({}), 'inlineAction');
});

test('every COMMAND_BILLING value is a valid ACTIVE creditCosts action', () => {
  for (const [cmd, action] of Object.entries(COMMAND_BILLING)) {
    assert.ok(CREDIT_COSTS[action], `${cmd} → ${action} exists`);
    assert.equal(CREDIT_COSTS[action].active, true, `${cmd} → ${action} is active`);
    assert.doesNotThrow(() => resolveCredits(action, { tier: 'professional' }));
  }
});

// ─── Registry conformance (anti-drift CI guard) ─────────────

test('CONFORMANCE: every agent-invoking slash command in the frontend registry is classified', () => {
  const registryPath = path.resolve(
    __dirname, '../../suparank/components/editor/commands/registry.ts'
  );
  const src = fs.readFileSync(registryPath, 'utf8');

  // Parse command objects: capture name + whether the entry has agentGoal /
  // action / chatMode. Object entries are `{ name: "x", ... }` at one level.
  const entries = [];
  const nameRe = /name:\s*"([^"]+)"/g;
  let m;
  while ((m = nameRe.exec(src)) !== null) {
    // Slice this entry: from the name to the next `name:` (or EOF).
    const start = m.index;
    const next = src.indexOf('name: "', nameRe.lastIndex);
    const chunk = src.slice(start, next === -1 ? src.length : next);
    const toolsMatches = [...chunk.matchAll(/allowedTools:\s*\[([^\]]*)\]/g)];
    entries.push({
      name: m[1],
      hasAgentGoal: /agentGoal:/.test(chunk),
      hasAction: /\baction:\s*"/.test(chunk),
      isChatMode: /chatMode:\s*true/.test(chunk),
      toolsCount: toolsMatches.length,
      allowedTools: toolsMatches[0]
        ? toolsMatches[0][1].match(/"([^"]+)"/g)?.map((s) => s.slice(1, -1)) ?? []
        : null,
    });
  }
  assert.ok(entries.length >= 10, `registry parse sanity (found ${entries.length} commands)`);

  const agentInvoking = entries.filter((e) => e.hasAgentGoal && !e.hasAction && !e.isChatMode);
  assert.ok(agentInvoking.length >= 5, 'found agent-invoking commands');

  const unclassified = agentInvoking.filter((e) => !COMMAND_BILLING[e.name]).map((e) => e.name);
  assert.deepEqual(unclassified, [],
    `New slash command(s) shipped without a billing classification in ` +
    `backend/src/config/agentBilling.js: ${unclassified.join(', ')}. ` +
    `Add each to COMMAND_BILLING (falls back to articleGenerate: an article slot at runtime).`);

  // And no zombie entries: everything classified still exists in the registry
  // (or is intentionally absent — keep the map honest).
  const registryNames = new Set(entries.map((e) => e.name));
  const zombies = Object.keys(COMMAND_BILLING).filter((c) => !registryNames.has(c));
  assert.deepEqual(zombies, [], `COMMAND_BILLING entries with no registry command: ${zombies.join(', ')}`);

  // Phase 2: per-command tool-whitelist parity. The backend OVERWRITES the
  // request's allowedTools from COMMAND_TOOLS, so a drifted mirror silently
  // changes what a command can do — parity is a hard requirement.
  for (const e of agentInvoking) {
    // Chunker sanity: the naive name→name slicing corrupts silently if a
    // prompt ever contains `name: "` or a second allowedTools — fail loudly.
    assert.equal(e.toolsCount, 1,
      `${e.name}: expected exactly one allowedTools in its registry chunk, found ${e.toolsCount} (chunk parser corrupted?)`);
    assert.deepEqual(COMMAND_TOOLS[e.name], e.allowedTools,
      `${e.name}: backend COMMAND_TOOLS drifted from the frontend registry`);
  }
  // No zombie tool entries either.
  const toolZombies = Object.keys(COMMAND_TOOLS).filter((c) => !registryNames.has(c));
  assert.deepEqual(toolZombies, [], `COMMAND_TOOLS entries with no registry command: ${toolZombies.join(', ')}`);

  // Phase 2: the server-side disabled default mirrors the frontend's compiled
  // default (NEXT_PUBLIC_DISABLED_COMMANDS fallback literal).
  // Anchored on the .split( that follows, so it matches the CODE and not a
  // doc comment quoting the same expression (which it did, silently reading
  // the ellipsis in prose as the default list).
  const feDefault = src.match(
    /process\.env\.NEXT_PUBLIC_DISABLED_COMMANDS \?\? "([^"]+)"\)\s*\n\s*\.split\(/
  );
  assert.ok(feDefault, 'found the frontend disabled-commands default literal');
  assert.deepEqual([...DEFAULT_DISABLED_AGENT_COMMANDS], feDefault[1].split(','),
    'DEFAULT_DISABLED_AGENT_COMMANDS drifted from the frontend registry default');
});

// ─── Phase 2: resolveAgentRun (server-side run gate) ────────

const planWriteContent = { mode: 'execute', activePlanId: 'p1', articleGeneratedPlanId: null };

test('resolveAgentRun: freeform never forwards tools, whatever the body claims', () => {
  const gate = resolveAgentRun(
    { mode: 'freeform', allowedTools: ['ImageGenTool', 'WriteTool'] }, null, []);
  assert.equal(gate.ok, true);
  assert.equal(gate.allowedTools, undefined);
});

test('resolveAgentRun: known command gets the SERVER whitelist — the body list is ignored', () => {
  // The underpay shape: cheap commandName + expensive tools in the body.
  const gate = resolveAgentRun(
    { mode: 'sequential', commandName: 'grammar', allowedTools: ['AskUserTool', 'ImageSearchTool', 'ImageGenTool', 'EditTool'] },
    null, []);
  assert.equal(gate.ok, true);
  assert.deepEqual(gate.allowedTools, ['EditTool']);
});

test('resolveAgentRun: unknown sequential commandName is refused 400', () => {
  const gate = resolveAgentRun({ mode: 'sequential', commandName: 'spoofed-cmd' }, null, []);
  assert.deepEqual([gate.ok, gate.status, gate.code], [false, 400, 'UNKNOWN_COMMAND']);
});

test('resolveAgentRun: a disabled command is refused 403, an enabled one is not', () => {
  const off = resolveAgentRun({ mode: 'sequential', commandName: 'image' }, null);
  assert.deepEqual([off.ok, off.status, off.code], [false, 403, 'COMMAND_DISABLED']);

  const on = resolveAgentRun({ mode: 'sequential', commandName: 'grammar' }, null);
  assert.equal(on.ok, true);
  assert.deepEqual(on.allowedTools, ['EditTool']);

  // Admin-ENABLED at runtime: /image runs with its exact registry whitelist
  // and no deploy. This is the switch that turns the command on once its
  // price and IMAGE_BUDGET_PER_RUN agree.
  const enabled = resolveAgentRun({ mode: 'sequential', commandName: 'image' }, null, []);
  assert.equal(enabled.ok, true);
  assert.deepEqual(enabled.allowedTools, ['AskUserTool', 'ImageSearchTool', 'ImageGenTool', 'EditTool']);
  assert.equal(enabled.imagePass, false, 'enabling the command must not enable the autonomous pass');
});

test('resolveAgentRun: no-command sequential is legal ONLY for the plan-approve write', () => {
  // The handleApprovePlan shape: sequential, no commandName, no allowedTools.
  const planWrite = resolveAgentRun({ mode: 'sequential' }, planWriteContent, []);
  assert.equal(planWrite.ok, true);
  assert.equal(planWrite.allowedTools, undefined); // engine-nil = whole-article governance

  // Same body without the server-side plan state: crafted request, refused.
  const crafted = resolveAgentRun({ mode: 'sequential' }, { mode: 'draft' }, []);
  assert.deepEqual([crafted.ok, crafted.status, crafted.code], [false, 400, 'UNKNOWN_COMMAND']);

  // A plan that already produced its article no longer opens the door.
  const spent = resolveAgentRun({ mode: 'sequential' },
    { mode: 'execute', activePlanId: 'p1', articleGeneratedPlanId: 'p1' }, []);
  assert.equal(spent.ok, false);
});

// commandName is caller-controlled and reaches the gate verbatim through the
// Next proxy. A bare TABLE[name] lookup resolves Object.prototype keys, and a
// bare .includes() compares non-strings by identity. Left open, these are the
// exact bypass this gate exists to close:
//   "constructor"  → whitelist = the Object function → JSON.stringify drops it
//                    → engine sees NO whitelist = unrestricted whole-article
//                    governance, while the billing classifier throws and the
//                    credit gate fails open (free run, no article slot).
//   ["image"]      → coerces to "image" on lookup, but !== "image" in the
//                    disabled list → walks through the 403 with ImageGenTool.
// resolveAgentRun and classifyAgentRun derive OPPOSITE defaults from `mode`
// ("not sequential ⇒ freeform" vs "not freeform ⇒ command"), so any value that
// is neither literal landed in the lenient half of both: billed as a slash
// command while skipping slash-command enforcement, then dispatched by the
// engine's exact-match comparison to the freeform agent.
test('canonicalMode: one reading of mode across both consumers', () => {
  assert.equal(canonicalMode(undefined), 'freeform');
  assert.equal(canonicalMode(null), 'freeform');
  assert.equal(canonicalMode(''), 'freeform');
  assert.equal(canonicalMode('freeform'), 'freeform');
  assert.equal(canonicalMode('sequential'), 'sequential');
  assert.equal(canonicalMode(' SEQUENTIAL '), 'sequential', 'casing/whitespace normalize, not divert');
  assert.equal(canonicalMode('Freeform'), 'freeform');
  assert.equal(canonicalMode('turbo'), null);
  assert.equal(canonicalMode(['sequential']), null);
  assert.equal(canonicalMode(7), null);
});

test('resolveAgentRun: a non-canonical mode cannot skip the command gate', () => {
  // Previously: "SEQUENTIAL" → gate said freeform (ok, no checks) while the
  // biller said sequential (command pricing).
  for (const mode of ['SEQUENTIAL', 'Sequential', ' sequential ']) {
    // Pricing launch S4: /auto-optimize is on now; /image is the canonical
    // default-disabled command.
    const gate = resolveAgentRun({ mode, commandName: 'image' }, null);
    assert.equal(gate.ok, false, `${JSON.stringify(mode)} must still hit the disabled check`);
    assert.equal(gate.code, 'COMMAND_DISABLED');
  }
  // An unrecognized mode is refused rather than routed to a lenient default.
  const bogus = resolveAgentRun({ mode: 'turbo', commandName: 'grammar' }, null, []);
  assert.deepEqual([bogus.ok, bogus.status, bogus.code], [false, 400, 'UNKNOWN_MODE']);
  // And the two consumers now agree on what the run IS.
  assert.equal(resolveAgentRun({ mode: 'SEQUENTIAL', commandName: 'grammar' }, null, []).mode, 'sequential');
  assert.equal(classifyAgentRun({ mode: 'SEQUENTIAL', commandName: 'grammar' }), 'inlineAction');
});

test('resolveAgentRun: returns a COPY of the whitelist, not the live registry array', () => {
  const gate = resolveAgentRun({ mode: 'sequential', commandName: 'grammar' }, null, []);
  gate.allowedTools.push('ImageGenTool');
  assert.deepEqual(COMMAND_TOOLS.grammar, ['EditTool'], 'the server registry must be unmutated');
});

test('resolveAgentRun: prototype-chain commandNames are NOT commands', () => {
  for (const evil of ['constructor', 'hasOwnProperty', 'toString', 'valueOf', '__proto__', 'isPrototypeOf']) {
    const gate = resolveAgentRun({ mode: 'sequential', commandName: evil }, null, []);
    assert.equal(gate.ok, false, `${evil} must not resolve as a command`);
    assert.equal(gate.status, 400, `${evil} must be refused 400, got ${gate.status}`);
  }
});

test('classifyAgentRun: prototype-chain commandNames price as articleGenerate, never a function', () => {
  for (const evil of ['constructor', 'toString', '__proto__']) {
    const action = classifyAgentRun({ mode: 'sequential', commandName: evil });
    assert.equal(typeof action, 'string', `${evil} must classify to a string action`);
    assert.equal(action, 'articleGenerate');
    // The estimator must not throw — a throw here disables credit deduction.
    assert.doesNotThrow(() => resolveCredits(action, { tier: 'professional' }));
  }
});

test('resolveAgentRun: non-string commandName cannot dodge the disabled check', () => {
  for (const evil of [['image'], { toString: () => 'image' }, 0, true]) {
    const gate = resolveAgentRun({ mode: 'sequential', commandName: evil }, null);
    assert.equal(gate.ok, false, `${JSON.stringify(evil)} must be refused`);
    assert.equal(gate.status, 400);
  }
});

// The autonomous post-agent image pass is a SECOND image pipeline (its own
// section picker, its own style, no per-image accept). It used to be inferred
// from the tool whitelist, which selected /image — the one command that
// already asks the user which sections and which style and generates the
// images itself. It is now opt-in per command, and nothing opts in.
test('resolveAgentRun: no command requests the post-agent image pass', () => {
  assert.equal(COMMAND_IMAGE_PASS.size, 0,
    'a command opting into auto-illustration is a deliberate act — document why here');

  // Survives deleting the size assertion above: a typo'd name would never
  // match COMMAND_IMAGE_PASS.has(name), so the command would silently run
  // without the pass it was meant to opt into — no 400, no warning, no log.
  for (const name of COMMAND_IMAGE_PASS) {
    assert.ok(Object.prototype.hasOwnProperty.call(COMMAND_TOOLS, name),
      `COMMAND_IMAGE_PASS has "${name}", which is not a known command — it would never match`);
  }

  for (const name of Object.keys(COMMAND_TOOLS)) {
    const gate = resolveAgentRun({ mode: 'sequential', commandName: name }, null, []);
    assert.equal(gate.imagePass, false, `/${name} must not request the image pass`);
  }
  // Including the command that holds the image tools: having them is not a
  // request to be auto-illustrated on top of its own work.
  const img = resolveAgentRun({ mode: 'sequential', commandName: 'image' }, null, []);
  assert.deepEqual(img.allowedTools, ['AskUserTool', 'ImageSearchTool', 'ImageGenTool', 'EditTool']);
  assert.equal(img.imagePass, false);
});

// The image allowance is granted by THIS tier, not assumed by the engine.
// It used to live only in the engine's env, so this tier could not reserve
// credit for a run without knowing how many images it might buy — and every
// run shape got the same allowance, which is how a 1-2 credit chat turn could
// generate as many images as the command that charges for them.
test('resolveAgentRun: only a command that pays for images is granted a budget', () => {
  const paid = resolveAgentRun({ mode: 'sequential', commandName: 'image' }, null, []);
  assert.equal(paid.imageBudget, IMAGE_BUDGET_PER_RUN);
  assert.ok(IMAGE_BUDGET_PER_RUN > 0 && IMAGE_BUDGET_PER_RUN <= 8,
    'the budget doubles as the worst case a user must be able to afford — keep it small');

  for (const name of Object.keys(COMMAND_TOOLS)) {
    if (COMMAND_IMAGE_BUDGET.has(name)) continue;
    const gate = resolveAgentRun({ mode: 'sequential', commandName: name }, null, []);
    assert.equal(gate.imageBudget, 0, `/${name} does not bill for images, so it must be granted none`);
  }

  // Freeform (the editor's Auto-write) and the plan-approve write reach the
  // engine's widest image surface and neither is billed for images. Asserted
  // as an explicit 0, not an absent key: relying on the key being missing
  // pinned an accident and blocked the clearer implementation.
  assert.equal(resolveAgentRun({ mode: 'freeform' }, null, []).imageBudget, 0);
  assert.equal(
    resolveAgentRun({ mode: 'sequential' }, { mode: 'execute', activePlanId: 'p1' }, []).imageBudget,
    0,
  );
});

// The converse of the test above, and the one that catches a FUTURE command:
// anything shipping with image tools must be listed as paying for them, or it
// silently cannot make images and surfaces only as a confused user.
test('resolveAgentRun: a command with image tools must be granted a budget', () => {
  for (const [name, tools] of Object.entries(COMMAND_TOOLS)) {
    const hasImageTool = tools.some((t) => t === 'ImageGenTool' || t === 'ImageSearchTool');
    if (!hasImageTool) continue;
    assert.ok(COMMAND_IMAGE_BUDGET.has(name),
      `/${name} ships with image tools but is not in COMMAND_IMAGE_BUDGET — it could never make one`);
  }
});

test('resolveAgentRun: every command granted a budget can actually make images', () => {
  // A grant without the tools would reserve credit for images that can never
  // be produced; the tools without a grant is the hole this closes.
  for (const name of COMMAND_IMAGE_BUDGET) {
    const tools = COMMAND_TOOLS[name] || [];
    assert.ok(tools.some((t) => t === 'ImageGenTool' || t === 'ImageSearchTool'),
      `/${name} is granted an image budget but its whitelist has no image tool`);
  }
});

test('every command granted an image budget is PRICED per image', () => {
  // The two tests above tie the budget to the TOOLS in both directions. Neither
  // ties it to the PRICE, and that is the gap Phase 3 exists to close.
  //
  // A new image-capable command must be added to COMMAND_IMAGE_BUDGET (the
  // inverse test forces it) — but nothing forced its COMMAND_BILLING entry to
  // be an action that charges per image. Classify it as fullDocPass and it is
  // granted four images, reserves the flat 25, settles to 25, and produces
  // four images of provider spend at zero per-image revenue. Silently: every
  // other test in this file stays green.
  for (const name of COMMAND_IMAGE_BUDGET) {
    const action = classifyAgentRun({ mode: 'sequential', commandName: name });
    assert.ok(CREDIT_COSTS[action]?.perImage === true,
      `/${name} is granted images but bills as "${action}", which has no per-image price — `
      + 'its images would be free');
  }
});

test('resolveAgentRun: plan-write billing is preserved (still articleGenerate)', () => {
  // The gate must not reprice the approve path — classifyAgentRun is untouched.
  assert.equal(classifyAgentRun({ mode: 'sequential' }, planWriteContent), 'articleGenerate');
});

// ─── AT-1: article count-gate (mocked models) ───────────────

function mockQuota({ tier, limit, limitType, used }) {
  const saved = {
    tier: tierService.getOrgTierConfig,
    org: UsageTracker.getCount,
    user: UserUsageTracker.getCount,
  };
  tierService.getOrgTierConfig = async () => ({
    tier, config: { maxArticlesPerMonth: limit, articleLimitType: limitType },
  });
  UsageTracker.getCount = async () => used;
  UserUsageTracker.getCount = async () => used;
  return () => {
    tierService.getOrgTierConfig = saved.tier;
    UsageTracker.getCount = saved.org;
    UserUsageTracker.getCount = saved.user;
  };
}

const reqStub = { creditContext: { orgId: 'org1' }, user: { userId: 'u1' } };

test('AT-1b: Free re-generation at the 3-lifetime limit hard-blocks with friendly copy', async () => {
  const restore = mockQuota({ tier: 'free', limit: 3, limitType: 'lifetime', used: 3 });
  try {
    const gate = await aiController.checkArticleAllowance(reqStub, { articleGeneratedAt: new Date() });
    assert.equal(gate.blocked, true);
    assert.equal(gate.payload.code, 'ARTICLE_LIMIT_REACHED');
    assert.match(gate.payload.error, /free plan/i);
    assert.match(gate.payload.error, /upgrade/i);        // links the conversion moment
    assert.equal(gate.payload.upgradeUrl, '/pricing');
    assert.deepEqual(gate.payload.quota.used, 3);
  } finally { restore(); }
});

test('AT-1c: Free re-generation under the limit is allowed and counts on commit', async () => {
  const restore = mockQuota({ tier: 'free', limit: 3, limitType: 'lifetime', used: 2 });
  try {
    const gate = await aiController.checkArticleAllowance(reqStub, { articleGeneratedAt: new Date() });
    assert.equal(gate.blocked, false);
    assert.equal(gate.isFirstGen, false);
    assert.equal(gate.quotaCtx.isUserLevel, true); // lifetime → user-level counter
    assert.equal(gate.quotaCtx.counterKey, 'articlesCreated');
  } finally { restore(); }
});

test('AT-1d: FIRST generation on a doc never blocks and never checks the counter', async () => {
  const restore = mockQuota({ tier: 'free', limit: 3, limitType: 'lifetime', used: 999 });
  try {
    const gate = await aiController.checkArticleAllowance(reqStub, { articleGeneratedAt: null });
    assert.equal(gate.blocked, false);
    assert.equal(gate.isFirstGen, true); // creation already counted this doc
  } finally { restore(); }
});

test('AT-1e: paid monthly limit blocks with reset-cycle copy (counts silently, no Free warning)', async () => {
  const restore = mockQuota({ tier: 'professional', limit: 50, limitType: 'monthly', used: 50 });
  try {
    const gate = await aiController.checkArticleAllowance(reqStub, { articleGeneratedAt: new Date() });
    assert.equal(gate.blocked, true);
    assert.match(gate.payload.error, /resets next billing cycle/i);
    assert.equal(gate.payload.quota.limitType, 'monthly');
  } finally { restore(); }
});

// ─── AT-2: spoof backstop (pricing only — bounded, not free) ─

test('AT-2: spoofing down lands on finite-pool pricing; unknown lands on the gated action', () => {
  // Spoofed edit-command: pays 25 from Free's finite 50 sample pool → ≤2 runs lifetime.
  assert.equal(resolveCredits(classifyAgentRun({ mode: 'sequential', commandName: 'humanize' }),
    { tier: 'free' }), 25);
  // Unknown command: articleGenerate → 0 credits on every tier (P15: count
  // only) BUT slot-gated (AT-1), so a spoof costs an article slot, never free work.
  const unknown = classifyAgentRun({ mode: 'sequential', commandName: 'spoofed-cmd' });
  assert.equal(unknown, 'articleGenerate');
  assert.equal(resolveCredits(unknown, { tier: 'professional' }), 0);
});

// ─── Phase 5: per-command edit policy ───────────────────────

test('resolveAgentRun: /grammar runs under "proofread", /humanize under "rewrite"; the body cannot set or drop either', () => {
  const g = resolveAgentRun({ mode: 'sequential', commandName: 'grammar', editPolicy: 'none' }, null, []);
  assert.equal(g.ok, true);
  assert.equal(g.editPolicy, 'proofread');
  const h = resolveAgentRun({ mode: 'sequential', commandName: 'humanize', editPolicy: 'proofread' }, null, []);
  assert.equal(h.editPolicy, 'rewrite', '/humanize gets its own policy, whatever the body says');
  const t = resolveAgentRun({ mode: 'sequential', commandName: 'title', editPolicy: 'proofread' }, null, []);
  assert.equal(t.editPolicy, undefined, 'commands without a policy get none, whatever the body says');
  const f = resolveAgentRun({ mode: 'freeform', editPolicy: 'proofread' }, null, []);
  assert.equal(f.editPolicy, undefined);
});

test('every COMMAND_EDIT_POLICY entry names a real command with EditTool, and a policy the engine knows', () => {
  const { COMMAND_EDIT_POLICY } = require('../src/config/agentBilling');
  const { ENGINE_EDIT_POLICIES, NO_EDIT_POLICY } = require('../src/config/agentBilling');
  for (const [name, policy] of Object.entries(COMMAND_EDIT_POLICY)) {
    assert.ok(COMMAND_TOOLS[name], `${name} is a known command`);
    // QA R8 N10: /faq edits with AddFAQ, which runs under the same policy's
    // run record (the writer's count, the place, no repeated question).
    // QA R9 (item 1): /facts with AddFact and /external-link with AddLink.
    const tool = { faq: 'AddFAQ', facts: 'AddFact', 'external-link': 'AddLink' }[name] || 'EditTool';
    assert.ok(COMMAND_TOOLS[name].includes(tool), `${name} edits with its policy's tool`);
    assert.ok(policy === NO_EDIT_POLICY || ENGINE_EDIT_POLICIES.includes(policy),
      `${name}: "${policy}" is not a policy the engine knows (internal/tools/edit/policy.go)`);
  }
});

// QA B63/B70: one conformance rule would have caught both. A command that can
// edit the document may not ship without saying which edit policy it runs
// under (or an explicit "none").
test('CONFORMANCE: every document-editing command declares an edit policy', () => {
  const { COMMAND_EDIT_POLICY, ENGINE_EDIT_POLICIES, NO_EDIT_POLICY } = require('../src/config/agentBilling');
  const EDITING_TOOLS = ['EditTool', 'ReplaceSection', 'WriteTool', 'AddFAQ', 'AddFact', 'AddLink'];
  for (const [name, tools] of Object.entries(COMMAND_TOOLS)) {
    if (!tools.some((t) => EDITING_TOOLS.includes(t))) continue;
    const policy = Object.prototype.hasOwnProperty.call(COMMAND_EDIT_POLICY, name) ? COMMAND_EDIT_POLICY[name] : undefined;
    assert.ok(typeof policy === 'string' && policy, `/${name} edits the document but has no COMMAND_EDIT_POLICY entry`);
    assert.ok(policy === NO_EDIT_POLICY || ENGINE_EDIT_POLICIES.includes(policy), `/${name}: unknown policy "${policy}"`);
    // Policies are enforced by EditTool only: a guarded command may not also
    // hold a tool that writes around it.
    if (policy !== NO_EDIT_POLICY) {
      assert.ok(!tools.includes('ReplaceSection') && !tools.includes('WriteTool'), `/${name} has a policy but also a tool the policy does not cover`);
    }
  }
});

test('the backend policy list matches the engine (policy.go), when the engine repo is present', (t) => {
  const { ENGINE_EDIT_POLICIES } = require('../src/config/agentBilling');
  const policyGo = path.resolve(__dirname, '../../writing-engine/internal/tools/edit/policy.go');
  if (!fs.existsSync(policyGo)) return t.skip('writing-engine repo not present');
  const src = fs.readFileSync(policyGo, 'utf8');
  const engine = [...src.matchAll(/^const Policy\w+ = "([a-z-]+)"/gm)].map((m) => m[1]).sort();
  assert.deepEqual([...ENGINE_EDIT_POLICIES].sort(), engine);
});

// W1 (live test 2026-11-22): /research could not call ResearchTool, the one
// tool that returns cited, current notes. It now can, still under "additive",
// and an instruction still removes only AskUserTool.
test('resolveAgentRun: /research is offered ResearchTool and keeps its additive policy', () => {
  const run = (instruction) => resolveAgentRun({ mode: 'sequential', commandName: 'research', instruction }, null, []);
  assert.ok(COMMAND_TOOLS.research.includes('ResearchTool'), 'the server registry lists ResearchTool for /research');
  assert.ok(run().allowedTools.includes('ResearchTool'));
  assert.ok(run('expert tips on choosing a CRM').allowedTools.includes('ResearchTool'));
  assert.equal(run().editPolicy, 'additive');
  assert.ok(!run().allowedTools.includes('ReplaceSection') && !run().allowedTools.includes('WriteTool'),
    '/research edits only through EditTool, which the additive policy guards');
});

// QA R9 (item 9): the /super-headings assert left with the command.
test('resolveAgentRun: /faq and /research run under "additive"; "none" is never sent', () => {
  const run = (commandName) => resolveAgentRun({ mode: 'sequential', commandName }, null, []);
  for (const name of ['faq', 'research']) assert.equal(run(name).editPolicy, 'additive', name);
  assert.equal(run('title').editPolicy, undefined, 'title');
  // Brand Voice QA (Dec 2026): /writer-tone runs under "tone" (its edits must change words).
  assert.equal(run('writer-tone').editPolicy, 'tone', 'writer-tone');
});

// QA B54, B47, /readability: each command runs under its own engine policy.
// QA R9 (item 7): the /refresh assert left with the command.
test('resolveAgentRun: /external-link "link-only", /facts "cite", /readability "readable"', () => {
  const run = (commandName, extra = {}) => resolveAgentRun({ mode: 'sequential', commandName, ...extra }, null, []);
  assert.equal(run('external-link').editPolicy, 'link-only');
  assert.equal(run('facts').editPolicy, 'cite');
  assert.equal(run('readability').editPolicy, 'readable');
  // The body cannot drop or swap it, with or without an instruction.
  assert.equal(run('external-link', { editPolicy: 'none', instruction: 'add 2 links' }).editPolicy, 'link-only');
  assert.equal(run('facts', { editPolicy: 'additive' }).editPolicy, 'cite');
});

// QA B53: a command run with a typed instruction is not offered AskUserTool.
test('resolveAgentRun: an instruction removes AskUserTool for the commands scoped to it, and only those', () => {
  const run = (commandName, instruction) => resolveAgentRun({ mode: 'sequential', commandName, instruction }, null, []);
  for (const name of ['research', 'external-link', 'facts']) {
    assert.ok(run(name).allowedTools.includes('AskUserTool'), `${name}: no instruction keeps the questions`);
    assert.ok(run(name, '   ').allowedTools.includes('AskUserTool'), `${name}: a blank instruction is no instruction`);
    assert.ok(run(name, 42).allowedTools.includes('AskUserTool'), `${name}: a non-string is no instruction`);
    const withInstr = run(name, 'add 2 recent stats');
    assert.equal(withInstr.allowedTools.includes('AskUserTool'), false, `${name}: an instruction means no questions`);
    // QA R9 (item 1): each keeps its own edit tool.
    const editTool = { facts: 'AddFact', 'external-link': 'AddLink' }[name] || 'EditTool';
    assert.ok(withInstr.allowedTools.includes(editTool), `${name} keeps ${editTool}`);
  }
  // /image, /title and /auto-optimize rely on their questions.
  for (const name of ['image', 'title', 'auto-optimize']) {
    assert.ok(run(name, 'something').allowedTools.includes('AskUserTool'), name);
  }
  assert.ok(COMMAND_TOOLS.research.includes('AskUserTool'), 'the registry itself is not mutated');
});

// Pricing launch S4: one-click Auto-Fix runs "All areas, moderate" without
// the two questions; a typed /auto-optimize keeps them.
test('resolveAgentRun: the one-click Auto-Fix instruction skips the questions, nothing else does', () => {
  const { AUTO_FIX_ONE_CLICK_INSTRUCTION, DEFAULT_DISABLED_AGENT_COMMANDS } = require('../src/config/agentBilling');
  assert.equal(AUTO_FIX_ONE_CLICK_INSTRUCTION, 'All areas, moderate');
  assert.equal(DEFAULT_DISABLED_AGENT_COMMANDS.includes('auto-optimize'), false, 'Auto-Fix is on by default');
  const run = (instruction) => resolveAgentRun({ mode: 'sequential', commandName: 'auto-optimize', instruction }, null);
  const oneClick = run(AUTO_FIX_ONE_CLICK_INSTRUCTION);
  assert.equal(oneClick.ok, true, 'not disabled by the default list');
  assert.equal(oneClick.allowedTools.includes('AskUserTool'), false, 'one click: no questions');
  assert.ok(oneClick.allowedTools.includes('EditTool'), 'keeps its edit tool');
  assert.ok(run(`  ${AUTO_FIX_ONE_CLICK_INSTRUCTION} `).allowedTools.includes('AskUserTool') === false, 'trimmed like any instruction');
  for (const instruction of [undefined, '', 'focus on headings', 'All areas, heavy']) {
    assert.ok(run(instruction).allowedTools.includes('AskUserTool'), `typed ${JSON.stringify(instruction)} keeps the questions`);
  }
  // The instruction is scoped to /auto-optimize: /title with the same words still asks.
  const title = resolveAgentRun({ mode: 'sequential', commandName: 'title', instruction: AUTO_FIX_ONE_CLICK_INSTRUCTION }, null, []);
  assert.ok(title.allowedTools.includes('AskUserTool'));
  assert.ok(COMMAND_TOOLS['auto-optimize'].includes('AskUserTool'), 'the registry itself is not mutated');
});

test('AUTO_FIX_ONE_CLICK_INSTRUCTION matches the editor registry literal', () => {
  const fs = require('fs');
  const path = require('path');
  const { AUTO_FIX_ONE_CLICK_INSTRUCTION } = require('../src/config/agentBilling');
  const file = path.join(__dirname, '..', '..', 'suparank', 'components', 'editor', 'commands', 'registry.ts');
  if (!fs.existsSync(file)) return; // sibling checkout absent (CI of the backend alone)
  const m = fs.readFileSync(file, 'utf8').match(/export const AUTO_FIX_ONE_CLICK_INSTRUCTION = "([^"]+)";/);
  assert.ok(m, 'found the editor literal');
  assert.equal(m[1], AUTO_FIX_ONE_CLICK_INSTRUCTION);
});

// QA R8 (B53, B112, N10): "/faq" with nothing typed asked "How many new FAQ
// entries?" and "What topics?" while the editor was locked and 25 credits were
// held. /faq has no question tool at all now, and one tool to edit with.
test('resolveAgentRun: /faq is never offered AskUserTool, with or without an instruction', () => {
  const run = (instruction) => resolveAgentRun({ mode: 'sequential', commandName: 'faq', instruction }, null, []);
  for (const instruction of [undefined, '', 'Add 3 short FAQ questions at the end. Do not ask me questions.']) {
    const gate = run(instruction);
    assert.equal(gate.ok, true);
    assert.deepEqual(gate.allowedTools, ['AddFAQ'], `instruction ${JSON.stringify(instruction)}`);
    assert.equal(gate.editPolicy, 'additive');
  }
  const { COMMAND_SKIPS_QUESTIONS_WITH_INSTRUCTION } = require('../src/config/agentBilling');
  assert.equal(COMMAND_SKIPS_QUESTIONS_WITH_INSTRUCTION.has('faq'), false, 'nothing to skip: /faq has no questions');
});

// QA R9 (items 7, 9): /refresh and /super-headings are removed. A stale editor
// that still sends one is refused like any unknown command, before any hold,
// thread row or engine call; neither is priced, whitelisted or guarded, and the
// engine's policies for them are gone from the list the engine is told about.
test('resolveAgentRun: a retired command is refused 400 UNKNOWN_COMMAND and is in no registry table', () => {
  const {
    RETIRED_AGENT_COMMANDS, COMMAND_EDIT_POLICY, ENGINE_EDIT_POLICIES, COMMAND_SKIPS_QUESTIONS_WITH_INSTRUCTION,
  } = require('../src/config/agentBilling');
  assert.deepEqual([...RETIRED_AGENT_COMMANDS], ['refresh', 'super-headings']);
  for (const name of RETIRED_AGENT_COMMANDS) {
    for (const instruction of [undefined, 'Update this article for 2026']) {
      const gate = resolveAgentRun({ mode: 'sequential', commandName: name, instruction }, null, []);
      assert.equal(gate.ok, false, name);
      assert.equal(gate.status, 400, name);
      assert.equal(gate.code, 'UNKNOWN_COMMAND', name);
      assert.equal(gate.error, `/${name} isn't available. Type / to see the commands you can run.`);
    }
    for (const table of [COMMAND_BILLING, COMMAND_TOOLS, COMMAND_EDIT_POLICY]) {
      assert.equal(Object.prototype.hasOwnProperty.call(table, name), false, `${name} is still a registry key`);
    }
    assert.equal(COMMAND_SKIPS_QUESTIONS_WITH_INSTRUCTION.has(name), false, name);
    // The pre-gate estimate stays default-to-expensive for a stale tab.
    assert.equal(classifyAgentRun({ mode: 'sequential', commandName: name }), 'articleGenerate');
  }
  assert.deepEqual([...COMMAND_SKIPS_QUESTIONS_WITH_INSTRUCTION].sort(), ['external-link', 'facts', 'research']);
  for (const policy of ['headings', 'refresh']) assert.equal(ENGINE_EDIT_POLICIES.includes(policy), false, policy);
});

test('withoutRetiredCommands drops only the retired names and keeps null as null', () => {
  const { withoutRetiredCommands } = require('../src/config/agentBilling');
  assert.deepEqual(withoutRetiredCommands(['image', 'refresh', 'title', 'super-headings']), ['image', 'title']);
  assert.deepEqual(withoutRetiredCommands([]), []);
  assert.equal(withoutRetiredCommands(null), null);
});

test('startAgent forwards editPolicy to the engine only when set', async () => {
  const writingEngine = require('../src/services/writingEngine');
  const realFetch = global.fetch;
  const bodies = [];
  global.fetch = async (_url, opts) => { bodies.push(JSON.parse(opts.body)); return { ok: true, body: null, text: async () => '' }; };
  try {
    await writingEngine.startAgent('s1', 'goal', 75, 3, undefined, ['EditTool'], 'sequential', null, false, 0, 'proofread');
    await writingEngine.startAgent('s1', 'goal', 75, 3, undefined, ['EditTool'], 'sequential', null, false, 0);
  } finally {
    global.fetch = realFetch;
  }
  assert.equal(bodies[0].editPolicy, 'proofread');
  assert.equal('editPolicy' in bodies[1], false);
});
