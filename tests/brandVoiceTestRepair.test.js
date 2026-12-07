'use strict';
/**
 * Brand Voice QA round 3 (M8 and the test box), end to end through the voice
 * test handler with the engine stubbed: the first draft uses "your" in a
 * voice that bans "you"; the stream then sends { type: 'repairing' }, the
 * repaired text ({ type: 'replace' }) and the check ({ type: 'voice_check' }).
 * The run is charged once, never for the repair, and the slot is kept.
 * A run whose engine sends no text is not charged and gives its slot back.
 */
const test = require('node:test');
const assert = require('node:assert');

const BrandVoiceTestLog = require('../src/models/BrandVoiceTestLog');
const creditService = require('../src/services/creditService');
const costLedger = require('../src/services/costLedgerService');
const controller = require('../src/controllers/brandVoiceController');

function sse(texts) {
  const body = texts.map((t) => `data: ${JSON.stringify({ type: 'text_delta', textDelta: t })}\n\n`).join('')
    + `data: ${JSON.stringify({ type: 'usage', usage: { input_tokens: 10, output_tokens: 20 }, model: 'm' })}\n\n`;
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function streamRes() {
  const r = { written: [], statusCode: 200, headersSent: false, writableEnded: false };
  r.writeHead = (code) => { r.statusCode = code; r.headersSent = true; };
  r.write = (chunk) => { r.written.push(String(chunk)); return true; };
  r.end = () => { r.writableEnded = true; };
  r.on = () => r;
  r.set = () => r;
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; r.headersSent = true; return r; };
  r.events = () => r.written
    .map((w) => w.replace(/^data: /, '').trim())
    .filter((p) => p.startsWith('{'))
    .map((p) => JSON.parse(p));
  return r;
}

let logs;
let charges;
let fetchCalls;
const realFetch = global.fetch;

test.beforeEach(() => {
  logs = [];
  charges = 0;
  fetchCalls = [];
  BrandVoiceTestLog.countDocuments = async () => logs.length;
  BrandVoiceTestLog.findOne = () => ({ sort: () => ({ select: () => ({ lean: async () => null }) }) });
  BrandVoiceTestLog.create = async () => { const l = { _id: `log${logs.length + 1}` }; logs.push(l); return l; };
  BrandVoiceTestLog.deleteOne = async ({ _id }) => { logs = logs.filter((l) => l._id !== _id); };
  creditService.deductForRequest = async () => { charges += 1; };
  costLedger.recordForWorkspace = () => {};
});

test.afterEach(() => {
  global.fetch = realFetch;
});

const draftReq = (input) => ({
  params: {},
  body: {
    input,
    settings: { perspective: 'we', sentenceStyle: 'mixed', humor: 30, useWords: ['folks'], avoidWords: ['you', 'your'] },
  },
  workspace: { _id: 'ws1' },
  user: { userId: 'u1' },
  creditContext: { deductionEnabled: true, estimatedCredits: 2 },
});

test('a banned word is repaired once, the page gets the fixed text and the check, and the run is charged once', async () => {
  global.fetch = async (url, opts) => {
    fetchCalls.push(JSON.parse(opts.body).systemPrompt);
    return fetchCalls.length === 1
      ? sse(['It gets ', 'your players organised.'])
      : sse(['It gets the players organised, folks.']);
  };
  const res = streamRes();
  await controller.testBrandVoice(draftReq('Our app keeps teams organised.'), res);

  // First call: the test prompt carries the hard word-list line.
  assert.match(fetchCalls[0], /Never use these, in any form/);
  assert.match(fetchCalls[0], /"you", "your"/);
  // Second call: the repair prompt.
  assert.strictEqual(fetchCalls.length, 2);
  assert.match(fetchCalls[1], /Remove every one of these words/);

  const events = res.events();
  const types = events.map((e) => e.type);
  assert.deepStrictEqual(types.filter((t) => t !== 'text_delta'), ['quota', 'repairing', 'replace', 'voice_check']);
  assert.deepStrictEqual(events.find((e) => e.type === 'repairing').words, ['you', 'your']);
  assert.strictEqual(events.find((e) => e.type === 'replace').text, 'It gets the players organised, folks.');
  const check = events.find((e) => e.type === 'voice_check');
  assert.strictEqual(check.repaired, true);
  assert.strictEqual(check.repairFailed, false);
  assert.deepStrictEqual(check.check.bannedFound, []);
  assert.deepStrictEqual(check.check.useWordsUsed, ['folks']);
  // No usage or model reaches the browser (D10).
  assert.ok(!res.written.join('').includes('"usage"'));
  assert.strictEqual(charges, 1);
  assert.strictEqual(logs.length, 1);
  assert.ok(res.written[res.written.length - 1].includes('[DONE]'));
});

test('a clean text gets only the check, with no repair call', async () => {
  global.fetch = async (url, opts) => { fetchCalls.push(opts.body); return sse(['We keep the folks on track.']); };
  const res = streamRes();
  await controller.testBrandVoice(draftReq('Our app keeps teams on track.'), res);
  assert.strictEqual(fetchCalls.length, 1);
  const types = res.events().map((e) => e.type).filter((t) => t !== 'text_delta');
  assert.deepStrictEqual(types, ['quota', 'voice_check']);
  assert.strictEqual(charges, 1);
});

test('a run that delivers no text is not charged, gives its slot back, and runs no check', async () => {
  global.fetch = async () => sse([]);
  const res = streamRes();
  await controller.testBrandVoice(draftReq('Our app keeps teams on track.'), res);
  assert.strictEqual(charges, 0);
  assert.strictEqual(logs.length, 0);
  const types = res.events().map((e) => e.type);
  assert.ok(!types.includes('voice_check'));
});
