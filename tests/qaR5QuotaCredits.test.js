/**
 * QA round 5, phase 4: article quota, credits, prices (B91, B102, B112, B81,
 * B101, and the inline-edit pending-slot rule). Regression tests converted
 * from the R5 validation's reproductions (billing_b91, billing_b102,
 * billing_b112_b125_b81, billing_b24_b101), which pinned the bugs; these pin
 * the fixes. Real controllers and services, every model and the engine
 * stubbed (no DB, no network).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
mongoose.set('bufferCommands', false);

const aiController = require('../src/controllers/aiController');
const planController = require('../src/controllers/planController');
const analysisController = require('../src/controllers/analysisController');
const contentController = require('../src/controllers/contentController');
const planValidator = require('../src/services/planValidator');
const b2cb = require('../src/services/benchmarkToContentBrief');
const { _internals: crawler } = require('../src/services/sitemapCrawlerService');
const { isPlanArticleWrite } = require('../src/config/agentBilling');
const { computeSettlement } = require('../src/services/billing/computeSettlement');
const writingEngine = require('../src/services/writingEngine');
const systemSettings = require('../src/services/systemSettingsService');
const tierService = require('../src/services/tierService');
const creditService = require('../src/services/creditService');
const auditService = require('../src/services/auditService');
const Content = require('../src/models/Content');
const Workspace = require('../src/models/Workspace');
const BrandVoice = require('../src/models/BrandVoice');
const Avatar = require('../src/models/Avatar');
const Plan = require('../src/models/Plan');
const Sitemap = require('../src/models/Sitemap');
const CrawlPage = require('../src/models/CrawlPage');
const UsageTracker = require('../src/models/UsageTracker');
const UserUsageTracker = require('../src/models/UserUsageTracker');
const Organization = require('../src/models/Organization');
const threadService = require('../src/services/threadService');

const V1 = '61a000000000000000000001'; // the outline the current draft was written from
const V2 = '61a000000000000000000002'; // a newer outline, approved, not written
const FREE_FULL = { tier: 'free', limit: 3, limitType: 'lifetime', used: 3 };
const FREE_CTX = { orgId: 'org1', userId: 'u1', isUserLevel: true, orgCounted: true, lifetime: true, quotaSource: null, workspaceId: null };

function withStubs(fn) {
  const saved = [];
  const stub = (o, k, v) => { saved.push([o, k, o[k]]); o[k] = v; };
  return Promise.resolve(fn(stub)).finally(() => {
    for (let i = saved.length - 1; i >= 0; i--) { const [o, k, v] = saved[i]; o[k] = v; }
  });
}
function makeRes() {
  const res = {
    statusCode: 200, jsonBody: null, body: null, headersSent: false, chunks: [],
    status(c) { res.statusCode = c; return res; },
    json(b) { res.jsonBody = b; res.body = b; return res; },
    writeHead() { res.headersSent = true; },
    write(c) { res.chunks.push(String(c)); },
    end() {},
  };
  return res;
}
const tick = () => new Promise((r) => setTimeout(r, 15));
function stubQuota(stub, quota, counter) {
  stub(tierService, 'getOrgTierConfig', async (orgId) => {
    if (counter) { counter.lookups++; (counter.orgIds ||= []).push(String(orgId)); }
    return { tier: quota.tier, config: { maxArticlesPerMonth: quota.limit, articleLimitType: quota.limitType } };
  });
  stub(UserUsageTracker, 'getCount', async () => quota.used);
  stub(UsageTracker, 'getCount', async () => quota.used);
}

// ─── The agent harness (trimmed from agentArticleGate.test.js) ───

function makeSseBody(events) {
  const chunks = events.map((e) => Buffer.from(`data: ${JSON.stringify(e)}\n\n`));
  let i = 0;
  return { getReader: () => ({ read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true }), cancel: async () => {} }) };
}

async function runAgent({ content, quota, events = [], creditContext, body, workspace = { _id: 'w1', organizationId: 'org1' }, setup }) {
  const captured = { settle: null, preDeduct: null, refunded: 0, startAgent: null, slotClaims: 0, incremented: 0, lookups: 0 };
  const res = makeRes();
  await withStubs(async (stub) => {
    stub(Content, 'findByNumber', async () => content);
    stub(Content, 'findByIdAndUpdate', async () => ({}));
    stub(Content, 'findById', () => ({ select: () => ({ lean: async () => null }) }));
    stub(Content, 'findOneAndUpdate', async (filter, update) => {
      if (update?.$set?.mode) return null;
      if (filter?.articleQuotaState !== 'pending' || content.articleQuotaState !== 'pending') return null;
      content.articleQuotaState = 'counted';
      captured.slotClaims++;
      return { _id: content._id };
    });
    stub(Workspace, 'findById', () => ({ select: () => ({ lean: async () => ({ organizationId: 'org1', workspaceNumber: 1 }) }) }));
    stub(BrandVoice, 'findOne', () => ({ lean: async () => null }));
    stub(Avatar, 'findOne', () => ({ lean: async () => null }));
    stub(Plan, 'findProposed', async () => null);
    stub(Plan, 'findDraft', async () => null);
    stub(Plan, 'findById', async () => null);
    // Pricing launch A5: the engine's pre-run reading of a typed message (no
    // network). "other" is what it says for an open question.
    stub(writingEngine, 'requestKind', async () => ({ kind: 'other', articleWords: null, stub: null }));
    stubQuota(stub, quota, captured);
    if (setup) setup(stub);
    stub(tierService, 'incrementQuota', async () => { captured.incremented++; });
    stub(creditService, 'preDeduct', async (_o, _u, amount) => { captured.preDeduct = amount; return { transactionId: amount > 0 ? 'tx1' : null }; });
    stub(creditService, 'settle', async (txId, actual) => { captured.settle = { txId, actual }; return { refunded: 0 }; });
    stub(creditService, 'refund', async () => { captured.refunded++; return { refunded: 0 }; });
    for (const m of ['pushDocument', 'pushBrief', 'pushContextFiles', 'pushBrandVoice', 'pushImageStyle', 'pushMode', 'pushPlan', 'pushCFSConfig']) {
      stub(writingEngine, m, async () => {});
    }
    // QA R6 (N1): the mode the engine session is given (it picks the strategy).
    stub(writingEngine, 'pushMode', async (_s, mode) => { captured.pushedMode = mode; });
    stub(writingEngine, 'createSession', async () => `sess-${content._id}`);
    stub(writingEngine, 'getEngineCapabilities', async () => ({ imageStorage: 'b2' }));
    stub(writingEngine, 'startAgent', async (_s, _g, _t, _m, _sig, allowedTools, mode) => {
      captured.startAgent = { allowedTools, mode };
      return { body: makeSseBody(events) };
    });
    const req = {
      params: { workspaceNumber: '1', contentNumber: '1' },
      workspace,
      user: { userId: 'u1' },
      body: body || { goal: 'write it', mode: 'freeform' },
      creditContext: { orgId: 'org1', userId: 'u1', workspaceId: 'w1', deductionEnabled: true, featureKey: 'aiAgent', tier: quota.tier, estimatedCredits: 0, ...creditContext },
      on: () => {},
    };
    await aiController.agent(req, res);
  });
  return { res, captured };
}

// Article 1 of the tester's run: counted, its first draft written from V1.
const article1 = (over = {}) => ({
  _id: `c-a1-${Math.random()}`, workspaceId: 'w1', contentNumber: 1, blocks: [], targetKeywords: [],
  articleQuotaState: 'counted', articleGeneratedAt: new Date('2026-11-21T05:00:00Z'), articleGeneratedPlanId: V1,
  ...over,
});

// ─── B91: approve checks the allowance first ─────────────────

async function runApprove(stub, { content, quota, draft, workspace = { _id: 'w1', organizationId: 'org1' } }) {
  const calls = { approved: 0, contentWrites: 0, lookups: 0 };
  stub(Content, 'findByNumber', async () => content);
  stub(Plan, 'findProposed', async () => null);
  stub(Plan, 'findDraft', async () => draft);
  stub(planValidator, 'validateCompleteness', () => ({ ok: true, failures: [] }));
  stub(planValidator, 'checkPlanForWriting', () => ({ ok: true, blockers: [], warnings: [] })); // CE10: the approve gate
  stub(Plan, 'approveAndReconcile', async () => { calls.approved++; return { ...draft, status: 'approved' }; });
  stub(Content, 'updateOne', async () => { calls.contentWrites++; return {}; });
  stubQuota(stub, quota, calls);
  const res = makeRes();
  await planController.approve({ params: { contentNumber: 1 }, workspace, user: { userId: 'u1' } }, res);
  return { res, calls };
}
const draftV2 = () => ({ _id: V2, version: 2, status: 'draft', sections: [], toObject() { return { ...this }; } });

test('B91: approve refuses a regeneration with no article left, and changes nothing', () => withStubs(async (stub) => {
  const { res, calls } = await runApprove(stub, { content: article1({ mode: 'plan', activePlanId: null }), quota: FREE_FULL, draft: draftV2() });
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.code, 'ARTICLE_LIMIT_REACHED');
  assert.match(res.body.error, /You've used all 3 articles included in the free plan\. Writing the article from its new outline would use another one\./);
  assert.equal(calls.approved, 0, 'the plan is not approved');
  assert.equal(calls.contentWrites, 0, 'the article mode is untouched');
  assert.equal(calls.lookups, 1, 'the allowance was looked up');
}));

test('B91: approve refuses a never-analysed draft at the limit (its first write would count it)', () => withStubs(async (stub) => {
  const { res, calls } = await runApprove(stub, {
    content: article1({ mode: 'plan', articleGeneratedAt: null, articleGeneratedPlanId: null, articleQuotaState: 'pending', articleQuotaCtx: FREE_CTX }),
    quota: FREE_FULL, draft: draftV2(),
  });
  assert.equal(res.statusCode, 429);
  assert.equal(calls.approved, 0);
}));

test('B91: approve goes through with room left, and when the draft is covered', () => withStubs(async (stub) => {
  const roomy = await runApprove(stub, { content: article1({ mode: 'plan' }), quota: { ...FREE_FULL, used: 2 }, draft: draftV2() });
  assert.equal(roomy.res.statusCode, 200);
  assert.equal(roomy.res.body.event.type, 'plan_approved');
  assert.equal(roomy.calls.approved, 1);
  // A counted article's first write is covered by its own slot, even at 3 of 3.
  const first = await runApprove(stub, { content: article1({ mode: 'plan', articleGeneratedAt: null, articleGeneratedPlanId: null }), quota: FREE_FULL, draft: draftV2() });
  assert.equal(first.res.statusCode, 200);
  // QA B39: a draft cut short by a system limit keeps the next one covered.
  const retry = await runApprove(stub, { content: article1({ mode: 'plan', articleGenIncomplete: true, articleGenCoveredCount: 0 }), quota: FREE_FULL, draft: draftV2() });
  assert.equal(retry.res.statusCode, 200);
}));

test('B91: approve answers 503 and changes nothing when the allowance cannot be checked', () => withStubs(async (stub) => {
  stub(Content, 'findByNumber', async () => article1({ mode: 'plan' }));
  stub(Plan, 'findProposed', async () => null);
  stub(Plan, 'findDraft', async () => draftV2());
  stub(planValidator, 'validateCompleteness', () => ({ ok: true, failures: [] }));
  stub(planValidator, 'checkPlanForWriting', () => ({ ok: true, blockers: [], warnings: [] })); // CE10: the approve gate
  let approved = 0;
  stub(Plan, 'approveAndReconcile', async () => { approved++; return {}; });
  stub(tierService, 'getOrgTierConfig', async () => { throw new Error('tier store down'); });
  const res = makeRes();
  await planController.approve({ params: { contentNumber: 1 }, workspace: { _id: 'w1', organizationId: 'org1' }, user: { userId: 'u1' } }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, 'ALLOWANCE_CHECK_FAILED');
  assert.doesNotMatch(res.body.error, /tier store down/, 'no internal error text');
  assert.equal(approved, 0);
}));

// Review round 1 (S2): POST /plan/approve has no creditGate, so the gate read
// no org in a workspace without organizationId and let the approve through
// (200 with 0 lookups), which locked the article again. The org is now
// resolved like creditGate and requireQuota do: the owner's personal org.
const personalOrg = (stub, lookups = []) => stub(Organization, 'findOne', (q) => {
  lookups.push(q);
  return { select: () => ({ lean: async () => ({ _id: 'personal-org' }) }) };
});
const orglessWorkspace = { _id: 'w1', userId: 'u1' };

test('B91 review S2: approve at 3 of 3 in a workspace without organizationId is refused', () => withStubs(async (stub) => {
  const lookups = [];
  personalOrg(stub, lookups);
  const { res, calls } = await runApprove(stub, { content: article1({ mode: 'plan', activePlanId: null }), quota: FREE_FULL, draft: draftV2(), workspace: orglessWorkspace });
  assert.equal(res.statusCode, 429, JSON.stringify(res.body));
  assert.equal(res.body.code, 'ARTICLE_LIMIT_REACHED');
  assert.equal(calls.approved, 0, 'the plan is not approved');
  assert.equal(calls.contentWrites, 0, 'the article mode is untouched');
  assert.deepEqual(calls.orgIds, ['personal-org'], "the owner's personal org was checked");
  assert.deepEqual(lookups, [{ ownerId: 'u1', isPersonal: true }], 'the same lookup creditGate makes');
}));

test('B91 review S2: with room left the org-less approve goes through, and a workspace org needs no lookup', () => withStubs(async (stub) => {
  const lookups = [];
  personalOrg(stub, lookups);
  const roomy = await runApprove(stub, { content: article1({ mode: 'plan' }), quota: { ...FREE_FULL, used: 2 }, draft: draftV2(), workspace: orglessWorkspace });
  assert.equal(roomy.res.statusCode, 200);
  assert.equal(roomy.calls.approved, 1);
  const withOrg = await runApprove(stub, { content: article1({ mode: 'plan' }), quota: FREE_FULL, draft: draftV2() });
  assert.equal(withOrg.res.statusCode, 429);
  assert.deepEqual(withOrg.calls.orgIds, ['org1']);
  assert.equal(lookups.length, 1, 'only the org-less workspace looked up a personal org');
}));

test('B91 review S2: an agent run that creditGate let through without an org is gated the same way', async () => {
  const { res, captured } = await runAgent({
    content: article1({ mode: 'execute', activePlanId: V2 }),
    quota: FREE_FULL,
    workspace: orglessWorkspace,
    // creditGate fails open with no org when deduction is off for the feature.
    creditContext: { orgId: undefined, deductionEnabled: false },
    setup: (stub) => personalOrg(stub),
    // The outline's draft (QA R6: a typed question is not slot-gated).
    body: { goal: 'Write the full draft from the approved plan.', mode: 'execute' },
  });
  assert.equal(res.statusCode, 429, JSON.stringify(res.jsonBody));
  assert.equal(res.jsonBody.code, 'ARTICLE_LIMIT_REACHED');
  assert.deepEqual(captured.orgIds, ['personal-org']);
  assert.equal(captured.startAgent, null, 'engine never started');
});

// ─── B91: an article already stuck, and the way out ──────────

test('B91: the draft of an unwritten outline at the limit says why and is offered the way out', async () => {
  for (const body of [
    { goal: 'Write the full draft from the approved plan.', mode: 'execute' }, // Write the draft / Continue writing
    { goal: 'Write the full draft from the approved plan.', mode: 'sequential' }, // the pre-B64 editor's Write the draft
  ]) {
    const { res, captured } = await runAgent({ content: article1({ mode: 'execute', activePlanId: V2 }), quota: FREE_FULL, body });
    assert.equal(res.statusCode, 429);
    assert.equal(res.jsonBody.code, 'ARTICLE_LIMIT_REACHED');
    assert.equal(res.jsonBody.planWithdrawable, true);
    assert.doesNotMatch(res.jsonBody.error, /regenerating an article uses a slot/, 'the old copy blamed a regeneration for /grammar');
    assert.match(res.jsonBody.error, /new outline/);
    assert.equal(captured.preDeduct, null, '0 credits');
    assert.equal(captured.startAgent, null, 'engine never started');
  }
});

// QA R6 (B91 re-test): the article quota applies to drafting only. Under an
// unwritten outline at the limit, every command and a plain question used to
// be refused ("the outline's article write"); they run now, as ordinary runs
// with the engine in chat mode, and they use no article.
// Pricing launch A5 review: the tester's article has its V1 draft. On an
// almost empty article a typed message may write the whole article, so there
// it is checked against the limit (pricingTypedArticleBilling.test.js).
const A1_BODY = [
  { id: 'h', type: 'h1', text: 'Coffee grind guide' },
  { id: 'p', type: 'p', text: 'Grind size changes how fast coffee extracts. '.repeat(30) },
];

test('B91 R6: under an unwritten outline at the limit, a command and a question still run, and use no article', async () => {
  for (const body of [
    { goal: 'Fix grammar', mode: 'sequential', commandName: 'grammar' },
    { goal: 'What is this article about?', mode: 'freeform' },
  ]) {
    const { res, captured } = await runAgent({
      content: article1({ mode: 'execute', activePlanId: V2, blocks: A1_BODY }), quota: FREE_FULL, body,
      events: [{ type: 'document_diff', patches: [{ op: 'replace' }] }, { type: 'complete', completion: { stopReason: 'done', documentChanged: true } }],
    });
    assert.equal(res.statusCode, 200, `${body.mode}: ${JSON.stringify(res.jsonBody)}`);
    assert.ok(captured.startAgent, 'engine started');
    assert.equal(captured.pushedMode, 'chat', 'never the plan-draft strategy');
    assert.notEqual(captured.startAgent.mode, 'execute');
    assert.equal(captured.incremented + captured.slotClaims, 0, 'no article used');
  }
});

test('B91: a never-analysed draft at the limit is refused without the way out (it would not help)', async () => {
  const { res } = await runAgent({
    content: article1({ mode: 'execute', activePlanId: V2, articleGeneratedAt: null, articleGeneratedPlanId: null, articleQuotaState: 'pending', articleQuotaCtx: FREE_CTX }),
    quota: FREE_FULL,
    body: { goal: 'Write the full draft from the approved plan.', mode: 'execute' },
  });
  assert.equal(res.statusCode, 429);
  assert.equal(res.jsonBody.planWithdrawable, undefined);
  assert.doesNotMatch(res.jsonBody.error, /Regenerating/);
});

// QA R5 follow-up (E5): it never used an article, so it is not told it would
// use "another one" (the end-to-end run, 53200005, Free 3 of 3).
test('B91 follow-up E5: a never-analysed draft on an approved outline is not told it would use another article', async () => {
  for (const body of [
    { goal: 'Write the full draft from the approved plan.', mode: 'execute' },
    { goal: 'What is this article about?', mode: 'freeform' },
  ]) {
    const { res } = await runAgent({
      content: article1({ mode: 'execute', activePlanId: V2, articleGeneratedAt: null, articleGeneratedPlanId: null, articleQuotaState: 'pending', articleQuotaCtx: FREE_CTX }),
      quota: FREE_FULL, body,
    });
    assert.equal(res.statusCode, 429);
    assert.equal(res.jsonBody.error, "You've used all 3 articles included in the free plan. Upgrade to keep writing. Paid plans start at 10 articles per month.");
  }
  // The two "another one" sentences stay where an article was already used.
  const onNewOutline = await runAgent({ content: article1({ mode: 'execute', activePlanId: V2 }), quota: FREE_FULL, body: { goal: 'Write the full draft from the approved plan.', mode: 'execute' } });
  assert.match(onNewOutline.res.jsonBody.error, / Writing the article from its new outline would use another one\. /);
  const regen = await runAgent({ content: article1({ mode: 'chat', activePlanId: null }), quota: FREE_FULL, body: { goal: 'Write it again', mode: 'freeform', intent: 'auto-write' } });
  assert.equal(regen.res.statusCode, 429);
  assert.match(regen.res.jsonBody.error, / Regenerating an article uses another one\. /);
});

// Review round 1 (N1): a plan row whose save() fails full validation, like a
// legacy plan that no longer validates. The status flips must not use it.
function planRow(over) {
  const row = { contentId: 'c1', ...over };
  row.save = async function () { throw new Error('Plan validation failed: sections.0.heading: Path `heading` is required.'); };
  return row;
}
let order = [];

async function runWithdraw(stub, { content, plans, moved = true }) {
  order = [];
  const writes = [];
  stub(Content, 'findByNumber', async () => content);
  stub(Plan, 'findOne', async (q) => plans.find((p) => String(p._id) === String(q._id) && p.status === q.status) || null);
  stub(Plan, 'updateOne', async (filter, update) => {
    const row = plans.find((p) => String(p._id) === String(filter._id) && p.status === filter.status);
    if (!row) return { matchedCount: 0, modifiedCount: 0 };
    row.status = update.$set.status;
    order.push(`${row.version}:${row.status}`);
    return { matchedCount: 1, modifiedCount: 1 };
  });
  stub(Content, 'findOneAndUpdate', async (filter, update) => { writes.push({ filter, update }); return moved ? { _id: content._id } : null; });
  const res = makeRes();
  await planController.withdraw({ params: { contentNumber: 1 }, workspace: { _id: 'w1', organizationId: 'org1' }, user: { userId: 'u1' } }, res);
  return { res, writes };
}

// The outline V1 the current draft was written from, and that draft.
const V1_SECTIONS = [
  { id: 's1', heading: 'Why grind size matters', headingLevel: 2, wordTarget: 200 },
  { id: 's2', heading: 'How to dial it in', headingLevel: 2, wordTarget: 200 },
];
const words = (p, n) => `${Array.from({ length: n }, (_, i) => `${p}${i}`).join(' ')}.`;
const draftOf = (headings) => [
  { id: 'h', type: 'h1', text: 'Coffee grind guide' },
  ...headings.flatMap((h, i) => [{ id: `h${i}`, type: 'h2', text: h }, { id: `p${i}`, type: 'p', text: words(`w${i}x`, 160) }]),
];

test('B91 way out: /plan/withdraw puts a stuck article whose draft was cut short back on its outline, on the draft path', () => withStubs(async (stub) => {
  // One of the two planned sections is written, and a system limit cut the
  // draft short: Continue writing picks it up.
  const content = article1({ _id: 'c1', mode: 'execute', activePlanId: V2, articleGenIncomplete: true, articleGenCoveredCount: 0, blocks: draftOf([V1_SECTIONS[0].heading]) });
  const v1 = planRow({ _id: V1, version: 1, status: 'superseded', sections: V1_SECTIONS });
  const v2 = planRow({ _id: V2, version: 2, status: 'approved' });
  const { res, writes } = await runWithdraw(stub, { content, plans: [v1, v2] });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.mode, 'execute');
  assert.equal(String(res.body.currentPlan._id), V1);
  assert.equal(res.body.event.type, 'plan_withdrawn');
  assert.deepEqual(res.body.event.modeChanged, { from: 'execute', to: 'execute' });
  assert.deepEqual(writes, [{
    filter: { _id: 'c1', mode: 'execute', activePlanId: V2 },
    update: { $set: { mode: 'execute', activePlanId: V1 } },
  }], 'one conditional write: only while the article is still on the unwritten outline');
  assert.equal(v2.status, 'archived');
  assert.equal(v1.status, 'approved');
  assert.deepEqual(order, ['2:archived', '1:approved'], 'archived before the revival (one approved plan per article)');
  // The article is on an outline that already produced its generation: no
  // run is the plan's article write, so no free regeneration is possible...
  const after = { ...content, activePlanId: V1 };
  assert.equal(isPlanArticleWrite(after), false);
}));

// QA R5 integration (F3): before the stuck approve, a finished draft sat in
// chat mode on its outline (a completed draft run leaves it there). Withdraw
// used to put it in execute mode: every typed edit became a draft run and
// /plan answered 409 until a Reopen.
test('B91 integration F3: /plan/withdraw puts a FINISHED draft back in chat mode on its outline', () => withStubs(async (stub) => {
  const content = article1({ _id: 'c1', mode: 'execute', activePlanId: V2, blocks: draftOf(V1_SECTIONS.map((s) => s.heading)) });
  const v1 = planRow({ _id: V1, version: 1, status: 'superseded', sections: V1_SECTIONS });
  const v2 = planRow({ _id: V2, version: 2, status: 'approved' });
  const { res, writes } = await runWithdraw(stub, { content, plans: [v1, v2] });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.mode, 'chat');
  assert.equal(String(res.body.currentPlan._id), V1, 'still on the outline it was written from');
  assert.deepEqual(res.body.event.modeChanged, { from: 'execute', to: 'chat' });
  assert.deepEqual(writes[0].update, { $set: { mode: 'chat', activePlanId: V1 } });
  assert.equal(v1.status, 'approved');
  assert.equal(v2.status, 'archived');
  // Not the plan's article write, and not a draft run (both need execute mode).
  assert.equal(isPlanArticleWrite({ ...content, mode: 'chat', activePlanId: V1 }), false);
}));

test('B91 integration F3: isDraftComplete is the run-end rule (every planned section written)', () => {
  const { isDraftComplete } = require('../src/services/conformance');
  const { blocksToMarkdown } = require('../src/services/blocksToMarkdown');
  const plan = { sections: V1_SECTIONS };
  assert.equal(isDraftComplete(blocksToMarkdown(draftOf(V1_SECTIONS.map((s) => s.heading))), plan), true);
  assert.equal(isDraftComplete(blocksToMarkdown(draftOf([V1_SECTIONS[0].heading])), plan), false, 'a planned section missing');
  assert.equal(isDraftComplete('', plan), false, 'an empty draft');
  assert.equal(isDraftComplete('# T\n\n## A\n\nText.', { sections: [] }), false, 'an outline with no sections');
  assert.equal(isDraftComplete('# T', null), false);
});

// QA R6 (N1): the tester's article 1. Its new outline was approved before the
// mode was recorded on plans, and its finished draft's headings had been
// edited since. The heading match read the draft as unfinished, so withdraw
// put it back on the draft path and the next question ("Question only, do not
// edit anything") wrote the outline's "missing" sections. Without a recorded
// mode only a draft a system limit cut short goes back on the draft path.
test('B91 R6 N1: a plan made before the field, on a draft whose headings were edited, goes back to chat mode', () => withStubs(async (stub) => {
  for (const blocks of [renamedDraft(), draftOf([V1_SECTIONS[0].heading]), draftOf(V1_SECTIONS.map((s) => s.heading))]) {
    const content = article1({ _id: 'c1', mode: 'execute', activePlanId: V2, blocks });
    // An outline the heading match could not even read changes nothing either.
    for (const sections of [V1_SECTIONS, [null]]) {
      const v1 = planRow({ _id: V1, version: 1, status: 'superseded', sections });
      const { res, writes } = await runWithdraw(stub, { content, plans: [v1, planRow({ _id: V2, version: 2, status: 'approved' })] });
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.equal(res.body.mode, 'chat');
      assert.equal(String(res.body.currentPlan._id), V1, 'still on the outline it was written from');
      assert.deepEqual(writes[0].update, { $set: { mode: 'chat', activePlanId: V1 } });
    }
  }
}));

test('B91 R6 N1: right after the way out, the question is an ordinary run on the restored outline, in either mode', async () => {
  // Chat mode (a finished draft), and execute mode (a cut-short one, or a plan
  // recorded from execute mode): a typed question never drafts.
  for (const mode of ['chat', 'execute']) {
    const { res, captured } = await runAgent({
      content: article1({ mode, activePlanId: V1, blocks: renamedDraft() }),
      quota: FREE_FULL,
      body: { goal: 'Question only, do not edit anything: how many H2 headings are there?', mode: 'freeform' },
      events: [{ type: 'text_delta', textDelta: 'There are 2.' }, { type: 'complete', completion: { stopReason: 'done', documentChanged: false } }],
    });
    assert.equal(res.statusCode, 200, JSON.stringify(res.jsonBody));
    assert.equal(captured.pushedMode, 'chat', `${mode}: the engine never gets execute mode for it`);
    assert.equal(captured.startAgent.mode, 'freeform');
  }
});

test('B91 integration F3: a draft a system limit cut short stays on the draft path, even when it reads complete', () => withStubs(async (stub) => {
  const content = article1({ _id: 'c1', mode: 'execute', activePlanId: V2, articleGenIncomplete: true, articleGenCoveredCount: 0, blocks: draftOf(V1_SECTIONS.map((s) => s.heading)) });
  const v1 = planRow({ _id: V1, version: 1, status: 'superseded', sections: V1_SECTIONS });
  const { res } = await runWithdraw(stub, { content, plans: [v1, planRow({ _id: V2, version: 2, status: 'approved' })] });
  assert.equal(res.body.mode, 'execute');
}));

// ─── QA R5 follow-up (N1): the mode the article left for plan mode ─────────
// F3 judged "finished" by matching the draft's headings against the old
// outline, so a finished draft whose headings were renamed, an allowed
// "FAQs" -> "Common Questions" rename (B105), or an FAQ held in an editor FAQ
// block read as unfinished and was withdrawn into execute mode. The mode the
// article was in when it entered plan mode is now kept on the plan.
const renamedDraft = () => draftOf(['Grind size, explained', 'Dial it in like a barista']);

test('B91 follow-up N1: a finished draft whose headings were renamed since goes back to chat mode (the recorded mode)', () => withStubs(async (stub) => {
  const content = article1({ _id: 'c1', mode: 'execute', activePlanId: V2, blocks: renamedDraft() });
  const { isDraftComplete } = require('../src/services/conformance');
  const { blocksToMarkdown } = require('../src/services/blocksToMarkdown');
  assert.equal(isDraftComplete(blocksToMarkdown(content.blocks), { sections: V1_SECTIONS }), false, 'the heading match alone reads it as unfinished');
  const v1 = planRow({ _id: V1, version: 1, status: 'superseded', sections: V1_SECTIONS });
  const v2 = planRow({ _id: V2, version: 2, status: 'approved', enteredFromMode: 'chat' });
  const { res, writes } = await runWithdraw(stub, { content, plans: [v1, v2] });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.mode, 'chat');
  assert.equal(String(res.body.currentPlan._id), V1);
  assert.deepEqual(writes[0].update, { $set: { mode: 'chat', activePlanId: V1 } });
  assert.equal(isPlanArticleWrite({ ...content, mode: 'chat', activePlanId: V1 }), false, 'B91: not the outline\'s article write');
}));

test('B91 follow-up N1: an article planned from execute mode goes back to execute mode, whatever the heading match says', () => withStubs(async (stub) => {
  const content = article1({ _id: 'c1', mode: 'execute', activePlanId: V2, blocks: draftOf(V1_SECTIONS.map((s) => s.heading)) });
  const v1 = planRow({ _id: V1, version: 1, status: 'superseded', sections: V1_SECTIONS });
  const v2 = planRow({ _id: V2, version: 2, status: 'approved', enteredFromMode: 'execute' });
  const { res } = await runWithdraw(stub, { content, plans: [v1, v2] });
  assert.equal(res.body.mode, 'execute', 'it sat on the draft path before it was planned again');
}));

test('B91 follow-up N1: with nothing to revive the article goes to chat mode whatever was recorded', () => withStubs(async (stub) => {
  const content = article1({ _id: 'c1', mode: 'execute', activePlanId: V2, articleGeneratedPlanId: null });
  const { res, writes } = await runWithdraw(stub, { content, plans: [planRow({ _id: V2, version: 2, status: 'approved', enteredFromMode: 'execute' })] });
  assert.equal(res.body.mode, 'chat');
  assert.deepEqual(writes[0].update, { $set: { mode: 'chat', activePlanId: null } });
}));

const thenable = (value) => {
  const q = { select: () => q, sort: () => q, lean: () => q, then: (ok, err) => Promise.resolve(value).then(ok, err) };
  return q;
};
const planReq = (extra = {}) => ({ params: { contentNumber: 1 }, workspace: { _id: 'w1' }, user: { userId: 'u1' }, query: {}, body: {}, ...extra });

test('B91 follow-up N1: /plan/enter records the mode the article left on the new plan', () => withStubs(async (stub) => {
  for (const [mode, query] of [['chat', {}], ['execute', { force: 'true' }]]) {
    const content = { _id: 'c1', workspaceId: 'w1', contentNumber: 1, mode, activePlanId: V1, locked: false, async save() { return this; } };
    let created = null;
    stub(Content, 'findByNumber', async () => content);
    stub(Plan, 'findProposed', () => thenable(null));
    stub(Plan, 'findDraft', () => thenable(null));
    stub(Plan, 'findById', () => thenable({ _id: V1, version: 1, status: 'approved', sections: [] }));
    stub(Plan, 'updateOne', async () => ({}));
    stub(Plan, 'findLatestVersion', async () => 1);
    stub(Plan, 'create', async (data) => { created = { ...data, _id: V2 }; return created; });
    const res = makeRes();
    await planController.enter(planReq({ query }), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(created.enteredFromMode, mode, `entered from ${mode}`);
  }
}));

test('B91 follow-up N1: /plan/reopen records it, and from plan mode keeps the mode planning began from', () => withStubs(async (stub) => {
  const run = async (content, prior, draft = null) => {
    let created = null;
    stub(Content, 'findByNumber', async () => content);
    stub(Content, 'updateOne', async () => ({}));
    stub(Plan, 'findProposed', () => thenable(prior.status === 'proposed' ? prior : null));
    stub(Plan, 'findOne', (filter) => thenable(filter.status === 'approved' && prior.status === 'approved' ? prior : null));
    stub(Plan, 'findDraft', () => thenable(draft));
    stub(Plan, 'findLatestVersion', async () => 2);
    stub(Plan, 'create', async (data) => { created = { ...data, _id: 'plan-v3' }; return created; });
    const res = makeRes();
    await planController.reopen(planReq({ body: { strategy: 'carry-forward' } }), res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    return created;
  };
  const approvedV1 = { _id: V1, contentId: 'c1', version: 1, status: 'approved', sections: [], async save() { return this; } };
  let created = await run({ _id: 'c1', workspaceId: 'w1', contentNumber: 1, mode: 'execute', activePlanId: V1, locked: false }, approvedV1);
  assert.equal(created.enteredFromMode, 'execute');
  const proposedV2 = { _id: V2, contentId: 'c1', version: 2, parentVersion: 1, status: 'proposed', enteredFromMode: 'chat', sections: [], async save() { return this; } };
  created = await run({ _id: 'c1', workspaceId: 'w1', contentNumber: 1, mode: 'plan', activePlanId: null, locked: false }, proposedV2);
  assert.equal(created.enteredFromMode, 'chat', 'reopened in plan mode: still the mode planning began from');
  // A B99 session: in plan mode the approved outline is still active and
  // `prior`; the mode comes from the draft being planned, not from V1's own
  // (older) planning.
  const approvedOld = { _id: V1, contentId: 'c1', version: 1, status: 'approved', enteredFromMode: 'execute', sections: [], async save() { return this; } };
  const draftV2 = { _id: V2, contentId: 'c1', version: 2, parentVersion: 1, status: 'draft', enteredFromMode: 'chat', sections: [] };
  created = await run({ _id: 'c1', workspaceId: 'w1', contentNumber: 1, mode: 'plan', activePlanId: V1, locked: false }, approvedOld, draftV2);
  assert.equal(created.enteredFromMode, 'chat');
}));

test('B91 follow-up N1: /plan/fast records it too', () => withStubs(async (stub) => {
  const content = { _id: 'c1', workspaceId: 'w1', contentNumber: 1, mode: 'chat', activePlanId: null, locked: false, targetKeywords: [], async save() { return this; } };
  let created = null;
  stub(Content, 'findByNumber', async () => content);
  stub(Plan, 'findProposed', () => thenable(null));
  stub(Plan, 'findDraft', () => thenable(null));
  stub(Plan, 'findLatestVersion', async () => 0);
  stub(Plan, 'create', async (data) => { created = { ...data, _id: V1 }; return created; });
  stub(writingEngine, 'createSession', async () => { throw new Error('no engine in this test'); });
  const res = makeRes();
  await planController.fast(planReq(), res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(created.enteredFromMode, 'chat');
}));

// ─── QA R5 follow-up (lead): discarding a revision restores the mode too ───
// Plan.rejectAndReconcile revived a superseded parent in execute mode. A
// finished draft reopened with /plan/reopen (chat mode) and then discarded
// landed on the draft path: "Writing your draft." for typed edits, a repeat
// "Your draft is ready", and /plan answering 409. Real controller and static,
// stubbed models.
async function runDiscard(stub, { content, revision, parent }) {
  const writes = [];
  const row = (fields) => ({ contentId: 'c1', ...fields, async save() { return this; } });
  const rev = row(revision);
  const par = parent ? row(parent) : null;
  stub(Content, 'findByNumber', async () => content);
  stub(Plan, 'findProposed', async () => null);
  stub(Plan, 'findDraft', async () => rev);
  stub(Plan, 'findById', async () => rev);
  stub(Plan, 'findOne', async (q) => (par && q.status === par.status && q.version === par.version ? par : null));
  stub(Content, 'updateOne', async (filter, update) => { writes.push({ filter, update }); return {}; });
  const res = makeRes();
  await planController.reject({ params: { contentNumber: 1 }, workspace: { _id: 'w1' }, user: { userId: 'u1' } }, res);
  return { res, writes, rev, par };
}
const reopened = (over = {}) => article1({ _id: 'c1', mode: 'plan', activePlanId: null, articleGeneratedPlanId: V1, ...over });
const revisionV2 = (over = {}) => ({ _id: V2, version: 2, parentVersion: 1, status: 'draft', ...over });
const supersededV1 = () => ({ _id: V1, version: 1, status: 'superseded', sections: V1_SECTIONS });

test('B91 follow-up: discarding a revision reopened from a finished draft goes back to chat mode on its outline', () => withStubs(async (stub) => {
  // Headings renamed since the draft: the recorded mode decides, not the heading match.
  const { res, writes, rev, par } = await runDiscard(stub, {
    content: reopened({ blocks: renamedDraft() }), revision: revisionV2({ enteredFromMode: 'chat' }), parent: supersededV1(),
  });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(rev.status, 'archived');
  assert.equal(par.status, 'approved', 'the outline the draft came from is back');
  assert.equal(res.body.mode, 'chat');
  assert.equal(String(res.body.currentPlan._id), V1);
  assert.deepEqual(res.body.event.modeChanged, { from: 'plan', to: 'chat' });
  assert.deepEqual(writes, [{ filter: { _id: 'c1' }, update: { $set: { mode: 'chat', activePlanId: V1 } } }]);
  // B91: not the outline's article write; B122: not a draft run (both need execute mode).
  assert.equal(isPlanArticleWrite({ ...reopened(), mode: 'chat', activePlanId: V1 }), false);
}));

test('B91 follow-up: discarding a revision reopened from execute mode goes back to the draft path, as before', () => withStubs(async (stub) => {
  const { res, writes } = await runDiscard(stub, {
    content: reopened({ blocks: draftOf(V1_SECTIONS.map((s) => s.heading)) }), revision: revisionV2({ enteredFromMode: 'execute' }), parent: supersededV1(),
  });
  assert.equal(res.body.mode, 'execute');
  assert.deepEqual(writes[0].update, { $set: { mode: 'execute', activePlanId: V1 } });
}));

test('B91 follow-up: a revision made before the field falls back like withdraw (R6: only a cut-short draft takes the draft path)', () => withStubs(async (stub) => {
  // A finished draft, one whose headings were edited, one with a section
  // missing: chat mode on the outline.
  for (const blocks of [draftOf(V1_SECTIONS.map((s) => s.heading)), renamedDraft(), draftOf([V1_SECTIONS[0].heading])]) {
    const r = await runDiscard(stub, { content: reopened({ blocks }), revision: revisionV2(), parent: supersededV1() });
    assert.equal(r.res.body.mode, 'chat');
  }
  // One a system limit cut short: the draft path.
  const r = await runDiscard(stub, { content: reopened({ articleGenIncomplete: true, blocks: draftOf(V1_SECTIONS.map((s) => s.heading)) }), revision: revisionV2(), parent: supersededV1() });
  assert.equal(r.res.body.mode, 'execute');
}));

test('B99 kept: discarding a draft started from a finished draft (the approved outline never superseded) is unchanged', () => withStubs(async (stub) => {
  // /plan in chat mode keeps the approved outline active; there is no
  // superseded parent to revive, so the article simply leaves plan mode.
  const { res, writes } = await runDiscard(stub, {
    content: reopened({ activePlanId: V1 }), revision: revisionV2({ enteredFromMode: 'chat' }), parent: null,
  });
  assert.equal(res.body.mode, 'chat');
  assert.equal(res.body.currentPlan, null);
  assert.deepEqual(writes.map((w) => w.update), [
    { $set: { mode: 'chat', activePlanId: null } }, // only matches while the discarded draft is active
    { $set: { mode: 'chat' } },
  ]);
}));

test('B91 way out: afterwards /grammar and a typed question run again at 3 of 3', async () => {
  for (const body of [
    { goal: 'Fix grammar', mode: 'sequential', commandName: 'grammar' },
    { goal: 'What is this article about?', mode: 'freeform' },
  ]) {
    const { res, captured } = await runAgent({
      content: article1({ mode: 'execute', activePlanId: V1, blocks: A1_BODY }),
      quota: FREE_FULL, body,
      events: [{ type: 'complete', completion: { stopReason: 'done' } }],
    });
    assert.equal(res.statusCode, 200, JSON.stringify(res.jsonBody));
    assert.ok(captured.startAgent, 'engine started');
  }
});

test('B91 way out: a draft written outside plan mode goes back to the normal editor', () => withStubs(async (stub) => {
  const content = article1({ _id: 'c1', mode: 'execute', activePlanId: V2, articleGeneratedPlanId: null });
  const v2 = planRow({ _id: V2, version: 2, status: 'approved' });
  const { res, writes } = await runWithdraw(stub, { content, plans: [v2] });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.mode, 'chat');
  assert.equal(res.body.currentPlan, null);
  assert.deepEqual(writes[0].update, { $set: { mode: 'chat', activePlanId: null } });
  assert.equal(v2.status, 'archived');
}));

test('B91 way out: refused when there is nothing to set aside, while a run writes, or when the article moved on', () => withStubs(async (stub) => {
  const v1 = planRow({ _id: V1, version: 1, status: 'approved' });
  // The outline on screen already produced the draft.
  let r = await runWithdraw(stub, { content: article1({ _id: 'c1', mode: 'execute', activePlanId: V1 }), plans: [v1] });
  assert.equal(r.res.statusCode, 409);
  assert.equal(r.res.body.code, 'NOTHING_TO_WITHDRAW');
  assert.equal(r.writes.length, 0);
  // An AI run is still streaming on the article.
  const live = { runId: 'run1', writerId: 'writer-12345', expiresAt: new Date(Date.now() + 60000), ended: false };
  const v2 = planRow({ _id: V2, version: 2, status: 'approved' });
  r = await runWithdraw(stub, { content: article1({ _id: 'c1', mode: 'execute', activePlanId: V2, aiRun: live }), plans: [v2] });
  assert.equal(r.res.statusCode, 409);
  assert.equal(r.res.body.code, 'busy');
  assert.equal(r.writes.length, 0);
  // An ended run's grace period does not block it.
  r = await runWithdraw(stub, { content: article1({ _id: 'c1', mode: 'execute', activePlanId: V2, aiRun: { ...live, ended: true } }), plans: [planRow({ _id: V2, version: 2, status: 'approved' })] });
  assert.equal(r.res.statusCode, 200);
  // The article was approved onto another outline meanwhile.
  const v2b = planRow({ _id: V2, version: 2, status: 'approved' });
  r = await runWithdraw(stub, { content: article1({ _id: 'c1', mode: 'execute', activePlanId: V2 }), plans: [v2b], moved: false });
  assert.equal(r.res.statusCode, 409);
  assert.equal(r.res.body.code, 'PLAN_CHANGED');
  assert.equal(v2b.status, 'approved', 'nothing archived when the guarded write did not match');
}));

// ─── The never-analysed draft rule on /ai/inline-edit ────────

const ENGINE_METHODS = ['createSession', 'pushDocument', 'pushBrief', 'pushBrandVoice', 'pushImageStyle', 'pushMode', 'pushPlan', 'pushCFSConfig', 'pushContextFiles'];

async function runInlineEdit(stub, { content, quota }) {
  const calls = { engine: 0, claims: 0, incremented: 0, lookups: 0 };
  for (const m of ENGINE_METHODS) stub(writingEngine, m, async () => {});
  stub(writingEngine, 'createSession', async () => 'sess-1');
  stub(writingEngine, 'inlineEdit', async () => { calls.engine++; return { editedText: 'A tighter sentence.' }; });
  stub(Content, 'findByNumber', async () => content);
  stub(Content, 'findOneAndUpdate', async (filter) => {
    if (filter?.articleQuotaState === 'pending' && content.articleQuotaState === 'pending') { content.articleQuotaState = 'counted'; calls.claims++; return { _id: content._id }; }
    return null;
  });
  stubQuota(stub, quota, calls);
  stub(tierService, 'incrementQuota', async () => { calls.incremented++; });
  const res = makeRes();
  await aiController.inlineEdit({
    params: { contentNumber: '1' }, workspace: { _id: 'w1' }, user: { userId: 'u1' },
    body: { selectedText: 'A long and winding sentence.', instruction: 'Make it shorter.' },
    creditContext: { deductionEnabled: false },
  }, res);
  await tick();
  return { res, calls };
}
const inlineDoc = (over) => ({ _id: { toString: () => 'c1' }, workspaceId: { toString: () => 'w1' }, blocks: [], contentNumber: 1, ...over });

test('B24 rule: inline AI on a never-analysed draft at the limit is refused before any engine work', () => withStubs(async (stub) => {
  const { res, calls } = await runInlineEdit(stub, { content: inlineDoc({ articleQuotaState: 'pending', articleQuotaCtx: FREE_CTX }), quota: FREE_FULL });
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.code, 'ARTICLE_LIMIT_REACHED');
  assert.equal(calls.engine, 0);
  assert.equal(calls.claims, 0);
}));

test('B24 rule: a successful inline edit counts a never-analysed draft once; counted drafts are untouched', () => withStubs(async (stub) => {
  const pending = await runInlineEdit(stub, { content: inlineDoc({ articleQuotaState: 'pending', articleQuotaCtx: FREE_CTX }), quota: { ...FREE_FULL, used: 2 } });
  assert.equal(pending.res.statusCode, 200);
  assert.equal(pending.res.body.editedText, 'A tighter sentence.');
  assert.equal(pending.calls.claims, 1, 'the slot is claimed once');
  assert.equal(pending.calls.incremented, 1, 'and counted once');
  const counted = await runInlineEdit(stub, { content: inlineDoc({ articleQuotaState: 'counted' }), quota: FREE_FULL });
  assert.equal(counted.res.statusCode, 200, 'a counted draft is never refused here, even at 3 of 3');
  assert.equal(counted.calls.lookups, 0, 'no allowance lookup for a counted draft');
  assert.equal(counted.calls.claims, 0);
}));

// ─── B112: an unanswered question ends the run, free ─────────

test('B112: a run that stopped on an unanswered question and wrote nothing is refunded in full', async () => {
  const article2 = { _id: `c-a2-${Math.random()}`, workspaceId: 'w1', contentNumber: 2, blocks: [], targetKeywords: [], mode: 'chat', activePlanId: null, articleQuotaState: 'counted', articleGeneratedAt: new Date('2026-11-20') };
  const { captured } = await runAgent({
    content: article2, quota: FREE_FULL,
    body: { goal: '/facts', mode: 'sequential', commandName: 'facts' }, // QA R9 (item 7): /refresh was removed
    creditContext: { estimatedCredits: 25 },
    events: [
      { type: 'clarify_request', clarify: { sessionId: 's', question: 'How thorough?', options: [{ label: 'Quick' }, { label: 'Thorough' }] } },
      { type: 'clarify_resolved' },
      { type: 'complete', completion: { stopReason: 'clarify_timeout', documentChanged: false } },
    ],
  });
  assert.equal(captured.preDeduct, 25, 'the hold is taken at run start, as before');
  assert.equal(captured.settle, null);
  assert.equal(captured.refunded, 1, 'and given back');
});

test('B112: clarify_timeout is a clean stop, not a system cut', () => {
  assert.deepEqual(computeSettlement({ kind: 'agent', billingClass: 'fullDocPass', reserved: 25, stopReason: 'clarify_timeout', wrote: false }),
    { credits: 0, reason: 'no_write', errored: false });
  // A stop the writer caused never leaves the next generation covered.
  assert.equal(aiController.generationOutcome({ stopReason: 'clarify_timeout' }), 'other');
});

// Review round 1 (S4): the Auto-write plan checklist no longer confirms
// itself after 10 minutes; the engine ends the run with plan_timeout.
test('B112 review S4: an Auto-write whose plan got no answer wrote nothing: refunded in full, no article used', async () => {
  const pending = {
    _id: `c-a4-${Math.random()}`, workspaceId: 'w1', contentNumber: 4, blocks: [], targetKeywords: [], mode: 'chat', activePlanId: null,
    articleGeneratedAt: null, articleQuotaState: 'pending', articleQuotaCtx: { ...FREE_CTX, isUserLevel: false, lifetime: false },
  };
  const { res, captured } = await runAgent({
    content: pending,
    quota: { tier: 'standard', limit: 20, limitType: 'monthly', used: 5 },
    body: { goal: 'Write a comprehensive article about coffee grind size.', mode: 'freeform', intent: 'auto-write' },
    creditContext: { estimatedCredits: 100 },
    events: [
      { type: 'plan_created', payload: { steps: [{ id: 'step-1', title: 'Introduction' }, { id: 'step-2', title: 'Grind size' }] } },
      { type: 'plan_timeout' },
      { type: 'complete', completion: { stopReason: 'plan_timeout', documentChanged: false } },
    ],
  });
  assert.equal(res.statusCode, 200);
  assert.ok(captured.preDeduct > 0, 'the hold is taken at run start, as before');
  assert.equal(captured.settle, null, 'nothing is kept');
  assert.equal(captured.refunded, 1, 'the hold is given back');
  assert.equal(captured.slotClaims, 0, 'the never-analysed article keeps its slot');
  assert.equal(captured.incremented, 0, 'no article is counted');
});

test('B112 review S4: plan_timeout is a clean stop and not a system cut, with or without an earlier write', () => {
  assert.deepEqual(computeSettlement({ kind: 'agent', billingClass: 'articleGenerate', reserved: 100, stopReason: 'plan_timeout', wrote: false }),
    { credits: 0, reason: 'no_write', errored: false });
  // A re-plan after sections were written keeps what they cost, unlabelled.
  assert.deepEqual(computeSettlement({ kind: 'agent', billingClass: 'articleGenerate', reserved: 100, stopReason: 'plan_timeout', wrote: true }),
    { credits: 100, reason: 'reserved', errored: false });
  // The writer caused it: it never leaves the next generation covered.
  assert.equal(aiController.generationOutcome({ stopReason: 'plan_timeout' }), 'other');
});

// ─── QA R5 follow-up (E11): the settlement label, never the number ───────
// Every finished draft settled as "reserved_errored" (writing_complete was
// not a clean stop). The post-deploy checklist watches that label.
const ENGINE_ENDINGS = [
  '', 'done', 'nudges_exhausted', 'stale', 'cancelled', 'max_turns', 'max_edits', 'max_iterations',
  'edits_no_effect', 'edits_refused', 'no_answer', 'clarify_timeout', 'plan_timeout',
  // E11: added.
  'writing_complete', 'all_steps_done', 'target_score_reached', 'user_stopped', 'no_plan', 'plan_proposed', 'plan_needs_review',
];
const ERROR_CODES = ['api_error', 'token_budget', 'output_limit', 'busy', 'repeated_tool_failure', 'a_new_engine_error'];

// ce10 Major 5: a stop that means the run could not finish (couldNotFinish)
// now settles a run that wrote at 0 (rule 2e, owner rule). Every other stop
// still never changes the number.
test('E11 follow-up: no stop reason changes a charge (the number never reads the stop reason) except could-not-finish', () => {
  const { isErrorStop, couldNotFinish, paysUnfinishedFee, unfinishedFee, staleDraft } = require('../src/services/billing/computeSettlement');
  const scenarios = [];
  for (const kind of ['agent', 'chat']) {
    for (const billingClass of ['fullDocPass', 'inlineAction', 'articleGenerate', 'imageGenerate']) {
      for (const wrote of [true, false]) {
        for (const extra of [{}, { reverted: true }, { deliverable: 0 }, { documentChanged: false }, { images: 2 }, { reserved: 0 }, { tokens: 9000 }]) {
          scenarios.push({ kind, billingClass, reserved: 25, wrote, tier: 'standard', ...extra });
        }
      }
    }
  }
  for (const sc of scenarios) {
    const control = computeSettlement({ ...sc, stopReason: 'done' });
    for (const stopReason of [...ENGINE_ENDINGS, ...ERROR_CODES]) {
      const got = computeSettlement({ ...sc, stopReason });
      assert.equal(got.errored, isErrorStop(stopReason));
      if (couldNotFinish(stopReason) && control.credits > 0 && sc.billingClass !== 'imageGenerate' && !(sc.images > 0)) {
        // ce10 B-fee: a 25-credit command or a draft cut by a limit pays the
        // small chat fee, never more than its price.
        if (paysUnfinishedFee({ ...sc, stopReason })) {
          assert.equal(got.credits, Math.min(unfinishedFee(sc.tier), sc.reserved), `${JSON.stringify(sc)} ${stopReason} limit fee`);
          assert.equal(got.reason, 'unfinished_fee');
          continue;
        }
        assert.equal(got.credits, 0, `${JSON.stringify(sc)} ${stopReason} could not finish`);
        assert.equal(got.reason.replace(/_errored$/, ''), 'unfinished');
        continue;
      }
      // ce10 integration: a draft that went stale with sections open pays the
      // same small fee as a draft cut at the turn limit.
      if (staleDraft({ ...sc, stopReason }) && control.credits > 0 && !sc.reverted && !(sc.images > 0)) {
        assert.equal(got.credits, Math.min(unfinishedFee(sc.tier), sc.reserved), `${JSON.stringify(sc)} stale draft fee`);
        assert.equal(got.reason, 'unfinished_fee');
        continue;
      }
      assert.equal(got.credits, control.credits, `${JSON.stringify(sc)} ${stopReason}`);
      // Only the label follows the stop reason.
      if (!couldNotFinish(stopReason)) assert.equal(got.reason.replace(/_errored$/, ''), control.reason, `${JSON.stringify(sc)} ${stopReason}`);
    }
  }
  for (const stop of ENGINE_ENDINGS) assert.equal(isErrorStop(stop), false, `${stop} is a clean ending`);
  for (const stop of ERROR_CODES) assert.equal(isErrorStop(stop), true, `${stop} is an engine error`);
  // The end-to-end finding: a finished draft is "reserved", not "reserved_errored".
  assert.deepEqual(computeSettlement({ kind: 'agent', billingClass: 'articleGenerate', reserved: 100, stopReason: 'writing_complete', wrote: true }),
    { credits: 100, reason: 'reserved', errored: false });
});

test('E11 follow-up: a finished draft and a finished Auto-write still settle at once, at the same price (no hold)', async () => {
  // A hold needs a fullDocPass review run (a command); a command runs the
  // sequential strategy with a whitelist, which never ends writing_complete
  // or all_steps_done. These are the runs that do.
  const cases = [
    { stop: 'writing_complete', content: article1({ mode: 'execute', activePlanId: V2 }), body: { goal: 'Write the draft.', mode: 'execute', outcomeAck: true } },
    { stop: 'all_steps_done', content: article1({ mode: 'chat', activePlanId: null }), body: { goal: 'Write it again', mode: 'freeform', intent: 'auto-write' } },
  ];
  for (const { stop, content, body } of cases) {
    const { captured } = await runAgent({
      content, quota: { tier: 'standard', limit: 20, limitType: 'monthly', used: 5 }, body,
      creditContext: { estimatedCredits: 100 },
      events: [
        { type: 'document_diff', documentContent: '# Coffee grind guide\n\n## Why grind size matters\n\nNew text.' },
        { type: 'complete', completion: { stopReason: stop, documentChanged: true } },
      ],
    });
    assert.deepEqual(captured.settle, { txId: 'tx1', actual: captured.preDeduct }, `${stop}: settled at once at its price`);
  }
});

// ─── B81: the reduced settlement is explained ────────────────

const LINKED = '<a href="https://developers.google.com/search/docs/fundamentals/creating-helpful-content">helpful content</a>';
const extArticle = () => ({
  _id: `c-ext-${Math.random()}`, workspaceId: 'w1', contentNumber: 3, targetKeywords: [], mode: 'chat', activePlanId: null,
  articleQuotaState: 'counted', articleGeneratedAt: new Date('2026-11-20'),
  blocks: [{ id: 'b1', type: 'p', text: `Intro that cites ${LINKED}.` }, { id: 'b2', type: 'p', text: 'Second paragraph.' }],
});

test('B81: an /external-link run that added no new link tells the editor it settled at the small fee', async () => {
  const after = 'Intro that cites [helpful content](https://developers.google.com/search/docs/fundamentals/creating-helpful-content).\n\nSecond [paragraph](https://developers.google.com/search/docs/fundamentals/creating-helpful-content/).';
  const { res, captured } = await runAgent({
    content: extArticle(), quota: FREE_FULL,
    body: { goal: '/external-link', mode: 'sequential', commandName: 'external-link' },
    creditContext: { estimatedCredits: 25 },
    events: [
      { type: 'document_diff', documentContent: after },
      { type: 'complete', completion: { stopReason: 'done', documentChanged: true } },
    ],
  });
  assert.deepEqual(captured.settle, { txId: 'tx1', actual: 2 });
  const settled = res.chunks.map((c) => c.match(/^data: (.*)\n\n$/s)).filter(Boolean).map((m) => JSON.parse(m[1])).find((e) => e.type === 'run_settled');
  assert.deepEqual(settled, { type: 'run_settled', charged: 2, full: 25, reason: 'below_deliverable' });
});

test('B81: a run charged its full price sends no settlement note', async () => {
  const after = 'Intro that cites [helpful content](https://developers.google.com/search/docs/fundamentals/creating-helpful-content).\n\nSecond [paragraph](https://example.org/new-source).';
  const { res, captured } = await runAgent({
    content: extArticle(), quota: FREE_FULL,
    body: { goal: '/external-link', mode: 'sequential', commandName: 'external-link' },
    creditContext: { estimatedCredits: 25 },
    events: [
      { type: 'document_diff', documentContent: after },
      { type: 'complete', completion: { stopReason: 'done', documentChanged: true } },
    ],
  });
  assert.deepEqual(captured.settle, { txId: 'tx1', actual: 25 });
  assert.equal(res.chunks.some((c) => c.includes('run_settled')), false);
});

// QA B125 (R6): /external-link on article 1 ended on "The AI got stuck on a
// change that kept failing" with 0 links and was refunded a few seconds later;
// the line never said so. The server now says the run settled at 0, after the
// settlement and after the engine's error.
const sseEvents = (res) => res.chunks.map((c) => c.match(/^data: (.*)\n\n$/s)).filter(Boolean).map((m) => JSON.parse(m[1]));

test('B125 (R6): a run that ended on an engine error and wrote nothing tells the editor it settled at 0, after the error', async () => {
  const { res, captured } = await runAgent({
    content: extArticle(), quota: FREE_FULL,
    body: { goal: '/external-link', mode: 'sequential', commandName: 'external-link' },
    creditContext: { estimatedCredits: 25 },
    events: [
      { type: 'error', code: 'repeated_tool_failure', error: 'The AI got stuck on actions that keep failing, so the run was stopped. old_string not found' },
      { type: 'complete', completion: { stopReason: 'repeated_tool_failure', documentChanged: false } },
    ],
  });
  assert.equal(captured.refunded, 1, 'refunded in full');
  assert.equal(captured.settle, null);
  const events = sseEvents(res);
  const errorAt = events.findIndex((e) => e.type === 'error');
  const settledAt = events.findIndex((e) => e.type === 'run_settled');
  assert.ok(errorAt >= 0, 'the error line reaches the editor');
  assert.deepEqual(events[settledAt], { type: 'run_settled', charged: 0, full: 25, reason: 'free' });
  assert.ok(settledAt > errorAt, 'the settlement is told after the error, once it is decided');
});

test('B125 (R6): an unanswered question that wrote nothing is told free the same way (B112 path)', async () => {
  const article2 = { _id: `c-a2-${Math.random()}`, workspaceId: 'w1', contentNumber: 2, blocks: [], targetKeywords: [], mode: 'chat', activePlanId: null, articleQuotaState: 'counted', articleGeneratedAt: new Date('2026-11-20') };
  const { res } = await runAgent({
    content: article2, quota: FREE_FULL,
    body: { goal: '/facts', mode: 'sequential', commandName: 'facts' }, // QA R9 (item 7): /refresh was removed
    creditContext: { estimatedCredits: 25 },
    events: [{ type: 'complete', completion: { stopReason: 'clarify_timeout', documentChanged: false } }],
  });
  assert.deepEqual(sseEvents(res).filter((e) => e.type === 'run_settled'), [{ type: 'run_settled', charged: 0, full: 25, reason: 'free' }]);
});

test('B125 (R6): nothing reserved (a free command) sends no settlement note', async () => {
  const { res } = await runAgent({
    content: extArticle(), quota: FREE_FULL,
    body: { goal: '/external-link', mode: 'sequential', commandName: 'external-link' },
    creditContext: { estimatedCredits: 0 },
    events: [{ type: 'complete', completion: { stopReason: 'done', documentChanged: false } }],
  });
  assert.equal(res.chunks.some((c) => c.includes('run_settled')), false);
});

// QA R5 integration (F9): the live bubble said why the run cost the small fee,
// the stored row ("Command complete. The AI made 1 edit.") did not, so a
// reload lost it. The stored row now ends with the same sentence.
const storedRows = () => {
  const rows = [];
  const setup = (stub) => {
    stub(threadService, 'getOrCreateActiveThread', async () => ({ _id: 't1' }));
    stub(threadService, 'appendMessage', async (_thread, msg) => { rows.push(msg); return { _id: `m${rows.length}` }; });
    stub(threadService, 'recordTurns', async () => {});
    stub(threadService, 'markSteersApplied', () => {});
    stub(threadService, 'maybeCompactThread', async () => {});
  };
  return { rows, setup };
};

test('B81 integration F9: the stored row of a run settled at the small fee keeps the fee sentence', async () => {
  const after = 'Intro that cites [helpful content](https://developers.google.com/search/docs/fundamentals/creating-helpful-content).\n\nSecond [paragraph](https://developers.google.com/search/docs/fundamentals/creating-helpful-content/).';
  const { rows, setup } = storedRows();
  const { captured } = await runAgent({
    content: extArticle(), quota: FREE_FULL, setup,
    body: { goal: '/external-link', mode: 'sequential', commandName: 'external-link' },
    creditContext: { estimatedCredits: 25 },
    events: [
      { type: 'document_diff', documentContent: after },
      { type: 'complete', completion: { stopReason: 'done', documentChanged: true } },
    ],
  });
  assert.deepEqual(captured.settle, { txId: 'tx1', actual: 2 });
  const stored = rows.find((r) => r.kind === 'assistant');
  assert.ok(stored, 'an assistant row was stored');
  assert.equal(stored.text, 'Command complete. The AI made 1 edit. It added no new links, so you were charged a small edit fee of 2 credits, not 25.');
});

test('B81 integration F9: a run charged its full price stores no fee sentence', async () => {
  const after = 'Intro that cites [helpful content](https://developers.google.com/search/docs/fundamentals/creating-helpful-content).\n\nSecond [paragraph](https://example.org/new-source).';
  const { rows, setup } = storedRows();
  await runAgent({
    content: extArticle(), quota: FREE_FULL, setup,
    body: { goal: '/external-link', mode: 'sequential', commandName: 'external-link' },
    creditContext: { estimatedCredits: 25 },
    events: [
      { type: 'document_diff', documentContent: after },
      { type: 'complete', completion: { stopReason: 'done', documentChanged: true } },
    ],
  });
  assert.equal(rows.find((r) => r.kind === 'assistant')?.text, 'Command complete. The AI made 1 edit.');
});

test('B81 integration F9: the stored fee sentence matches the live one, whatever line it follows', () => {
  const { commandRunReply, settledFeeNote } = require('../src/services/commandRunReply');
  const base = { commandRun: true, docWrites: 2, documentChanged: true, stopReason: 'done' };
  assert.equal(commandRunReply({ ...base, settledFee: { charged: 1, full: 25 }, commandName: 'facts' }, ''),
    'Command complete. The AI made 2 edits. It added nothing new, so you were charged a small edit fee of 1 credit, not 25.');
  assert.equal(commandRunReply({ ...base, stopReason: 'max_turns', settledFee: { charged: 2, full: 25 }, commandName: 'external-link' }, ''),
    'The command stopped before it finished. The AI made 2 edits. It added no new links, so you were charged a small edit fee of 2 credits, not 25.');
  // Not a reduced settlement: no sentence.
  for (const settledFee of [null, undefined, { charged: 25, full: 25 }, { charged: 'x', full: 25 }]) {
    assert.equal(settledFeeNote(settledFee, 'external-link'), '');
  }
});

// ─── B102: Internal Links charges only for results and keeps them ───

async function runInternalLinks(stub, { suggestions, body = {} }) {
  const calls = { charged: 0, writes: [] };
  stub(Content, 'findByNumber', async () => ({ _id: 'c1', contentNumber: 1, workspaceId: 'w1', locked: false, targetKeywords: ['ai search optimization'], country: 'US', language: 'en' }));
  stub(Content, 'updateOne', async (...a) => { calls.writes.push(a); return {}; });
  stub(b2cb, 'buildAvailableLinks', async () => [{ url: 'https://site.test/a', title: 'A page', relevance: 'high' }]);
  stub(creditService, 'deductForRequest', async () => { calls.charged++; return {}; });
  const realFetch = global.fetch;
  global.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ suggestions, count: suggestions.length }) });
  const res = makeRes();
  try {
    await analysisController.internalLinks({
      params: { contentNumber: 1 }, workspace: { _id: 'w1' }, user: { userId: 'u1' },
      body: { sections: [{ heading: 'Intro', text: 'Some text.' }], ...body },
    }, res);
  } finally {
    global.fetch = realFetch;
  }
  return { res, calls };
}

test('B102: a search that finds nothing is free and keeps nothing', () => withStubs(async (stub) => {
  const { res, calls } = await runInternalLinks(stub, { suggestions: [] });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.charged, false);
  assert.deepEqual(res.body.suggestions, []);
  assert.equal(calls.charged, 0, 'no charge for no results');
  assert.equal(calls.writes.length, 0);
}));

test('B102: a search that finds links is charged once and its results are kept on the article', () => withStubs(async (stub) => {
  const found = [
    { url: 'https://site.test/a', title: 'A page', anchor: 'a page', section: 'Intro', snippet: 'Some text.', relevance: 'high', score: 0.9 },
    { url: 'https://site.test/b', title: 'B page', anchor: 'b page', section: 'Intro', snippet: 'More.', relevance: 'weird', score: 'x' },
  ];
  const { res, calls } = await runInternalLinks(stub, { suggestions: found, body: { draftSig: 'k3j9x' } });
  assert.equal(res.body.charged, true);
  assert.equal(res.body.suggestions.length, 2);
  assert.ok(res.body.foundAt instanceof Date);
  assert.equal(calls.charged, 1);
  assert.equal(calls.writes.length, 1);
  const [filter, update] = calls.writes[0];
  assert.deepEqual(filter, { _id: 'c1' });
  const kept = update.$set.internalLinkSuggestions;
  assert.equal(kept.draftSig, 'k3j9x');
  assert.ok(kept.foundAt instanceof Date);
  assert.deepEqual(kept.suggestions[1], { url: 'https://site.test/b', title: 'B page', anchor: 'b page', section: 'Intro', snippet: 'More.', relevance: 'low', score: 0 });
}));

// QA R5 integration (F2): a Refresh used to charge 10 credits for the same
// pages the writer had already linked. The fake engine below suggests every
// candidate it is sent (the worst case: the matcher finds them all again).
async function runLinkSearch(stub, { inventory, body = {}, publishedUrl = '' }) {
  const calls = { charged: 0, writes: [], engine: [] };
  stub(Content, 'findByNumber', async () => ({ _id: 'c1', contentNumber: 1, workspaceId: 'w1', locked: false, targetKeywords: ['coffee grind size'], country: 'US', language: 'en', publishedUrl }));
  stub(Content, 'updateOne', async (...a) => { calls.writes.push(a); return {}; });
  // Models the real function: `exclude` drops pages before the `limit` cut (N5).
  stub(b2cb, 'buildAvailableLinks', async (_ws, _kw, _sec, { limit = 30, exclude = null } = {}) => inventory
    .filter((url) => !(exclude && exclude(url)))
    .slice(0, limit)
    .map((url) => ({ url, title: `Page ${url}`, relevance: 'high' })));
  stub(creditService, 'deductForRequest', async () => { calls.charged++; return {}; });
  const realFetch = global.fetch;
  global.fetch = async (_url, init) => {
    const sent = JSON.parse(init.body).links.map((l) => l.url);
    calls.engine.push(sent);
    const suggestions = sent.map((url) => ({ url, title: `Page ${url}`, anchor: 'grind size', section: 'Intro', snippet: '', relevance: 'high', score: 1 }));
    return { ok: true, status: 200, text: async () => JSON.stringify({ suggestions, count: suggestions.length }) };
  };
  const res = makeRes();
  try {
    await analysisController.internalLinks({
      params: { contentNumber: 1 }, workspace: { _id: 'w1' }, user: { userId: 'u1' },
      body: { sections: [{ heading: 'Intro', text: 'Pick the grind size first.' }], draftSig: 'k3j9x', ...body },
    }, res);
  } finally {
    global.fetch = realFetch;
  }
  return { res, calls };
}

test('B102 integration F2: a Refresh that would only find pages the draft already links is not charged', () => withStubs(async (stub) => {
  // The editor sends its hrefs normalised (no trailing slash, host lower case);
  // the inventory has them in another form.
  const { res, calls } = await runLinkSearch(stub, {
    inventory: ['https://site.test/guide/', 'https://Site.test/beans', 'https://site.test/water#top'],
    body: { linked: ['https://site.test/guide', 'https://site.test/beans', 'https://site.test/water'] },
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.suggestions, []);
  assert.equal(res.body.charged, false, 'the editor then says "You were not charged."');
  assert.equal(res.body.reason, undefined, 'not the "no crawled pages" answer');
  assert.equal(calls.engine.length, 0, 'nothing new to look for: the engine does not run');
  assert.equal(calls.charged, 0);
  assert.equal(calls.writes.length, 0, 'the kept results stay as they were');
}));

test('B102 integration F2: only pages the draft does not link are searched, charged and kept', () => withStubs(async (stub) => {
  const { res, calls } = await runLinkSearch(stub, {
    inventory: ['https://site.test/guide', 'https://site.test/beans', 'https://site.test/water'],
    body: { linked: ['https://site.test/guide/', 'https://elsewhere.test/x'] },
  });
  assert.deepEqual(calls.engine, [['https://site.test/beans', 'https://site.test/water']]);
  assert.deepEqual(res.body.suggestions.map((s) => s.url), ['https://site.test/beans', 'https://site.test/water']);
  assert.equal(res.body.charged, true);
  assert.equal(calls.charged, 1);
  const kept = calls.writes[0][1].$set.internalLinkSuggestions;
  assert.deepEqual(kept.suggestions.map((s) => s.url), ['https://site.test/beans', 'https://site.test/water']);
}));

test('B102 integration F2: an editor that sends no list keeps today\'s search, without the article\'s own page', () => withStubs(async (stub) => {
  for (const linked of [undefined, 'not a list', [42, null, 'x'.repeat(3000)]]) {
    const { res, calls } = await runLinkSearch(stub, {
      inventory: ['https://site.test/guide', 'https://site.test/this-article'],
      publishedUrl: 'https://site.test/this-article/',
      body: linked === undefined ? {} : { linked },
    });
    assert.deepEqual(calls.engine, [['https://site.test/guide']], `linked=${JSON.stringify(linked)?.slice(0, 40)}`);
    assert.equal(res.body.charged, true);
  }
}));

test('B102: the kept results come back for free after a reload', () => withStubs(async (stub) => {
  const foundAt = new Date('2026-11-25T08:00:00Z');
  const kept = { suggestions: [{ url: 'https://site.test/a', title: 'A page', anchor: 'a page', section: 'Intro', snippet: '', relevance: 'high', score: 1 }], foundAt, draftSig: 'abc' };
  let doc = { _id: 'c1', locked: false, internalLinkSuggestions: kept };
  stub(Content, 'findByNumber', async () => doc);
  let res = makeRes();
  await analysisController.getInternalLinks({ params: { contentNumber: 1 }, workspace: { _id: 'w1' } }, res);
  assert.deepEqual(res.body, { suggestions: kept.suggestions, count: 1, foundAt, draftSig: 'abc' });
  doc = { _id: 'c1', locked: false };
  res = makeRes();
  await analysisController.getInternalLinks({ params: { contentNumber: 1 }, workspace: { _id: 'w1' } }, res);
  assert.deepEqual(res.body, { suggestions: [], count: 0, foundAt: null, draftSig: null });
}));

test('B102: kept suggestions are reshaped and capped (the engine reply is not stored as sent)', () => {
  const many = Array.from({ length: 80 }, (_, i) => ({ url: `https://site.test/p${i}`, title: 'T'.repeat(500), anchor: 'x', relevance: 'medium', score: 1, extra: 'dropped' }));
  const kept = analysisController.storedLinkSuggestions([null, { title: 'no url' }, ...many], 'NOT A SIG!');
  assert.equal(kept.suggestions.length, 50);
  assert.equal(kept.suggestions[0].title.length, 300);
  assert.equal('extra' in kept.suggestions[0], false);
  assert.equal(kept.draftSig, null);
});

test('B102: the link inventory drops sign-in, account, cart and checkout pages, and noindex pages', () => withStubs(async (stub) => {
  b2cb.__resetCaches();
  const chain = (rows) => ({ sort() { return this; }, select() { return this; }, limit() { return this; }, lean: async () => rows });
  stub(Sitemap, 'find', () => chain([{ _id: 's1' }]));
  stub(CrawlPage, 'find', () => chain([
    { url: 'https://site.test/', title: 'Acme - AI Search Optimization Platform', depth: 0 },
    { url: 'https://site.test/login', title: 'Log in | Acme', depth: 1 },
    { url: 'https://site.test/register', title: 'Create your account | Acme', depth: 1 },
    { url: 'https://site.test/en/sign-in', title: 'Sign in', depth: 1 },
    { url: 'https://site.test/account/settings', title: 'Account settings', depth: 2 },
    { url: 'https://site.test/reset-password', title: 'Reset your password', depth: 2 },
    { url: 'https://site.test/cart', title: 'Your cart', depth: 1 },
    { url: 'https://site.test/checkout/step-1', title: 'Checkout', depth: 2 },
    { url: 'https://site.test/blog/ai-search-visibility', title: 'AI Search Visibility', depth: 2 },
    { url: 'https://site.test/blog/how-to-login-to-wordpress', title: 'How to log in to WordPress', depth: 2 },
    { url: 'https://site.test/thank-you', title: 'Thanks for signing up', depth: 2, noindex: true },
  ]));
  const links = await b2cb.buildAvailableLinks('000000000000000000000001', 'ai search optimization', []);
  const urls = links.map((l) => l.url.replace('https://site.test', ''));
  for (const gone of ['/login', '/register', '/en/sign-in', '/account/settings', '/reset-password', '/cart', '/checkout/step-1', '/thank-you']) {
    assert.ok(!urls.includes(gone), `${gone} is not a link target`);
  }
  for (const kept of ['/', '/blog/ai-search-visibility', '/blog/how-to-login-to-wordpress']) {
    assert.ok(urls.includes(kept), `${kept} stays a link target`);
  }
  // The allowlist (made-up link detection) still knows every crawled page.
  b2cb.__resetCaches();
  const allow = await b2cb.buildAllowlistUrls('000000000000000000000001');
  assert.ok(allow.includes('https://site.test/login'));
  assert.ok(allow.includes('https://site.test/thank-you'));
}));

// QA R5 follow-up (N6) and last round (Y3): a search on an article whose kept
// results were found on an older draft ('olddraft1'). Two candidate pages;
// the engine finds the beans page, or nothing.
const N6_KEPT = { suggestions: [{ url: 'https://site.test/guide', title: 'Guide', anchor: 'grind size', section: 'Intro', snippet: '', relevance: 'high', score: 1 }], foundAt: new Date('2026-11-25T08:00:00Z'), draftSig: 'olddraft1' };
async function runKeptSearch(stub, { linked, engineFinds, keptNow = N6_KEPT, draftSig = 'newdraft2', sections = [{ heading: 'Intro', text: 'x' }] }) {
  const writes = [];
  let engineRuns = 0;
  stub(Content, 'findByNumber', async () => ({ _id: 'c1', contentNumber: 1, workspaceId: 'w1', locked: false, targetKeywords: ['coffee grind size'], country: 'US', language: 'en', internalLinkSuggestions: keptNow }));
  stub(Content, 'updateOne', async (...a) => { writes.push(a); return {}; });
  stub(b2cb, 'buildAvailableLinks', async (_ws, _kw, _sec, { exclude = null } = {}) => ['https://site.test/guide', 'https://site.test/beans']
    .filter((url) => !(exclude && exclude(url))).map((url) => ({ url, title: url, relevance: 'high' })));
  stub(creditService, 'deductForRequest', async () => ({}));
  const realFetch = global.fetch;
  global.fetch = async () => {
    engineRuns++;
    const suggestions = engineFinds ? [{ url: 'https://site.test/beans', title: 'Beans', anchor: 'beans', section: 'Intro', snippet: '', relevance: 'high', score: 1 }] : [];
    return { ok: true, status: 200, text: async () => JSON.stringify({ suggestions, count: suggestions.length }) };
  };
  const res = makeRes();
  try {
    await analysisController.internalLinks({ params: { contentNumber: 1 }, workspace: { _id: 'w1' }, user: { userId: 'u1' }, body: { sections, linked, draftSig } }, res);
  } finally {
    global.fetch = realFetch;
  }
  return { res, writes, engineRuns };
}

// QA R5 follow-up (N6): a free empty search ran on this draft, so the kept
// results are current for it; a reload no longer says the draft changed.
test('B102 follow-up N6: a search that finds nothing new moves the kept results\' draft signature, and only then', () => withStubs(async (stub) => {
  const run = (opts) => runKeptSearch(stub, opts);
  const moved = [{ _id: 'c1' }, { $set: { 'internalLinkSuggestions.draftSig': 'newdraft2' } }];
  // Every candidate already linked: no engine run, the signature moves.
  let r = await run({ linked: ['https://site.test/guide', 'https://site.test/beans'] });
  assert.equal(r.engineRuns, 0);
  assert.deepEqual(r.writes, [moved]);
  // The engine ran and found nothing new: the signature moves.
  r = await run({ linked: ['https://site.test/guide'], engineFinds: false });
  assert.equal(r.engineRuns, 1);
  assert.deepEqual(r.writes, [moved]);
  // Nothing kept, an unchanged signature, or a bad one: no write.
  for (const args of [{ keptNow: null }, { draftSig: 'olddraft1' }, { draftSig: 'NOT A SIG!' }]) {
    r = await run({ linked: ['https://site.test/guide'], engineFinds: false, ...args });
    assert.equal(r.writes.length, 0, JSON.stringify(args));
  }
  // A search that found something keeps its own results (and signature), as before.
  r = await run({ linked: ['https://site.test/guide'], engineFinds: true });
  assert.equal(r.writes.length, 1);
  assert.equal(r.writes[0][1].$set.internalLinkSuggestions.draftSig, 'newdraft2');
}));

// QA R5 last round (Y3): an empty search also follows a rewrite that took a
// suggested phrase out (that page is searched again and its phrase is gone).
// The kept signature moves only while every kept suggestion still fits the
// draft: its page linked, or its phrase still in the text the search ran on.
// Otherwise a reload hid "Your draft changed since these were found" and
// showed the out-of-date suggestion as current.
test('B102 last round Y3: an empty search moves the kept signature only while every kept suggestion is linked or its phrase is in the draft', () => withStubs(async (stub) => {
  const two = { ...N6_KEPT, suggestions: [...N6_KEPT.suggestions, { url: 'https://site.test/beans', title: 'Beans', anchor: 'coffee beans', section: 'Intro', snippet: '', relevance: 'medium', score: 0.5 }] };
  const run = (linked, text, more = {}) => runKeptSearch(stub, { keptNow: two, linked, engineFinds: false, sections: [{ heading: 'Intro', text }], ...more });
  const moved = [{ _id: 'c1' }, { $set: { 'internalLinkSuggestions.draftSig': 'newdraft2' } }];
  // The rewrite took "grind size" out and neither page is linked: no write.
  let r = await run([], 'Pick the grind first, then the coffee beans.');
  assert.equal(r.engineRuns, 1);
  assert.equal(r.res.body.charged, false);
  assert.deepEqual(r.writes, []);
  // Both phrases still there (any case, any white space, any section): it moves.
  r = await runKeptSearch(stub, { keptNow: two, linked: [], engineFinds: false, sections: [{ heading: 'Intro', text: 'Nothing here.' }, { heading: 'Beans', text: 'Pick the Grind\n size, then the coffee beans.' }] });
  assert.deepEqual(r.writes, [moved]);
  // The guide is linked (its phrase may be gone), the beans phrase is there: it moves.
  r = await run(['https://site.test/guide/'], 'Read our guide, then pick the coffee beans.');
  assert.deepEqual(r.writes, [moved]);
  // The guide is linked, the beans phrase is only part of a word: no write.
  r = await run(['https://site.test/guide'], 'Read our guide, then pick the coffee beansprouts.');
  assert.deepEqual(r.writes, []);
  // Every candidate linked (no engine run): the same rule, and both are linked.
  r = await run(['https://site.test/guide', 'https://site.test/beans'], 'x');
  assert.equal(r.engineRuns, 0);
  assert.deepEqual(r.writes, [moved]);
  // An editor that sends no list (an older build): only the phrases count.
  r = await run(undefined, 'Pick the grind size and the coffee beans.');
  assert.deepEqual(r.writes, [moved]);
  r = await run(undefined, 'Pick the coffee beans.');
  assert.deepEqual(r.writes, []);
}));

test('B102 last round Y3: anchorInSections is the editor\'s test (InternalLinksPanel.test.tsx runs the same cases)', () => {
  const { anchorInSections } = analysisController;
  const sec = (...texts) => texts.map((text, i) => ({ heading: `H${i}`, text }));
  // Any case, white space read as one space, in any section.
  assert.equal(anchorInSections(sec('Pick the Grind\n  Size first.'), 'grind size'), true);
  assert.equal(anchorInSections(sec('Nothing here.', 'Then (grind size).'), 'grind  size'), true);
  assert.equal(anchorInSections(sec("Un café crème, s'il vous plaît."), 'café crème'), true);
  // Whole words only, as the editor's Insert matches.
  assert.equal(anchorInSections(sec('Pick the grind sizes.'), 'grind size'), false);
  assert.equal(anchorInSections(sec('A regrind size chart.'), 'grind size'), false);
  assert.equal(anchorInSections(sec('Deux cafés crèmes.'), 'café crème'), false);
  assert.equal(anchorInSections(sec('grind_size and grind size2'), 'grind size'), false);
  assert.equal(anchorInSections(sec('grind sizes, then grind size'), 'grind size'), true);
  // Never a heading or an empty phrase.
  assert.equal(anchorInSections([{ heading: 'Grind size', text: 'Pick it first.' }], 'grind size'), false);
  assert.equal(anchorInSections(sec('Pick the grind size.'), '  '), false);
  assert.equal(anchorInSections([], 'grind size'), false);
  // A malformed request is no match, and never throws.
  assert.equal(anchorInSections('not a list', 'grind size'), false);
  assert.equal(anchorInSections([null, { heading: 'H', text: 42 }], 'grind size'), false);
  assert.equal(anchorInSections(sec('grind size'), undefined), false);
});

// QA R5 follow-up (N5): the pages the draft links were taken out AFTER the
// top-30 cut, so a draft linking 25 of its 30 best pages got 5 candidates and
// a Refresh never reached page 31. Real buildAvailableLinks, stubbed models.
const rankedSite = () => Array.from({ length: 40 }, (_, i) => ({
  // All on-topic; depth orders them, page 1 first.
  url: `https://site.test/guide-${i + 1}`, title: `AI search optimization guide ${i + 1}`, depth: i + 1,
}));
const stubSite = (stub) => {
  const chain = (rows) => ({ sort() { return this; }, select() { return this; }, limit() { return this; }, lean: async () => rows });
  stub(Sitemap, 'find', () => chain([{ _id: 's1' }]));
  stub(CrawlPage, 'find', () => chain(rankedSite()));
};

test('B102 follow-up N5: pages left out are taken out before the top-30 cut, and the cache keeps the plain list', () => withStubs(async (stub) => {
  b2cb.__resetCaches();
  stubSite(stub);
  const ws = '000000000000000000000002';
  const plain = await b2cb.buildAvailableLinks(ws, 'ai search optimization', []);
  assert.equal(plain.length, 30);
  assert.equal(plain[29].url, 'https://site.test/guide-30');
  const linked = new Set(Array.from({ length: 25 }, (_, i) => `https://site.test/guide-${i + 1}`));
  const rest = await b2cb.buildAvailableLinks(ws, 'ai search optimization', [], { exclude: (url) => linked.has(url) });
  assert.equal(rest.length, 15, 'pages 26 to 40');
  assert.deepEqual([rest[0].url, rest[14].url], ['https://site.test/guide-26', 'https://site.test/guide-40']);
  // The excluded call did not poison the cache the AI brief reads.
  const again = await b2cb.buildAvailableLinks(ws, 'ai search optimization', []);
  assert.deepEqual(again.map((l) => l.url), plain.map((l) => l.url));
}));

test('B102 follow-up N5: a Refresh on a draft linking 25 of its 30 best pages searches pages 26 to 40', () => withStubs(async (stub) => {
  b2cb.__resetCaches();
  stubSite(stub);
  const calls = { charged: 0, engine: [] };
  stub(Content, 'findByNumber', async () => ({ _id: 'c1', contentNumber: 1, workspaceId: '000000000000000000000003', locked: false, targetKeywords: ['ai search optimization'], country: 'US', language: 'en' }));
  stub(Content, 'updateOne', async () => ({}));
  stub(creditService, 'deductForRequest', async () => { calls.charged++; return {}; });
  const realFetch = global.fetch;
  global.fetch = async (_url, init) => {
    const sent = JSON.parse(init.body).links.map((l) => l.url);
    calls.engine.push(sent);
    return { ok: true, status: 200, text: async () => JSON.stringify({ suggestions: [{ url: sent[0], title: 't', anchor: 'a', section: 'Intro', snippet: '', relevance: 'high', score: 1 }], count: 1 }) };
  };
  const res = makeRes();
  try {
    await analysisController.internalLinks({
      params: { contentNumber: 1 }, workspace: { _id: 'w1' }, user: { userId: 'u1' },
      body: { sections: [{ heading: 'Intro', text: 'AI search optimization basics.' }], linked: Array.from({ length: 25 }, (_, i) => `https://site.test/guide-${i + 1}`) },
    }, res);
  } finally {
    global.fetch = realFetch;
  }
  assert.equal(calls.engine.length, 1);
  assert.equal(calls.engine[0].length, 15);
  assert.ok(calls.engine[0].includes('https://site.test/guide-31'), 'page 31 is a candidate now');
  assert.ok(!calls.engine[0].includes('https://site.test/guide-1'), 'a linked page is not');
  assert.equal(res.body.charged, true);
}));

test('B102: the crawler records noindex from meta robots, googlebot and X-Robots-Tag', () => {
  const page = (meta) => `<html><head><title>T</title>${meta}</head><body><a href="/x">x</a></body></html>`;
  assert.equal(crawler.extractLinksAndTitle(page('<meta name="robots" content="noindex, follow">'), 'https://x.test/', 'x.test').noindex, true);
  assert.equal(crawler.extractLinksAndTitle(page('<meta name="Googlebot" content="none">'), 'https://x.test/', 'x.test').noindex, true);
  assert.equal(crawler.extractLinksAndTitle(page('<meta name="robots" content="index, follow, max-snippet:-1">'), 'https://x.test/', 'x.test').noindex, false);
  assert.equal(crawler.extractLinksAndTitle(page('<meta name="description" content="noindex is a word here">'), 'https://x.test/', 'x.test').noindex, false);
  assert.equal(crawler.extractLinksAndTitle(page(''), 'https://x.test/', 'x.test').noindex, false);
  assert.equal(crawler.robotsSaysNoindex('googlebot: noindex'), true);
  assert.equal(crawler.robotsSaysNoindex('googlebot: noindex, nofollow'), true);
  assert.equal(crawler.robotsSaysNoindex('NOINDEX,NOFOLLOW'), true);
  assert.equal(crawler.robotsSaysNoindex('noindex'), true);
  assert.equal(crawler.robotsSaysNoindex('unavailable_after: 2026-12-01'), false);
  assert.equal(crawler.robotsSaysNoindex('max-image-preview: none'), false, 'about image previews, not indexing');
  assert.equal(crawler.robotsSaysNoindex('max-image-preview:none, max-snippet:-1'), false);
  assert.equal(crawler.robotsSaysNoindex('index, follow'), false);
  assert.equal(crawler.robotsSaysNoindex(''), false);
  assert.equal(crawler.robotsSaysNoindex(undefined), false);
});

// ─── B101: the word target is a whole number from 300 to 10,000 ───

async function runUpdate(stub, body) {
  const doc = { _id: 'c3', contentNumber: 3, analysisStatus: 'idle', targetKeywords: ['k'], locked: false, articleQuotaState: 'counted' };
  let updated = null;
  stub(Content, 'findOneAndUpdate', async (_q, set) => { updated = set; Object.assign(doc, set.$set || {}); return doc; });
  stub(Content, 'findByIdAndUpdate', async () => ({}));
  stub(Content, 'findById', async () => null);
  stub(auditService, 'fromReq', () => {});
  const res = makeRes();
  await contentController.updateContent({ user: { userId: 'u1' }, workspace: { _id: 'w1' }, params: { contentNumber: '3' }, body }, res);
  return { res, updated };
}

test('B101: update refuses a word target outside 300 to 10,000 or not a whole number, and stores nothing', () => withStubs(async (stub) => {
  for (const bad of [-500, 0, 1, 50, 299, 10001, 999999, 1800.5, '1800', null, true]) {
    const { res, updated } = await runUpdate(stub, { contentType: 'how-to', targetWordCount: bad });
    assert.equal(res.statusCode, 400, `value ${JSON.stringify(bad)}`);
    assert.equal(res.body.code, 'INVALID_WORD_COUNT');
    assert.equal(updated, null, `nothing stored for ${JSON.stringify(bad)}`);
  }
  for (const good of [300, 1800, 10000]) {
    const { res } = await runUpdate(stub, { contentType: 'how-to', targetWordCount: good });
    assert.notEqual(res.statusCode, 400, `value ${good}`);
  }
}));

test('B101: create refuses a bad word target before taking a content number, and stores a good one', () => withStubs(async (stub) => {
  let numbers = 0;
  let created = null;
  stub(Content, 'getNextContentNumber', async () => { numbers++; return 42; });
  stub(Content, 'create', async (doc) => { created = doc; return { ...doc, toObject() { return { ...doc }; } }; });
  stub(tierService, 'getOrgTierConfig', async () => ({ tier: 'free', config: {} }));
  stub(auditService, 'fromReq', () => {});
  const req = (body) => ({ user: { userId: 'u1' }, workspace: { _id: 'w1', organizationId: 'org1' }, body: { title: 'T', deferAnalysis: true, ...body } });
  let res = makeRes();
  await contentController.createContent(req({ targetWordCount: 999999 }), res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'INVALID_WORD_COUNT');
  assert.equal(numbers, 0, 'no content number taken');
  assert.equal(created, null);
  res = makeRes();
  await contentController.createContent(req({ targetWordCount: 1800 }), res);
  assert.equal(res.statusCode, 201);
  assert.equal(created.targetWordCount, 1800);
  res = makeRes();
  await contentController.createContent(req({}), res);
  assert.equal(res.statusCode, 201);
  assert.equal('targetWordCount' in created, false, 'absent stays absent (schema default)');
}));
