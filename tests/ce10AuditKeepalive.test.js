'use strict';

// ce10 Major 6: Writing Quality timed out with HTTP 524 after about 2 min on
// 2 of 2 runs, and Content Audit on 1 of 4. The edge (Cloudflare, ~100 s)
// cuts a response that sends no byte for that long, and streamAudit sent its
// first byte (headers included: Node holds res.writeHead until the first
// write) only with the first COMPLETE criterion. These tests pin that the
// headers and a first byte go out at once, that SSE comments keep the line
// warm while the model is slow, that they stop when the stream ends, and that
// billing is unchanged (charged once on a completed audit, never on a failure).
//
// No network: global.fetch is replaced per test.

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const AiCostLedger = require('../src/models/AiCostLedger');
const Content = require('../src/models/Content');
const tierService = require('../src/services/tierService');
const creditService = require('../src/services/creditService');
const { streamAudit } = require('../src/controllers/contentController');

const real = {
  create: AiCostLedger.create,
  findOneAndUpdate: Content.findOneAndUpdate,
  getOrgTierConfig: tierService.getOrgTierConfig,
  deductForRequest: creditService.deductForRequest,
  fetch: global.fetch,
  error: console.error,
  key: process.env.OPENROUTER_API_KEY,
};
let deducted = 0;

beforeEach(() => {
  deducted = 0;
  process.env.OPENROUTER_API_KEY = 'sk-or-test-key';
  AiCostLedger.create = async (doc) => doc;
  Content.findOneAndUpdate = async () => ({});
  tierService.getOrgTierConfig = async () => ({ tier: 'professional', config: {} });
  creditService.deductForRequest = async () => { deducted++; };
  console.error = () => {};
});

afterEach(() => {
  AiCostLedger.create = real.create;
  Content.findOneAndUpdate = real.findOneAndUpdate;
  tierService.getOrgTierConfig = real.getOrgTierConfig;
  creditService.deductForRequest = real.deductForRequest;
  global.fetch = real.fetch;
  console.error = real.error;
  if (real.key === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = real.key;
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function makeRes() {
  const res = {
    _status: 200, written: [], log: [], writableEnded: false, flushed: false,
    writeHead() { this.log.push('head'); },
    flushHeaders() { this.flushed = true; this.log.push('flush'); },
    write(d) { this.written.push(String(d)); this.log.push(String(d)); },
    end() { this.writableEnded = true; this.log.push('end'); },
    status(c) { this._status = c; return this; },
    json() { return this; },
    on() {},
  };
  return res;
}
const makeReq = () => ({ on() {}, creditContext: { orgId: 'org1' }, user: { userId: 'u1' }, workspace: { _id: 'ws1' } });
const ARGS = {
  prompt: 'check this', contentHash: 'h1', contentId: { toString: () => 'c1' },
  dbField: 'writingQualityAudits', errorPrefix: 'AI writing quality check failed', tierQuota: null,
};

/** An upstream whose chunks arrive `delayMs` apart (a slow provider). */
function slowUpstream(chunks, delayMs, { failAt = -1 } = {}) {
  return async () => {
    let i = 0;
    return {
      ok: true, status: 200,
      body: {
        getReader: () => ({
          read: async () => {
            await wait(delayMs);
            if (i === failAt) throw new Error('socket hang up');
            return i < chunks.length ? { done: false, value: Buffer.from(chunks[i++]) } : { done: true };
          },
          cancel: async () => {},
        }),
      },
    };
  };
}

const AUDIT_JSON = JSON.stringify({
  overallScore: 72,
  summary: 'Clear overall.',
  criteria: [{ name: 'Readability', score: 7, status: 'good', feedback: 'Short paragraphs.' }],
});
const chunksOf = (text) => [
  `data: ${JSON.stringify({ choices: [{ delta: { content: text.slice(0, 30) } }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [{ delta: { content: text.slice(30) } }] })}\n\n`,
  'data: [DONE]\n\n',
];

test('the headers and a first byte leave at once, before the model has written anything', async () => {
  global.fetch = slowUpstream(chunksOf(AUDIT_JSON), 40);
  const res = makeRes();
  const done = streamAudit(makeReq(), res, { ...ARGS, keepaliveMs: 0 });
  await wait(10); // the first chunk is still 30 ms away
  assert.equal(res.flushed, true, 'headers flushed right after writeHead');
  assert.deepEqual(res.log.slice(0, 3), ['head', 'flush', ': keepalive\n\n'], 'an SSE comment is the first byte');
  await done;
  assert.ok(res.written.some((w) => w.includes('"type":"complete"')), 'the audit still completes');
});

test('a slow model keeps the line warm with SSE comments, which stop when the stream ends', async () => {
  global.fetch = slowUpstream(chunksOf(AUDIT_JSON), 30);
  const res = makeRes();
  await streamAudit(makeReq(), res, { ...ARGS, keepaliveMs: 8 });
  const keepalives = res.written.filter((w) => w === ': keepalive\n\n').length;
  assert.ok(keepalives >= 4, `several keepalives over ~90 ms of model time (got ${keepalives})`);
  const endAt = res.log.indexOf('end');
  assert.ok(endAt > 0, 'the response ended');
  const writesAfterEnd = res.log.length;
  await wait(40);
  assert.equal(res.log.length, writesAfterEnd, 'no keepalive after the response ended');
  assert.equal(deducted, 1, 'a completed audit is charged once, as before');
  // Every data line still parses for the panel: comments are not data lines.
  for (const w of res.written.filter((x) => x.startsWith('data: '))) JSON.parse(w.slice(6));
});

test('a stream that dies part way stops the keepalive, sends the coded error and charges nothing', async () => {
  global.fetch = slowUpstream(chunksOf(AUDIT_JSON), 20, { failAt: 1 });
  const res = makeRes();
  await streamAudit(makeReq(), res, { ...ARGS, keepaliveMs: 5 });
  assert.ok(res.written.some((w) => w.includes('"code":"llm_stream_failed"')), 'coded error sent');
  const n = res.log.length;
  await wait(30);
  assert.equal(res.log.length, n, 'no keepalive after the failure');
  assert.equal(deducted, 0, 'not charged');
});

test('a client that left gets no keepalive', async () => {
  global.fetch = slowUpstream(chunksOf(AUDIT_JSON), 15);
  const res = makeRes();
  let onClose = null;
  res.on = (ev, fn) => { if (ev === 'close') onClose = fn; };
  const done = streamAudit(makeReq(), res, { ...ARGS, keepaliveMs: 5 });
  await wait(5);
  onClose();
  const n = res.written.length;
  await done;
  await wait(25);
  assert.equal(res.written.length, n, 'nothing written after the client left');
  assert.equal(deducted, 0, 'an audit whose client left is not charged');
});

test('a failure before the stream starts is still a 503 JSON answer with no stream', async () => {
  global.fetch = async () => ({ ok: false, status: 429, body: null, text: async () => '{"error":{"code":429,"message":"Rate limit"}}' });
  const res = makeRes();
  await streamAudit(makeReq(), res, ARGS);
  assert.equal(res._status, 503);
  assert.equal(res.flushed, false, 'no headers flushed');
  assert.equal(res.written.length, 0, 'no keepalive');
});
