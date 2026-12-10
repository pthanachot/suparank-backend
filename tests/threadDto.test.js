/**
 * QA Nov 2026 (B43, N3) — the thread history API returns a client DTO, never
 * the stored row: no engineered prompt, no model/tokens, no author userId.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const threadService = require('../src/services/threadService');
const AiThread = require('../src/models/AiThread');
const AiThreadMessage = require('../src/models/AiThreadMessage');

const { toClientThreadMessage } = threadService;

const ENGINEERED = 'You are running /auto-optimize. RULES: 1) never ... [2,000 chars of internal instructions]';

test('user row: the label the bubble showed, never the engineered prompt', () => {
  const dto = toClientThreadMessage({
    seq: 1, kind: 'user', text: ENGINEERED, displayText: '/auto-optimize',
    meta: { runId: 'r', sessionId: 's', userId: 'u-author', channel: 'agent', commandName: 'auto-optimize' },
    createdAt: new Date(0),
  }, 'u-viewer');
  assert.equal(dto.text, '/auto-optimize');
  assert.equal(dto.displayText, '/auto-optimize');
  assert.doesNotMatch(JSON.stringify(dto), /RULES|internal instructions/);
  assert.equal(dto.mine, false);
  assert.equal(dto.meta.userId, undefined);
});

test('typed chat prompt (no label) is what the bubble showed, so it is returned', () => {
  const dto = toClientThreadMessage({ seq: 2, kind: 'user', text: 'make the intro shorter', displayText: '', meta: { userId: 'me' } }, 'me');
  assert.equal(dto.text, 'make the intro shorter');
  assert.equal(dto.mine, true);
});

test('assistant row: reply text kept, meta reduced to the allowlist', () => {
  const dto = toClientThreadMessage({
    seq: 3, kind: 'assistant', text: 'Done.',
    meta: {
      runId: 'r', sessionId: 's', channel: 'chat', model: 'google/gemini-2.5-flash',
      tokensIn: 12000, tokensOut: 400, costUsd: 0.01, docWrites: 2, stopReason: 'done', turns: 3, userId: 'u',
    },
  });
  assert.equal(dto.text, 'Done.');
  assert.deepEqual(dto.meta, { channel: 'chat', docWrites: 2, stopReason: 'done', turns: 3, runId: 'r', sessionId: 's' });
});

test('compaction summary is model-facing and not returned', () => {
  const dto = toClientThreadMessage({ seq: 4, kind: 'compaction', text: 'SUMMARY: user prefers...', meta: {} });
  assert.equal(dto.text, '');
});

test('getThreadHistory maps every row through the DTO', async () => {
  const saved = [[AiThread, 'findOne', AiThread.findOne], [AiThreadMessage, 'find', AiThreadMessage.find]];
  AiThread.findOne = async () => ({ _id: 't1', title: 'x', messageCount: 2, turnsUsed: 0 });
  const rows = [
    { seq: 2, kind: 'assistant', text: 'ok', meta: { model: 'm', tokensIn: 5, userId: 'u1' } },
    { seq: 1, kind: 'user', text: ENGINEERED, displayText: '/facts', meta: { userId: 'u1' } },
  ];
  const chain = { sort: () => chain, skip: () => chain, limit: () => chain, lean: async () => rows.slice() };
  AiThreadMessage.find = () => chain;
  try {
    const h = await threadService.getThreadHistory('c1', { viewerUserId: 'u1' });
    const json = JSON.stringify(h.messages);
    assert.doesNotMatch(json, /RULES|"model"|tokensIn|"userId"/);
    assert.equal(h.messages[0].text, '/facts');
    assert.equal(h.messages[0].mine, true);
  } finally {
    for (const [o, k, v] of saved) o[k] = v;
  }
});

// ── QA B43 follow-up (Nov 21): legacy rows and the data export ──

test('legacy command row with no displayText shows /<command>, never the engineered goal', () => {
  const dto = toClientThreadMessage({
    seq: 4, kind: 'user', text: ENGINEERED, displayText: '',
    meta: { userId: 'u-author', channel: 'agent', commandName: 'auto-optimize' },
  }, 'u-viewer');
  assert.equal(dto.text, '/auto-optimize');
  assert.equal(dto.displayText, '/auto-optimize');
  assert.doesNotMatch(JSON.stringify(dto), /RULES|internal instructions/);
});

test('a commandName that already carries the slash is not doubled', () => {
  const dto = toClientThreadMessage({ seq: 5, kind: 'user', text: ENGINEERED, displayText: '', meta: { commandName: '/title' } });
  assert.equal(dto.text, '/title');
});

test('a typed agent prompt (empty commandName) is returned as typed', () => {
  const dto = toClientThreadMessage({ seq: 6, kind: 'user', text: 'tighten the intro', displayText: '', meta: { commandName: '' } });
  assert.equal(dto.text, 'tighten the intro');
});

test('workspace export: conversations use the client shape (no engineered prompt, model, tokens or userIds)', async () => {
  const exportService = require('../src/services/exportService');
  const Content = require('../src/models/Content');
  const Workspace = require('../src/models/Workspace');
  const AiTracker = require('../src/models/AiTracker');
  const ReportSnapshot = require('../src/models/ReportSnapshot');
  const ReportDesign = require('../src/models/ReportDesign');
  const KeywordResearchHistory = require('../src/models/KeywordResearchHistory');
  const BrandVoice = require('../src/models/BrandVoice');
  const saved = [
    [ReportDesign, 'find', ReportDesign.find],
    [Workspace, 'findById', Workspace.findById], [Content, 'find', Content.find], [AiThread, 'find', AiThread.find],
    [AiThreadMessage, 'find', AiThreadMessage.find], [AiTracker, 'find', AiTracker.find], [ReportSnapshot, 'find', ReportSnapshot.find],
    [KeywordResearchHistory, 'find', KeywordResearchHistory.find], [BrandVoice, 'find', BrandVoice.find],
  ];
  const lean = (val) => ({ select() { return this; }, sort() { return this; }, lean: async () => val });
  Workspace.findById = () => lean({ _id: 'w1', workspaceNumber: 42, name: 'WS' });
  Content.find = (f) => lean(f && f.locked === true ? [] : [{ _id: 'c1', contentNumber: 7, title: 'My Post', blocks: [] }]);
  AiThread.find = () => lean([{
    _id: 'T1', contentId: 'c1', title: 'Optimize', status: 'active', messageCount: 3,
    ownerUserId: null, tokenEstimate: 52000, engineSessionId: 'sess-internal', createdAt: new Date(0), lastMessageAt: new Date(1),
  }]);
  AiThreadMessage.find = () => lean([
    { seq: 0, kind: 'user', text: ENGINEERED, displayText: '/auto-optimize', meta: { userId: 'u-other', commandName: 'auto-optimize', model: 'm' } },
    { seq: 1, kind: 'assistant', text: 'Optimized.', meta: { userId: 'u-other', model: 'google/gemini-2.5-flash', tokensIn: 9000, tokensOut: 300, costUsd: 0.02 } },
    { seq: 2, kind: 'user', text: 'thanks, now shorten it', displayText: '', meta: { userId: 'u-me' } },
  ]);
  AiTracker.find = () => lean([]); ReportSnapshot.find = () => lean([]); ReportDesign.find = () => lean([]);
  KeywordResearchHistory.find = () => lean([]); BrandVoice.find = () => lean([]);
  try {
    const entries = await exportService.serializeWorkspace('w1', '', { viewerUserId: 'u-me' });
    const conv = entries.find((e) => e.name.startsWith('conversations/'));
    assert.ok(conv, 'conversation still exported (portability)');
    const raw = conv.data.toString();
    for (const leak of [/RULES|internal instructions/, /gemini|"model"/, /tokensIn|tokensOut|costUsd|tokenEstimate/, /u-other|u-me|userId/, /sess-internal|engineSessionId/]) {
      assert.doesNotMatch(raw, leak);
    }
    const parsed = JSON.parse(raw);
    assert.deepEqual(parsed.messages.map((m) => m.text), ['/auto-optimize', 'Optimized.', 'thanks, now shorten it']);
    assert.deepEqual(parsed.messages.map((m) => m.mine), [false, false, true], 'the exporter can still tell their own prompts apart');
    assert.equal(parsed.thread.title, 'Optimize');
    assert.equal(parsed.thread.messageCount, 3);
  } finally {
    for (const [o, k, v] of saved) o[k] = v;
  }
});

test('export controller passes the requesting user as the viewer', async () => {
  const exportService = require('../src/services/exportService');
  const exportController = require('../src/controllers/exportController');
  // wl-fix LIFE-7 (D28): the controller streams the archive now
  // (streamWorkspaceArchive), so the stub moved there; the viewer rule is the same.
  const real = { stream: exportService.streamWorkspaceArchive, name: exportService.workspaceArchiveName };
  let seen = null;
  exportService.workspaceArchiveName = async () => 'f.tar.gz';
  exportService.streamWorkspaceArchive = async (id, out, opts) => { seen = { id, opts }; return { entries: 1, bytes: 1 }; };
  const res = { setHeader() {}, status() { return this; }, json() { return this; }, send() { return this; } };
  try {
    await exportController.exportWorkspace({ workspace: { _id: 'w1' }, user: { userId: 'u-me' }, headers: {}, ip: '127.0.0.1' }, res);
    assert.deepEqual(seen, { id: 'w1', opts: { viewerUserId: 'u-me' } });
  } finally {
    exportService.streamWorkspaceArchive = real.stream;
    exportService.workspaceArchiveName = real.name;
  }
});

// ── QA B43 residue (round 4): an explicit origin on every user row ──
// Text is returned only for rows the writer typed; everything else gets a
// short label. Legacy rows (no origin) keep the rule above.

const { resolveUserOrigin, USER_ORIGINS } = threadService;
const CONTINUE_GOAL = 'Continue the previous run from where it stopped. Do not repeat sections already written. [internal continuation contract]';

test('origin typed: the typed text is returned', () => {
  const dto = toClientThreadMessage({ seq: 1, kind: 'user', text: 'tighten the intro', displayText: '', meta: { origin: 'typed', channel: 'agent' } });
  assert.equal(dto.text, 'tighten the intro');
  assert.equal(dto.meta.origin, 'typed');
});

test('origin button: a short label, never the internal goal (Continue has no displayText)', () => {
  const dto = toClientThreadMessage({ seq: 2, kind: 'user', text: CONTINUE_GOAL, displayText: '', meta: { origin: 'button', channel: 'agent' } });
  assert.equal(dto.text, 'Continue');
  assert.equal(dto.displayText, 'Continue');
  assert.doesNotMatch(JSON.stringify(dto), /internal continuation contract|Do not repeat/);
  const approved = toClientThreadMessage({ seq: 3, kind: 'user', text: 'Write the full draft from the approved plan.', displayText: 'Approved the plan', meta: { origin: 'button' } });
  assert.equal(approved.text, 'Approved the plan');
});

test('origin command: /name, even when a long displayText was stored', () => {
  const dto = toClientThreadMessage({ seq: 4, kind: 'user', text: ENGINEERED, displayText: ENGINEERED, meta: { origin: 'command', commandName: 'facts' } });
  assert.equal(dto.text, '/facts');
  const chatCmd = toClientThreadMessage({ seq: 5, kind: 'user', text: ENGINEERED, displayText: '/meta-description', meta: { origin: 'command', channel: 'chat' } });
  assert.equal(chatCmd.text, '/meta-description');
  const bare = toClientThreadMessage({ seq: 6, kind: 'user', text: ENGINEERED, displayText: '', meta: { origin: 'command' } });
  assert.equal(bare.text, 'Command');
  assert.doesNotMatch(JSON.stringify([dto, chatCmd, bare]), /RULES|internal instructions/);
});

test('origin inline_action and system: labels only', () => {
  const inline = toClientThreadMessage({ seq: 7, kind: 'user', text: ENGINEERED, displayText: '', meta: { origin: 'inline_action' } });
  assert.equal(inline.text, 'Inline edit');
  const sys = toClientThreadMessage({ seq: 8, kind: 'user', text: ENGINEERED, displayText: '', meta: { origin: 'system' } });
  assert.equal(sys.text, 'System message');
  // An over-long label is not a label: it is dropped, not returned.
  const long = toClientThreadMessage({ seq: 9, kind: 'user', text: 'x', displayText: ENGINEERED.repeat(3), meta: { origin: 'button' } });
  assert.equal(long.text, 'Continue');
});

test('plan decision rows get a label, with or without an origin (legacy rows too)', () => {
  const legacy = toClientThreadMessage({ seq: 10, kind: 'user', text: '[Plan decision] approve (steps: s1, s2)', displayText: '', meta: { channel: 'plan-confirm' } });
  assert.equal(legacy.text, 'Approved the plan');
  const now = toClientThreadMessage({ seq: 11, kind: 'user', text: '[Plan decision] reject', displayText: '', meta: { channel: 'plan-confirm', origin: 'button' } });
  assert.equal(now.text, 'Rejected the plan');
  const other = toClientThreadMessage({ seq: 12, kind: 'user', text: '[Plan decision] modify', displayText: '', meta: { channel: 'plan-confirm', origin: 'button' } });
  assert.equal(other.text, 'Plan decision');
  assert.doesNotMatch(JSON.stringify([legacy, now, other]), /\[Plan decision\]|steps:/);
  // Someone who TYPES that prefix in chat still sees their own words.
  const typed = toClientThreadMessage({ seq: 13, kind: 'user', text: '[Plan decision] is a weird label', displayText: '', meta: { channel: 'chat', origin: 'typed' } });
  assert.equal(typed.text, '[Plan decision] is a weird label');
});

test('an unknown stored origin falls back to the legacy rule', () => {
  const dto = toClientThreadMessage({ seq: 14, kind: 'user', text: 'hello', displayText: '', meta: { origin: 'robot' } });
  assert.equal(dto.text, 'hello');
  assert.equal(dto.meta.origin, undefined, 'only known origins leave the server');
});

test('resolveUserOrigin: what is stored at append time', () => {
  assert.deepEqual(USER_ORIGINS, ['typed', 'command', 'button', 'inline_action', 'system']);
  // A server-known command wins over whatever the client claims.
  assert.equal(resolveUserOrigin({ clientOrigin: 'typed', commandName: 'facts' }), 'command');
  assert.equal(resolveUserOrigin({ clientOrigin: 'button' }), 'button');
  assert.equal(resolveUserOrigin({ clientOrigin: 'inline_action' }), 'inline_action');
  // A client may not mint system rows.
  assert.equal(resolveUserOrigin({ clientOrigin: 'system' }), 'typed');
  assert.equal(resolveUserOrigin({ clientOrigin: 'Content brief' }), 'typed', 'the door chip label is not an origin');
  // Old frontend, nothing sent: typed when the bubble showed the text itself…
  assert.equal(resolveUserOrigin({}), 'typed');
  // …and NO origin when a label stood in for the text (legacy rule applies).
  assert.equal(resolveUserOrigin({ hasLabel: true }), undefined);
  assert.equal(resolveUserOrigin({ clientOrigin: 'typed', hasLabel: true }), 'typed');
});

test('appendMessage stores the origin on the row', async () => {
  const saved = [[AiThread, 'findOneAndUpdate', AiThread.findOneAndUpdate], [AiThread, 'updateOne', AiThread.updateOne], [AiThreadMessage, 'create', AiThreadMessage.create]];
  let row = null;
  AiThread.findOneAndUpdate = async () => ({ _id: 't1', messageCount: 1, title: 'x' });
  AiThread.updateOne = () => Promise.resolve();
  AiThreadMessage.create = async (r) => { row = r; return r; };
  try {
    await threadService.appendMessage({ _id: 't1' }, { kind: 'user', text: CONTINUE_GOAL, meta: { channel: 'agent', origin: 'button' } });
    assert.equal(row.meta.origin, 'button');
    assert.equal(toClientThreadMessage(row).text, 'Continue');
  } finally {
    for (const [o, k, v] of saved) o[k] = v;
  }
});
