'use strict';

/**
 * QA R8 N7: in a long conversation the chat answered an older message.
 *
 * What the model is given as the conversation is built here, from stored rows
 * shaped like the tester's thread: typed questions, slash commands whose
 * stored `text` is a long instruction-heavy goal, a reply-only command
 * (/meta-description, the chat endpoint), run-summary rows, and a summary
 * written before the fix. Cause pinned: every old command row was replayed as
 * its goal, a fresh instruction from the writer on every later run (13 of the
 * 20 user turns and 34 KB of their 37 KB in a 40-row thread built from the
 * real command goals). The engine half is writing-engine
 * internal/engine/r8_n7_test.go.
 */

const test = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');
mongoose.set('bufferCommands', false);

const threadService = require('../src/services/threadService');
const writingEngine = require('../src/services/writingEngine');
const costLedger = require('../src/services/costLedgerService');
const flagService = require('../src/services/flagService');
const tierService = require('../src/services/tierService');
const creditService = require('../src/services/creditService');
const systemSettings = require('../src/services/systemSettingsService');
const aiController = require('../src/controllers/aiController');
const FeatureFlag = require('../src/models/FeatureFlag');
const AiThread = require('../src/models/AiThread');
const AiThreadMessage = require('../src/models/AiThreadMessage');
const Content = require('../src/models/Content');
const Workspace = require('../src/models/Workspace');
const BrandVoice = require('../src/models/BrandVoice');
const Avatar = require('../src/models/Avatar');
const Plan = require('../src/models/Plan');
const UsageTracker = require('../src/models/UsageTracker');
const UserUsageTracker = require('../src/models/UserUsageTracker');

const { shapeThreadForReplay, presentThreadRows } = threadService;

// ─── a thread shaped like the tester's ───────────────────────────────────

/** A command's goal as the editor builds it: a long prompt, then the writer's words. */
function goalOf(name, instruction) {
  const prompt = `TASK: run the ${name} command on the document.\n\nHARD RULES:\n`
    + `- ${name.toUpperCase()}_PROMPT_LINE Do exactly this and nothing else. `.repeat(40)
    + '\n\nOUTPUT FORMAT: use this exact format, nothing else:\n1. Description text here';
  return instruction ? `${prompt}\n\nUser instruction: ${instruction}` : prompt;
}

const META_REPLY = 'Here are three meta description variants:\n\n1. One.\n2. Two.\n3. Three.';
const KEYWORD_REPLY = 'The primary keyword "ai search optimization" appears 2 times in the article.';
const NEWEST = 'how many H2 headings does this article have right now?';

function testerThread() {
  const rows = [];
  let seq = 0;
  const push = (kind, text, displayText, meta) => rows.push({
    seq: seq++, kind, text, displayText, threadId: 'T1', createdAt: new Date('2026-11-28T09:00:00Z'), meta,
  });
  const typed = (text, reply) => {
    const runId = `run-${seq}`;
    push('user', text, '', { runId, channel: 'agent', commandName: '', origin: 'typed' });
    push('assistant', reply, '', { runId, channel: 'agent', docWrites: 0, stopReason: 'done' });
  };
  const command = (name, instruction, reply, docWrites = 0) => {
    const runId = `run-${seq}`;
    push('user', goalOf(name, instruction), `/${name}`, { runId, channel: 'agent', commandName: name, origin: 'command' });
    push('assistant', reply, '', { runId, channel: 'agent', commandName: name, docWrites, stopReason: 'done' });
  };
  // A reply-only command runs on the chat endpoint: no commandName on the row.
  const chatCommand = (name, reply) => {
    const runId = `run-${seq}`;
    push('user', goalOf(name, ''), `/${name}`, { runId, channel: 'chat', origin: 'command' });
    push('assistant', reply, '', { runId, channel: 'chat', docWrites: 0, stopReason: 'done' });
  };
  typed('how many times does the primary keyword appear in the article?', KEYWORD_REPLY);
  chatCommand('meta-description', META_REPLY);
  command('facts', 'add one statistic to the section "Why AI search matters"', 'Nothing was changed. No statistic could be sourced.');
  command('humanize', 'only the introduction', 'Nothing was changed. 2 passages kept the original wording.');
  typed('contents', 'This article has 5 H2 headings.');
  typed('what is the exact text of the H1?', KEYWORD_REPLY);
  command('faq', '', 'Nothing was changed. The edit was refused: it may only add new text.');
  command('readability', 'the section "Competitor gaps"', '(1 section updated by Readability)', 1);
  typed('Add an FAQ section with exactly 3 questions at the very end of the article.', "I've added the FAQ section with three questions at the end of the article.");
  typed(NEWEST, KEYWORD_REPLY);
  command('faq', 'exactly 3 questions', 'Nothing was changed. The edit was refused: it may only add new text.');
  // QA R9 (items 7, 9): kept on purpose. These are old-conversation rows of
  // the removed /refresh and /super-headings: history must still replay them.
  command('refresh', 'Thorough. Only the section "What belongs in a content brief"', 'Nothing was changed. No outdated detail was found.');
  command('super-headings', '', '(2 headings updated by Super headings)', 2);
  chatCommand('meta-description', META_REPLY);
  command('research', 'one new paragraph in the section "How answer engines pick sources"', '(1 section updated by Research)', 1);
  command('external-link', '2 links in the section "A practical checklist"', 'Nothing was changed. The edit was refused.');
  typed('Add this one sentence to the end of the introduction: "AI search is changing how readers find answers."', 'I have updated the internal links in the introduction as instructed.');
  command('grammar', '', '(2 sections updated by Grammar)', 2);
  command('humanize', 'the FAQ answers', 'Nothing was changed. 7 passages kept the original wording.');
  command('facts', 'exactly 2 statistics', '(2 sections updated by Facts)', 2);
  return rows; // 40 rows; the newest message is the 41st and is not stored yet
}

const PROMPT_TEXT = /HARD RULES|OUTPUT FORMAT|_PROMPT_LINE|TASK:/;
const alternates = (msgs) => msgs.every((m, i) => i === 0 || m.role !== msgs[i - 1].role);

// ─── the replay ──────────────────────────────────────────────────────────

test('N7: a long thread replays what the writer did, never a command prompt', () => {
  const rows = testerThread();
  const stored = rows.filter((r) => r.kind === 'user').reduce((n, r) => n + r.text.length, 0);
  assert.ok(stored > 30000, `the stored goals are long (${stored} chars)`);

  const out = shapeThreadForReplay(presentThreadRows(rows));
  assert.strictEqual(out.length, 40, 'every row is replayed: nothing is cut for the budget');
  assert.strictEqual(out[0].role, 'user');
  assert.ok(alternates(out), 'roles alternate');
  assert.strictEqual(out[out.length - 1].role, 'assistant', 'the replay ends on a reply: the engine adds the newest message after it');

  const users = out.filter((m) => m.role === 'user');
  for (const m of users) assert.doesNotMatch(m.content, PROMPT_TEXT, `a command prompt was replayed as a user message: ${m.content.slice(0, 80)}`);
  assert.ok(users.reduce((n, m) => n + m.content.length, 0) < 1500, 'the writer side of the replay is the writer\'s own words');

  // The writer's own messages, as typed, in order.
  assert.strictEqual(out[0].content, 'how many times does the primary keyword appear in the article?');
  assert.strictEqual(out[8].content, 'contents');
  // A command: what was run, and the words typed with it.
  assert.strictEqual(out[2].content, '[Ran the /meta-description command]');
  assert.strictEqual(out[4].content, '[Ran the /facts command] add one statistic to the section "Why AI search matters"');
  assert.strictEqual(out[12].content, '[Ran the /faq command]');
  assert.strictEqual(out[38].content, '[Ran the /facts command] exactly 2 statistics');
  // Replies are untouched (a command's factual line, a chat deliverable).
  assert.strictEqual(out[3].content, META_REPLY);
  assert.strictEqual(out[39].content, '(2 sections updated by Facts)');
});

test('N7: a conversation of typed messages replays exactly as it is stored', () => {
  const rows = [
    { seq: 0, kind: 'user', text: 'Is my introduction too long?', displayText: '', meta: { channel: 'agent', origin: 'typed' } },
    { seq: 1, kind: 'assistant', text: 'No. It is 62 words.', meta: { channel: 'agent' } },
    { seq: 2, kind: 'user', text: 'Make it punchier.\n\nUser instruction: keep the first sentence', displayText: '', meta: { channel: 'agent', origin: 'typed' } },
    { seq: 3, kind: 'assistant', text: '(1 edit applied)', meta: { channel: 'agent' } },
    // A row from before origins, typed (no label).
    { seq: 4, kind: 'user', text: 'and the conclusion?', meta: { channel: 'agent' } },
    { seq: 5, kind: 'assistant', text: 'It is fine.', meta: { channel: 'agent' } },
  ];
  assert.deepStrictEqual(shapeThreadForReplay(presentThreadRows(rows)), rows.map((r) => ({
    role: r.kind, content: r.text,
  })));
});

test('N7: buttons, inline actions and rows from old frontends replay as their label', () => {
  const replay = (row) => shapeThreadForReplay([{ seq: 0, kind: 'user', ...row }, { seq: 1, kind: 'assistant', text: 'ok', meta: {} }])[0].content;
  const goal = goalOf('draft', '');
  assert.strictEqual(replay({ text: goal, displayText: 'Continue', meta: { channel: 'agent', origin: 'button' } }), '[Continue]');
  assert.strictEqual(replay({ text: goal, displayText: '', meta: { channel: 'agent', origin: 'button' } }), '[Continue]');
  assert.strictEqual(replay({ text: goal, displayText: 'Inline edit', meta: { channel: 'chat', origin: 'inline_action' } }), '[Inline edit]');
  // Old frontends: no origin. The command name, or the label that stood in for the goal.
  assert.strictEqual(replay({ text: goal, displayText: '', meta: { channel: 'agent', commandName: 'grammar' } }), '[Ran the /grammar command]');
  assert.strictEqual(replay({ text: goalOf('faq', 'exactly 3'), displayText: '/faq', meta: { channel: 'agent' } }), '[Ran the /faq command] exactly 3');
  // Side channels keep their own wording.
  assert.strictEqual(replay({ text: 'B2B readers', meta: { channel: 'clarify', origin: 'typed' } }), "[Answer to the AI's question] B2B readers");
  assert.strictEqual(replay({ text: '[Plan decision] approve (steps: 1, 2)', meta: { channel: 'plan-confirm', origin: 'button' } }), '[Plan decision] approve (steps: 1, 2)');
});

test('N7: the replay budget counts what is replayed, so long goals no longer push older turns out', () => {
  const rows = [];
  for (let i = 0; i < 30; i++) {
    // 30 goals of about 9k tokens each: one alone used to take over a third of the 24k budget.
    rows.push({ seq: 2 * i, kind: 'user', text: `${'x'.repeat(36000)}\n\nUser instruction: change ${i}`, displayText: '/facts', meta: { channel: 'agent', commandName: 'facts', origin: 'command' } });
    rows.push({ seq: 2 * i + 1, kind: 'assistant', text: `(change ${i} applied)`, meta: { channel: 'agent' } });
  }
  const out = shapeThreadForReplay(rows);
  assert.strictEqual(out.length, 60, 'all 30 turns fit');
  assert.strictEqual(out[0].content, '[Ran the /facts command] change 0');
  assert.doesNotMatch(out[0].content, /some earlier messages in this conversation are not shown/);
});

// ─── stored summaries, and the summarizer's input ────────────────────────

function stubFlag(live) {
  const saved = FeatureFlag.findOne;
  flagService.clearFlagCache();
  FeatureFlag.findOne = () => ({
    select: () => ({ lean: async () => (live ? { enabled: true, implemented: true } : null) }),
  });
  return () => { FeatureFlag.findOne = saved; flagService.clearFlagCache(); };
}

/** The thread as the models serve it: rows by seq window, the newest compaction row. */
function stubThread({ rows, compaction = null, thread }) {
  const saved = {
    tFindOne: AiThread.findOne, tFindById: AiThread.findById, tUpdateOne: AiThread.updateOne, tFindOneAndUpdate: AiThread.findOneAndUpdate,
    mFindOne: AiThreadMessage.findOne, mFind: AiThreadMessage.find, mCreate: AiThreadMessage.create,
    compact: writingEngine.compact, cogs: costLedger.recordForWorkspace,
  };
  const calls = { compact: [], created: [], order: [] };
  let count = thread.messageCount;
  AiThread.findOne = async () => ({ ...thread, messageCount: count });
  AiThread.findById = () => ({ select: () => ({ lean: async () => ({ tokenEstimate: thread.tokenEstimate || 0 }) }) });
  AiThread.updateOne = () => { const r = Promise.resolve({ modifiedCount: 1 }); return r; };
  AiThread.findOneAndUpdate = async () => ({ ...thread, title: 't', messageCount: ++count });
  AiThreadMessage.findOne = async (filter) => (filter.kind === 'compaction' ? compaction : null);
  AiThreadMessage.find = (filter) => {
    const after = filter.seq && typeof filter.seq.$gt === 'number' ? filter.seq.$gt : -1;
    const hit = rows.filter((r) => r.seq > after);
    return { sort: (s) => ({ limit: () => ({ lean: async () => [...hit].sort((x, y) => (s.seq < 0 ? y.seq - x.seq : x.seq - y.seq)) }) }) };
  };
  AiThreadMessage.create = async (doc) => { calls.created.push(doc); calls.order.push(`row:${doc.kind}`); return doc; };
  costLedger.recordForWorkspace = () => Promise.resolve(null);
  writingEngine.compact = async (args) => { calls.compact.push(args); return { summary: 'the new summary', usage: { model: 'm', input_tokens: 1, output_tokens: 1 } }; };
  return {
    calls,
    restore() {
      AiThread.findOne = saved.tFindOne; AiThread.findById = saved.tFindById; AiThread.updateOne = saved.tUpdateOne; AiThread.findOneAndUpdate = saved.tFindOneAndUpdate;
      AiThreadMessage.findOne = saved.mFindOne; AiThreadMessage.find = saved.mFind; AiThreadMessage.create = saved.mCreate;
      writingEngine.compact = saved.compact; costLedger.recordForWorkspace = saved.cogs;
    },
  };
}

// Written by the summary prompt in force before Round 6: it kept "unresolved
// questions" and "the current state of the document work", from command goals.
const OLD_SUMMARY = 'The user asked for 3 meta description variants (benefit-focused, question-based, action/urgency). '
  + 'Unresolved questions: the user asked "what is the exact text of the H1?". '
  + 'Current state of the document work: 5 H2 headings, no FAQ section.';

test('N7: a summary stored before the fix leads as background, and the rows after it are labels', async () => {
  const restoreFlag = stubFlag(true);
  const rows = testerThread();
  const compaction = { seq: 40, kind: 'compaction', text: OLD_SUMMARY, threadId: 'T1', meta: { channel: 'compaction', coversThroughSeq: 15 } };
  const h = stubThread({ rows: [...rows, compaction], compaction, thread: { _id: 'T1', status: 'active', messageCount: 41 } });
  try {
    const payload = await threadService.getReplayPayload('cid');
    const msgs = payload.messages;
    assert.strictEqual(payload.lastSeq, 40);
    assert.ok(alternates(msgs));
    assert.strictEqual(msgs[0].role, 'user');
    assert.ok(msgs[0].content.startsWith(`[Summary of the earlier conversation]\n${OLD_SUMMARY}\n\n[This summary is background.`), msgs[0].content);
    assert.match(msgs[0].content, /already handled, also where it calls one unresolved, open or pending, .*at that time, not now\. Reply to the newest message\.\]$/);
    assert.strictEqual(msgs.filter((m) => m.content.includes(OLD_SUMMARY)).length, 1, 'the summary appears once');
    // Rows 16..39 follow the pair, as labels.
    assert.strictEqual(msgs.length, 2 + 24);
    assert.strictEqual(msgs[2].content, 'Add an FAQ section with exactly 3 questions at the very end of the article.');
    for (const m of msgs.slice(2)) if (m.role === 'user') assert.doesNotMatch(m.content, PROMPT_TEXT);
    assert.strictEqual(msgs[msgs.length - 1].role, 'assistant');
  } finally { h.restore(); restoreFlag(); }
});

test('N7: the summarizer is sent what the writer did too, so a new summary is not a digest of command prompts', async () => {
  const restoreFlag = stubFlag(true);
  const rows = testerThread();
  const h = stubThread({ rows, thread: { _id: 'T1', status: 'active', workspaceId: 'w1', messageCount: 40, tokenEstimate: 30000, tokenEstimateAtCompaction: 0, lastCompactionSeq: -1 } });
  try {
    const done = await threadService.maybeCompactThread({ _id: 'c1', workspaceId: 'w1' });
    assert.ok(done, 'compaction ran');
    const sent = h.calls.compact[0].messages;
    assert.strictEqual(sent.length, 32, 'everything but the newest 8 rows');
    for (const m of sent) assert.doesNotMatch(m.content, PROMPT_TEXT);
    assert.strictEqual(sent[2].content, '[Ran the /meta-description command]');
    assert.strictEqual(done.coversThroughSeq, 31, 'the newest rows are never summarized');
  } finally { h.restore(); restoreFlag(); }
});

// ─── both endpoints: where the history comes from, and in what order ─────

/**
 * Runs the real /ai/agent or /ai/chat handler over the stored thread and
 * records, in order, what reached the engine and the thread.
 */
async function runHandler(kind, body) {
  const saved = [];
  const stub = (obj, key, fn) => { saved.push([obj, key, obj[key]]); obj[key] = fn; };
  const restoreFlag = stubFlag(true);
  const rows = testerThread();
  const h = stubThread({ rows, thread: { _id: 'T1', status: 'active', workspaceId: 'w1', messageCount: 40, tokenEstimate: 9000, tokenEstimateAtCompaction: 0, lastCompactionSeq: -1 } });
  const order = h.calls.order;
  const seen = { seeds: [], goal: null };
  const savedKey = process.env.INTERNAL_API_KEY;
  process.env.INTERNAL_API_KEY = 'k';
  const content = {
    _id: `c-r8-${kind}-${Math.floor(Math.random() * 1e9)}`, workspaceId: 'w1', contentNumber: 1, blocks: [],
    mode: 'chat', targetKeywords: [], articleGeneratedAt: new Date('2026-01-01'),
  };
  const real = systemSettings.getSettings();
  stub(systemSettings, 'getSettings', () => ({ ...real, disabledAgentCommands: [] }));
  stub(Content, 'findByNumber', async () => content);
  stub(Content, 'findByIdAndUpdate', async () => ({}));
  stub(Content, 'findOneAndUpdate', async () => null);
  stub(Workspace, 'findById', () => ({ select: () => ({ lean: async () => ({ workspaceNumber: 1, organizationId: 'org1' }) }), lean: async () => ({ workspaceNumber: 1 }) }));
  stub(BrandVoice, 'findOne', () => ({ lean: async () => null, select: () => ({ lean: async () => null }) }));
  stub(Avatar, 'findOne', () => ({ lean: async () => null }));
  stub(Plan, 'findProposed', async () => null);
  stub(Plan, 'findDraft', async () => null);
  stub(Plan, 'findById', async () => null);
  stub(UsageTracker, 'getCount', async () => 0);
  stub(UserUsageTracker, 'getCount', async () => 0);
  stub(tierService, 'getOrgTierConfig', async () => ({ tier: 'professional', config: { maxArticlesPerMonth: null, articleLimitType: 'monthly' } }));
  stub(tierService, 'incrementQuota', async () => {});
  stub(creditService, 'preDeduct', async () => ({ transactionId: 'tx1' }));
  stub(creditService, 'settle', async () => ({ refunded: 0 }));
  stub(creditService, 'refund', async () => ({ refunded: 0 }));
  for (const m of ['pushDocument', 'pushBrief', 'pushContextFiles', 'pushBrandVoice', 'pushImageStyle', 'pushMode', 'pushPlan', 'pushCFSConfig']) {
    stub(writingEngine, m, async () => {});
  }
  stub(writingEngine, 'createSession', async () => `sess-${content._id}`);
  stub(writingEngine, 'getEngineCapabilities', async () => ({ imageStorage: 'b2' }));
  stub(writingEngine, 'seedMessages', async (_s, msgs) => { order.push('seed'); seen.seeds.push(msgs); return { count: msgs.length }; });
  const stream = () => {
    const events = [
      { type: 'text_delta', textDelta: 'This article has 8 H2 headings.' },
      { type: 'usage', usage: { input_tokens: 100, output_tokens: 20 } },
      { type: 'complete', fullText: 'This article has 8 H2 headings.', completion: { stopReason: 'done', finalText: 'This article has 8 H2 headings.' } },
    ];
    let i = 0;
    return { body: { getReader: () => ({
      read: async () => (i < events.length ? { done: false, value: Buffer.from(`data: ${JSON.stringify(events[i++])}\n\n`) } : { done: true }),
      cancel: async () => {},
    }) } };
  };
  stub(writingEngine, 'startAgent', async (_s, goal) => { order.push('run'); seen.goal = goal; return stream(); });
  stub(writingEngine, 'sendChatMessageStream', async (_s, prompt) => { order.push('run'); seen.goal = prompt; return stream(); });
  const res = {
    statusCode: 200, headersSent: false, writableEnded: false,
    status(c) { res.statusCode = c; return res; },
    json() { res.writableEnded = true; return res; },
    writeHead(c) { res.statusCode = c; res.headersSent = true; },
    write() { return true; },
    end() { res.writableEnded = true; },
    on() {}, once() {},
  };
  const req = {
    params: { workspaceNumber: '1', contentNumber: '1' },
    workspace: { _id: 'w1', organizationId: 'org1' },
    user: { userId: 'u1' },
    body,
    creditContext: { orgId: 'org1', workspaceId: 'w1', deductionEnabled: true, featureKey: kind === 'chat' ? 'aiChat' : 'aiAgent', tier: 'professional', estimatedCredits: kind === 'chat' ? 2 : 25 },
    on() {},
  };
  try {
    await (kind === 'chat' ? aiController.chat(req, res) : aiController.agent(req, res));
    await new Promise((r) => setImmediate(r));
  } finally {
    for (let i = saved.length - 1; i >= 0; i--) { const [o, k, v] = saved[i]; o[k] = v; }
    if (savedKey === undefined) delete process.env.INTERNAL_API_KEY; else process.env.INTERNAL_API_KEY = savedKey;
    aiController.contentSessionMap.delete(content._id.toString());
    h.restore();
    restoreFlag();
  }
  return { order, seen, created: h.calls.created, statusCode: res.statusCode };
}

test('N7 /ai/agent: a typed question is seeded with the labelled history, then stored, then run as the goal alone', async () => {
  const r = await runHandler('agent', { goal: NEWEST, mode: 'freeform' });
  assert.strictEqual(r.statusCode, 200);
  assert.deepStrictEqual(r.order.slice(0, 3), ['seed', 'row:user', 'run'], 'the history is built before the newest message is stored');
  assert.strictEqual(r.seen.seeds.length, 1, 'the history is added once');
  const seed = r.seen.seeds[0];
  assert.strictEqual(seed.length, 40);
  assert.strictEqual(seed[seed.length - 1].role, 'assistant', 'the newest message is not part of the history');
  for (const m of seed) if (m.role === 'user') assert.doesNotMatch(m.content, PROMPT_TEXT);
  assert.strictEqual(r.seen.goal, NEWEST, 'the engine gets the newest message as the run goal, as typed');
  assert.strictEqual(r.created[0].text, NEWEST);
  assert.strictEqual(r.created[0].meta.origin, 'typed');
});

test('N7 /ai/chat: a reply-only command gets the same history; its own goal is stored whole and replayed later as a label', async () => {
  const goal = goalOf('meta-description', '');
  const r = await runHandler('chat', { prompt: goal, displayLabel: '/meta-description', origin: 'command', replyOnly: true });
  assert.strictEqual(r.statusCode, 200);
  assert.deepStrictEqual(r.order.slice(0, 3), ['seed', 'row:user', 'run']);
  for (const m of r.seen.seeds[0]) if (m.role === 'user') assert.doesNotMatch(m.content, PROMPT_TEXT);
  assert.strictEqual(r.seen.goal, goal, 'this run still gets its full prompt');
  assert.strictEqual(r.created[0].text, goal, 'and the row still stores it');
  assert.strictEqual(shapeThreadForReplay([{ ...r.created[0], seq: 40 }, { seq: 41, kind: 'assistant', text: META_REPLY, meta: {} }])[0].content,
    '[Ran the /meta-description command]');
});

test('N7 /ai/agent: a slash command run is given no history at all', async () => {
  const r = await runHandler('agent', { goal: goalOf('grammar', ''), mode: 'sequential', commandName: 'grammar', displayLabel: '/grammar' });
  assert.strictEqual(r.statusCode, 200);
  assert.ok(!r.order.includes('seed'), 'a command runs on a fresh session with no conversation');
  assert.strictEqual(r.created[0].meta.origin, 'command');
});
