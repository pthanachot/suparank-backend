'use strict';

// Pricing launch A5: a typed message that asks for the whole article is an
// article run (count-gated like Auto-write), read by the writing engine's own
// classifier. Partial edits keep their price.
//
// Review fixes (A5 high/medium): the engine reports what the run did (a
// Continue that writes a new article and a draft on a stub are "whole"); the
// pre-run reading uses the server's blocks and the session the run reuses,
// never the client's wordCount; a typed message on a stub that the reading
// cannot place is checked against the limit first; a whole-article run that
// slipped past the pre-run check is counted even past the limit. The agent
// handler is driven end to end with a scripted engine (no DB, no network).

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
mongoose.set('bufferCommands', false);

const { classifyAgentRun, typedRunNeedsKind, typedStubNeedsGate, TYPED_ARTICLE_KINDS, TYPED_STUB_WORDS } = require('../src/config/agentBilling');
const writingEngine = require('../src/services/writingEngine');
const aiController = require('../src/controllers/aiController');
const { makeUsageTap } = aiController;
const tierService = require('../src/services/tierService');
const creditService = require('../src/services/creditService');
const Content = require('../src/models/Content');
const Workspace = require('../src/models/Workspace');
const BrandVoice = require('../src/models/BrandVoice');
const Avatar = require('../src/models/Avatar');
const Plan = require('../src/models/Plan');
const UsageTracker = require('../src/models/UsageTracker');
const UserUsageTracker = require('../src/models/UserUsageTracker');

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
  delete process.env.TYPED_ARTICLE_BILLING;
});

const typed = { mode: 'freeform', goal: 'Rewrite the whole article in a friendlier tone.' };

test('classifyAgentRun: whole and rewrite requests are articles; partial edits are not', () => {
  assert.equal(classifyAgentRun(typed, null, { requestKind: 'whole' }), 'articleGenerate');
  assert.equal(classifyAgentRun(typed, null, { requestKind: 'rewrite' }), 'articleGenerate');
  for (const k of ['narrow', 'chat_only', 'continue', 'other', null, undefined, 'WHOLE']) {
    assert.equal(classifyAgentRun(typed, null, { requestKind: k }), 'inlineAction', String(k));
  }
  assert.equal(classifyAgentRun(typed, null), 'inlineAction', 'no kind: the old price');
});

test('classifyAgentRun: a client-sent kind is never read', () => {
  assert.equal(classifyAgentRun({ ...typed, requestKind: 'whole', request: 'whole', kind: 'whole' }, null), 'inlineAction');
});

test('classifyAgentRun: commands keep their own price whatever the kind', () => {
  assert.equal(classifyAgentRun({ mode: 'sequential', commandName: 'grammar' }, null, { requestKind: 'whole' }), 'inlineAction');
  assert.equal(classifyAgentRun({ mode: 'sequential', commandName: 'faq' }, null, { requestKind: 'whole' }), 'fullDocPass');
});

test('typedRunNeedsKind: typed freeform messages only, with a kill switch', () => {
  const gate = { mode: 'freeform' };
  assert.equal(typedRunNeedsKind(typed, gate, false), true);
  assert.equal(typedRunNeedsKind({ ...typed, intent: 'auto-write' }, gate, false), false, 'Auto-write is already an article');
  assert.equal(typedRunNeedsKind(typed, gate, true), false, 'a plan draft is already an article');
  assert.equal(typedRunNeedsKind(typed, { mode: 'sequential' }, false), false, 'commands');
  assert.equal(typedRunNeedsKind({ mode: 'freeform', goal: '  ' }, gate, false), false);
  process.env.TYPED_ARTICLE_BILLING = 'off';
  assert.equal(typedRunNeedsKind(typed, gate, false), false);
  assert.deepEqual([...TYPED_ARTICLE_KINDS].sort(), ['rewrite', 'whole']);
});

test('typedStubNeedsGate: a stub with an open or unread message is checked first', () => {
  assert.equal(TYPED_STUB_WORDS, 150, 'the engine\'s articleStubWords');
  assert.equal(typedStubNeedsGate({ kind: 'other', stub: true }), true);
  assert.equal(typedStubNeedsGate({ kind: null, stub: true, failed: true }), true, 'the classifier failed: fail closed on a stub');
  for (const kind of ['narrow', 'chat_only', 'continue', 'whole', 'rewrite']) {
    assert.equal(typedStubNeedsGate({ kind, stub: true }), false, kind);
  }
  assert.equal(typedStubNeedsGate({ kind: 'other', stub: false }), false, 'an article with a body');
  assert.equal(typedStubNeedsGate({ kind: null, stub: false, failed: true }), false, 'a failure on an article with a body: the backstop');
  assert.equal(typedStubNeedsGate(null), false, 'not a typed run');
});

test('writingEngine.requestKind: posts the goal, the article and the session, reads the kind and size', async () => {
  let sent = null;
  let url = '';
  global.fetch = async (u, opts) => {
    url = String(u);
    sent = JSON.parse(opts.body);
    return { ok: true, status: 200, json: async () => ({ kind: 'rewrite', article_words: 812, stub: false }) };
  };
  const r = await writingEngine.requestKind({ goal: 'Rewrite it all', article: '# T\n\nBody.', articleWords: 812.4, sessionId: 'sess-1' });
  assert.deepEqual(r, { kind: 'rewrite', articleWords: 812, stub: false });
  assert.match(url, /\/api\/request-kind$/);
  assert.deepEqual(sent, { goal: 'Rewrite it all', article: '# T\n\nBody.', article_words: 812, session_id: 'sess-1', previous_kind: '' });

  // Review (A5 medium): the slices fit the engine's 4 MB body cap.
  await writingEngine.requestKind({ goal: 'g'.repeat(30000), article: 'a'.repeat(300000) });
  assert.equal(sent.goal.length, 20000);
  assert.equal(sent.article.length, 200000);

  global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ kind: 'everything' }) });
  assert.deepEqual(await writingEngine.requestKind({ goal: 'x' }), { kind: 'other', articleWords: null, stub: null }, 'unknown answers are other');

  global.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
  await assert.rejects(() => writingEngine.requestKind({ goal: 'x' }), /request-kind failed \(404\)/, 'an older engine throws');
});

test('usage tap: reads completion.request for the post-run backstop', () => {
  const tap = makeUsageTap();
  assert.equal(tap.requestKind(), null);
  tap.addChunk(Buffer.from('data: {"type":"complete","fullText":"done","completion":{"stopReason":"done","request":"whole"}}\n\n'));
  assert.equal(tap.requestKind(), 'whole');
  const old = makeUsageTap();
  old.addChunk(Buffer.from('data: {"type":"complete","fullText":"done","completion":{"stopReason":"done"}}\n\n'));
  assert.equal(old.requestKind(), null, 'an older engine reports nothing');
});

// ─── The agent handler, end to end (trimmed from qaR5QuotaCredits.test.js) ───

function withStubs(fn) {
  const saved = [];
  const stub = (o, k, v) => { saved.push([o, k, o[k]]); o[k] = v; };
  return Promise.resolve(fn(stub)).finally(() => {
    for (let i = saved.length - 1; i >= 0; i--) { const [o, k, v] = saved[i]; o[k] = v; }
  });
}

function makeRes() {
  const res = {
    statusCode: 200, jsonBody: null, headersSent: false, chunks: [],
    status(c) { res.statusCode = c; return res; },
    json(b) { res.jsonBody = b; return res; },
    writeHead() { res.headersSent = true; },
    write(c) { res.chunks.push(String(c)); },
    end() {},
  };
  return res;
}

function makeSseBody(events) {
  const chunks = events.map((e) => Buffer.from(`data: ${JSON.stringify(e)}\n\n`));
  let i = 0;
  return { getReader: () => ({ read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true }), cancel: async () => {} }) };
}

// What the engine streams for a run that wrote, and reports `request`.
const wrote = (request) => [
  { type: 'usage', usage: { input_tokens: 500, output_tokens: 2000 } },
  { type: 'document_diff', patches: [{ op: 'replace' }] },
  { type: 'complete', completion: { stopReason: 'done', documentChanged: true, ...(request ? { request } : {}) } },
];

const PAID_FULL = { tier: 'standard', limit: 10, limitType: 'monthly', used: 10 };
const PAID_ROOM = { tier: 'standard', limit: 10, limitType: 'monthly', used: 4 };
const BODY = [
  { id: 'h', type: 'h1', text: 'CRM for dentists' },
  { id: 'p', type: 'p', text: 'Dental clinics need a CRM that books visits and sends reminders. '.repeat(25) },
];
// A written article (counted, generated before), its body as given.
const article = (over = {}) => ({
  _id: `c-a5-${Math.random()}`, workspaceId: 'w1', contentNumber: 7, mode: 'chat', activePlanId: null,
  articleQuotaState: 'counted', articleGeneratedAt: new Date('2026-12-01'), blocks: BODY, targetKeywords: [],
  ...over,
});

/**
 * Runs aiController.agent with a typed message. `reading` is what the
 * engine's POST /api/request-kind answers (a function of its input, or an
 * Error to throw); `events` is the run's stream.
 */
async function runTyped({ content, quota, goal = 'Write the full article.', reading, events = [] }) {
  const captured = { kindCalls: [], startAgent: null, incremented: 0, slotClaims: 0, stamped: null, preDeduct: null, warns: [] };
  const res = makeRes();
  const realWarn = console.warn;
  console.warn = (...a) => { captured.warns.push(a.join(' ')); };
  try {
    await withStubs(async (stub) => {
      stub(Content, 'findByNumber', async () => content);
      stub(Content, 'findByIdAndUpdate', async (_id, update) => { captured.stamped = update?.$set ?? update; return {}; });
      stub(Content, 'findById', () => ({ select: () => ({ lean: async () => null }) }));
      stub(Content, 'findOneAndUpdate', async (filter, update) => {
        if (update?.$set?.mode) return null;
        if (filter?.articleQuotaState !== 'pending' || content.articleQuotaState !== 'pending') return null;
        content.articleQuotaState = 'counted';
        captured.slotClaims++;
        return { _id: content._id, articleQuotaCtx: content.articleQuotaCtx };
      });
      stub(Workspace, 'findById', () => ({ select: () => ({ lean: async () => ({ organizationId: 'org1', workspaceNumber: 1 }) }) }));
      stub(BrandVoice, 'findOne', () => ({ lean: async () => null }));
      stub(Avatar, 'findOne', () => ({ lean: async () => null }));
      stub(Plan, 'findProposed', async () => null);
      stub(Plan, 'findDraft', async () => null);
      stub(Plan, 'findById', async () => null);
      stub(Plan, 'findOne', () => ({ select: async () => null }));
      stub(tierService, 'getOrgTierConfig', async () => ({ tier: quota.tier, config: { maxArticlesPerMonth: quota.limit, articleLimitType: quota.limitType } }));
      stub(UsageTracker, 'getCount', async () => quota.used);
      stub(UserUsageTracker, 'getCount', async () => quota.used);
      stub(tierService, 'incrementQuota', async () => { captured.incremented++; });
      stub(creditService, 'preDeduct', async (_o, _u, amount) => { captured.preDeduct = amount; return { transactionId: amount > 0 ? 'tx1' : null }; });
      stub(creditService, 'settle', async () => ({ refunded: 0 }));
      stub(creditService, 'refund', async () => ({ refunded: 0 }));
      for (const m of ['pushDocument', 'pushBrief', 'pushContextFiles', 'pushBrandVoice', 'pushImageStyle', 'pushMode', 'pushPlan', 'pushCFSConfig']) {
        stub(writingEngine, m, async () => {});
      }
      stub(writingEngine, 'createSession', async () => `sess-${content._id}`);
      stub(writingEngine, 'getEngineCapabilities', async () => ({ imageStorage: 'b2' }));
      stub(writingEngine, 'requestKind', async (input) => {
        captured.kindCalls.push(input);
        const r = typeof reading === 'function' ? reading(input) : reading;
        if (r instanceof Error) throw r;
        return r;
      });
      stub(writingEngine, 'startAgent', async (_s, _g, _t, _m, _sig, allowedTools, mode) => {
        captured.startAgent = { allowedTools, mode };
        return { body: makeSseBody(events) };
      });
      const req = {
        params: { workspaceNumber: '1', contentNumber: '7' },
        workspace: { _id: 'w1', organizationId: 'org1' },
        user: { userId: 'u1' },
        body: { goal, mode: 'freeform' },
        creditContext: { orgId: 'org1', userId: 'u1', workspaceId: 'w1', deductionEnabled: true, featureKey: 'aiAgent', tier: quota.tier, estimatedCredits: 2 },
        on: () => {},
      };
      await aiController.agent(req, res);
    });
  } finally {
    console.warn = realWarn;
  }
  return { res, captured };
}

test('E2E: a typed request for the whole article is refused at the limit, and counted under it', async () => {
  const blocked = await runTyped({ content: article(), quota: PAID_FULL, reading: { kind: 'whole', articleWords: 300, stub: false } });
  assert.equal(blocked.res.statusCode, 429);
  assert.equal(blocked.res.jsonBody.code, 'ARTICLE_LIMIT_REACHED');
  assert.match(blocked.res.jsonBody.error, /Writing or rewriting the whole article uses another one\./);
  assert.equal(blocked.captured.startAgent, null, 'the engine never ran');

  const ok = await runTyped({ content: article(), quota: PAID_ROOM, reading: { kind: 'whole', articleWords: 300, stub: false }, events: wrote('whole') });
  assert.equal(ok.res.statusCode, 200);
  assert.equal(ok.captured.incremented, 1, 'one article used');
  assert.ok(ok.captured.stamped?.articleGeneratedAt instanceof Date);
});

test('E2E: the pre-run reading gets the server\'s article and the session the run reuses, never the client wordCount', async () => {
  const content = article({ blocks: [{ id: 'h', type: 'h1', text: 'Emptied' }], wordCount: 5000 });
  aiController.contentSessionMap.set(content._id.toString(), { sessionId: 'warm-1', lastUsed: Date.now(), pushHashes: {} });
  try {
    const { captured } = await runTyped({ content, quota: PAID_ROOM, reading: { kind: 'narrow', articleWords: 1, stub: true }, events: wrote('narrow') });
    const sent = captured.kindCalls[0];
    assert.equal(sent.article, '# Emptied', 'the markdown setupSession pushes');
    assert.equal(sent.articleWords, 1, 'the server count, not the client wordCount');
    assert.equal(sent.sessionId, 'warm-1', 'the warm session: its conversation decides a Continue');
  } finally {
    aiController.contentSessionMap.delete(content._id.toString());
  }
  // A memory-stale session is not reused by the run, so it is not read either.
  const stale = article();
  aiController.contentSessionMap.set(stale._id.toString(), { sessionId: 'old-1', lastUsed: Date.now(), memoryStale: true, pushHashes: {} });
  try {
    const { captured } = await runTyped({ content: stale, quota: PAID_ROOM, reading: { kind: 'narrow', articleWords: 300, stub: false }, events: wrote('narrow') });
    assert.equal(captured.kindCalls[0].sessionId, '');
  } finally {
    aiController.contentSessionMap.delete(stale._id.toString());
  }
});

test('E2E: Continue on an emptied article is an article; Continue that finishes one is free', async () => {
  const emptied = () => article({ blocks: [{ id: 'h', type: 'h1', text: 'CRM for dentists' }] });
  // The engine reads Continue with no whole-article run to finish as "whole".
  const blocked = await runTyped({ content: emptied(), quota: PAID_FULL, goal: 'Continue', reading: { kind: 'whole', articleWords: 3, stub: true } });
  assert.equal(blocked.res.statusCode, 429);
  assert.equal(blocked.captured.startAgent, null);

  const counted = await runTyped({ content: emptied(), quota: PAID_ROOM, goal: 'Continue', reading: { kind: 'whole', articleWords: 3, stub: true }, events: wrote('whole') });
  assert.equal(counted.captured.incremented, 1);

  // Finishing a whole-article run the conversation holds.
  const free = await runTyped({ content: article(), quota: PAID_FULL, goal: 'Continue', reading: { kind: 'continue', articleWords: 300, stub: false }, events: wrote('continue') });
  assert.equal(free.res.statusCode, 200, 'not refused at the limit');
  assert.equal(free.captured.incremented, 0, 'no article used');
});

test('E2E: a draft on a stub the reading cannot place (a Thai message) is checked first and counted after', async () => {
  const stub = () => article({ blocks: [{ id: 'h', type: 'h1', text: 'CRM for dentists' }] });
  const thai = 'เขียนบทความเกี่ยวกับ CRM สำหรับคลินิกทันตกรรม';
  // At the limit: refused before the run, with its own sentence.
  const blocked = await runTyped({ content: stub(), quota: PAID_FULL, goal: thai, reading: { kind: 'other', articleWords: 3, stub: true } });
  assert.equal(blocked.res.statusCode, 429);
  assert.match(blocked.res.jsonBody.error, /This article is almost empty, so this message could write the whole article\. That uses another one\./);
  assert.doesNotMatch(blocked.res.jsonBody.error, /—/);
  assert.equal(blocked.captured.startAgent, null);

  // Under the limit: it keeps its edit price; the engine says it drafted.
  const drafted = await runTyped({ content: stub(), quota: PAID_ROOM, goal: thai, reading: { kind: 'other', articleWords: 3, stub: true }, events: wrote('whole') });
  assert.equal(drafted.res.statusCode, 200);
  assert.equal(drafted.captured.preDeduct, 2, 'the edit price was reserved');
  assert.equal(drafted.captured.incremented, 1, 'counted after the run');

  // A small edit on the stub is not counted.
  const small = await runTyped({ content: stub(), quota: PAID_ROOM, goal: thai, reading: { kind: 'other', articleWords: 3, stub: true }, events: wrote('other') });
  assert.equal(small.captured.incremented, 0);

  // An open message on an article with a body is never checked first.
  const body = await runTyped({ content: article(), quota: PAID_FULL, goal: thai, reading: { kind: 'other', articleWords: 300, stub: false }, events: wrote('other') });
  assert.equal(body.res.statusCode, 200);
  assert.equal(body.captured.incremented, 0);
});

test('E2E: the classifier fails. Fail closed on a stub at the limit; elsewhere the backstop counts, past the limit with an alert', async () => {
  const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  const stubbed = await runTyped({ content: article({ blocks: [] }), quota: PAID_FULL, goal: 'write about CRMs for dentists', reading: timeout });
  assert.equal(stubbed.res.statusCode, 429, 'a stub at the limit is refused when the reading failed');
  assert.equal(stubbed.captured.startAgent, null);

  // An article with a body: the run goes ahead at its edit price; the engine
  // reports a whole-article run, which is counted even past the limit.
  const past = await runTyped({ content: article(), quota: PAID_FULL, goal: 'Write the full article.', reading: timeout, events: wrote('whole') });
  assert.equal(past.res.statusCode, 200);
  assert.equal(past.captured.incremented, 1, 'counted over the limit');
  assert.ok(past.captured.warns.some((w) => /ALERT typed whole-article run \(whole\) past the article limit/.test(w)), 'alert line');

  // Under the limit, the same run is counted without an alert.
  const under = await runTyped({ content: article(), quota: PAID_ROOM, goal: 'Write the full article.', reading: timeout, events: wrote('rewrite') });
  assert.equal(under.captured.incremented, 1);
  assert.ok(!under.captured.warns.some((w) => /ALERT/.test(w)));

  // A run that wrote but reports nothing whole is never counted.
  const edit = await runTyped({ content: article(), quota: PAID_FULL, goal: 'Tighten the intro.', reading: timeout, events: wrote('narrow') });
  assert.equal(edit.captured.incremented, 0);
});

test('E2E: a never-counted draft claims its slot through the backstop', async () => {
  const pending = article({ articleQuotaState: 'pending', articleGeneratedAt: null, articleQuotaCtx: { orgId: 'org1', period: '2026-12' } });
  const { res, captured } = await runTyped({ content: pending, quota: PAID_ROOM, goal: 'Continue', reading: new Error('down'), events: wrote('whole') });
  assert.equal(res.statusCode, 200);
  assert.equal(captured.slotClaims, 1, 'the slot claimed once');
  assert.equal(captured.incremented, 1, 'counted once (the claim), not twice');
  assert.ok(captured.stamped?.articleGeneratedAt instanceof Date, 'stamped, so its next whole-article run is a regeneration');
});

test('E2E: TYPED_ARTICLE_BILLING=off turns off the reading and the backstop', async () => {
  process.env.TYPED_ARTICLE_BILLING = 'off';
  const { res, captured } = await runTyped({ content: article(), quota: PAID_FULL, reading: { kind: 'whole', articleWords: 300, stub: false }, events: wrote('whole') });
  assert.equal(res.statusCode, 200);
  assert.equal(captured.kindCalls.length, 0, 'no reading');
  assert.equal(captured.incremented, 0, 'no count');
});
