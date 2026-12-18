/**
 * Phase 3 — AI-tracker analyzer moved from Anthropic-direct Haiku 4.5 to
 * Kimi K2 (moonshotai/kimi-k2-0905) via OpenRouter. This pins the rewritten
 * request shape + OpenRouter/OpenAI response parsing, which the main tracker
 * suite never exercises (it runs the regex fallback with no API key).
 *
 * No network: global.fetch is stubbed to return OpenRouter-shaped payloads.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { analyzeResponse } = require('../src/services/aiTrackerScanEngine');

const AI_RESPONSE =
  'For SEO, Suparank is a strong AI-SEO platform. Ahrefs and Semrush are also popular. ' +
  'See [suparank.com](https://suparank.com/blog) for details.';

// Build a valid OpenRouter/OpenAI chat-completions payload wrapping `content`.
function orResponse(content, { finish = 'stop', pIn = 800, pOut = 60 } = {}) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      model: 'moonshotai/kimi-k2.5',
      choices: [{ message: { content }, finish_reason: finish }],
      usage: { prompt_tokens: pIn, completion_tokens: pOut },
    }),
  };
}

const GOOD_JSON = JSON.stringify({
  brands: ['Suparank', 'Ahrefs', 'Semrush'],
  citationUrls: ['https://suparank.com/blog'],
  sentiment: { label: 'positive', score: 85 },
});

let origFetch, origKey, lastReq;

beforeEach(() => {
  origFetch = global.fetch;
  origKey = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = 'test-key';
  lastReq = null;
});
afterEach(() => {
  global.fetch = origFetch;
  if (origKey === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = origKey;
});

describe('Phase 3: Kimi/OpenRouter tracker analyzer', () => {
  it('calls OpenRouter with Kimi and parses a well-formed response', async () => {
    global.fetch = async (url, opts) => {
      lastReq = { url, opts };
      return orResponse(GOOD_JSON);
    };

    const r = await analyzeResponse(AI_RESPONSE, 'best seo tools', 'Suparank', 'suparank.com', null);

    // Request shape — the actual swap under test.
    assert.equal(lastReq.url, 'https://openrouter.ai/api/v1/chat/completions');
    const body = JSON.parse(lastReq.opts.body);
    assert.equal(body.model, 'moonshotai/kimi-k2.5'); // auditModels default since 2026-12 (k2-0905 retired)
    assert.equal(body.temperature, 0);
    assert.match(lastReq.opts.headers.Authorization, /^Bearer /);

    // Parse — NOT the fallback (fallback returns position null).
    assert.equal(r.mentioned, true);
    assert.equal(typeof r.position, 'number');
    assert.ok(r.brandRanking.some((b) => /suparank/i.test(b.brandName)));
    assert.equal(r.sentiment, 'positive');
    assert.ok(r.sentimentScore >= 80);
    assert.ok(r.citationCount >= 1);
  });

  it('strips a ```json fenced response', async () => {
    global.fetch = async () => orResponse('```json\n' + GOOD_JSON + '\n```');
    const r = await analyzeResponse(AI_RESPONSE, 'q', 'Suparank', 'suparank.com', null);
    assert.equal(r.mentioned, true);
    assert.ok(r.brandRanking.length >= 1 && r.brandRanking[0].brandName);
  });

  it('parses a truncated (finish_reason=length) but still-valid JSON', async () => {
    global.fetch = async () => orResponse(GOOD_JSON, { finish: 'length' });
    const r = await analyzeResponse(AI_RESPONSE, 'q', 'Suparank', 'suparank.com', null);
    assert.equal(r.mentioned, true); // finish_reason only warns; parse still runs
  });

  it('falls back to regex when OPENROUTER_API_KEY is absent', async () => {
    delete process.env.OPENROUTER_API_KEY;
    let called = false;
    global.fetch = async () => { called = true; return orResponse(GOOD_JSON); };
    const r = await analyzeResponse(AI_RESPONSE, 'q', 'Suparank', 'suparank.com', null);
    assert.equal(called, false, 'must not hit the network without a key');
    assert.equal(r.position, null); // regex fallback signature
  });

  it('falls back on an OpenRouter error status', async () => {
    global.fetch = async () => ({ ok: false, status: 400, json: async () => ({}) });
    const r = await analyzeResponse(AI_RESPONSE, 'q', 'Suparank', 'suparank.com', null);
    assert.equal(r.position, null); // fallback
  });

  // R8 (B35): the analyzer is the other user of the backend's key. Its failure
  // is silent to the user (regex fallback), so the log line is the only
  // witness: it carries the provider's status, code and message, never the key.
  it('a rejected key falls back and logs why, without the key', async () => {
    process.env.OPENROUTER_API_KEY = ' sk-or-v1-TRACKERSECRET ';
    let auth = null;
    global.fetch = async (url, opts) => {
      auth = opts.headers.Authorization;
      return { ok: false, status: 401, text: async () => JSON.stringify({ error: { code: 401, message: 'User not found.' } }) };
    };
    const warned = [];
    const realWarn = console.warn;
    console.warn = (...a) => warned.push(a.map(String).join(' '));
    let r;
    try {
      r = await analyzeResponse(AI_RESPONSE, 'q', 'Suparank', 'suparank.com', null);
    } finally {
      console.warn = realWarn;
    }
    assert.equal(r.position, null); // fallback
    assert.equal(auth, 'Bearer sk-or-v1-TRACKERSECRET', 'the key is sent trimmed');
    const line = warned.find((l) => l.includes('analyzeResponse failed'));
    assert.ok(line, 'one line');
    assert.ok(line.includes('code=llm_auth') && line.includes('status=401') && line.includes('cause=key_rejected'));
    assert.ok(line.includes('provider_code=401') && line.includes('User not found.'));
    assert.ok(!warned.join('\n').includes('TRACKERSECRET'));
  });

  it('a blank key is no key: regex fallback, no call', async () => {
    process.env.OPENROUTER_API_KEY = '   ';
    let called = false;
    global.fetch = async () => { called = true; return orResponse(GOOD_JSON); };
    const r = await analyzeResponse(AI_RESPONSE, 'q', 'Suparank', 'suparank.com', null);
    assert.equal(called, false);
    assert.equal(r.position, null);
  });
});

// QA Nov 2026 (c09): the analyzer shares the audit's key and model. A failed
// LLM analysis still bills the scan, so (1) it now degrades through the same
// model list as the audit before giving up, and (2) a result analysed by the
// regex fallback says so.
describe('analyzer model fallback list and the degraded flag', () => {
  const { auditModels, AUDIT_DEFAULT_MODELS } = require('../src/services/auditModels');
  const { runScan } = require('../src/services/aiTrackerScanEngine');
  const AiTrackerScan = require('../src/models/AiTrackerScan');
  const mongoose = require('mongoose');

  it('sends the same models list as the audit (AUDIT_MODELS override included)', async () => {
    const saved = process.env.AUDIT_MODELS;
    try {
      delete process.env.AUDIT_MODELS;
      global.fetch = async (url, opts) => { lastReq = { url, opts }; return orResponse(GOOD_JSON); };
      await analyzeResponse(AI_RESPONSE, 'q', 'Suparank', 'suparank.com', null);
      let body = JSON.parse(lastReq.opts.body);
      assert.deepEqual(body.models, AUDIT_DEFAULT_MODELS);
      assert.equal(body.model, AUDIT_DEFAULT_MODELS[0]);
      assert.ok(body.models.length > 1, 'there is a model to fall back to');

      process.env.AUDIT_MODELS = 'a/one, b/two';
      await analyzeResponse(AI_RESPONSE, 'q', 'Suparank', 'suparank.com', null);
      body = JSON.parse(lastReq.opts.body);
      assert.deepEqual(body.models, ['a/one', 'b/two']);
      assert.deepEqual(body.models, auditModels());
      assert.equal(body.model, 'a/one');
    } finally {
      if (saved === undefined) delete process.env.AUDIT_MODELS; else process.env.AUDIT_MODELS = saved;
    }
  });

  it('a failed analysis is marked fallback; a good one is not', async () => {
    global.fetch = async () => ({ ok: false, status: 400, json: async () => ({}) });
    const bad = await analyzeResponse(AI_RESPONSE, 'q', 'Suparank', 'suparank.com', null);
    assert.equal(bad.fallback, true);
    global.fetch = async () => orResponse(GOOD_JSON);
    const good = await analyzeResponse(AI_RESPONSE, 'q', 'Suparank', 'suparank.com', null);
    assert.notEqual(good.fallback, true);
  });

  async function scanWithAnalyzer(analyzer) {
    const env = {};
    for (const k of ['CHATGPT_API_KEY', 'PERPLEXITY_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY']) env[k] = process.env[k];
    process.env.CHATGPT_API_KEY = '';
    process.env.PERPLEXITY_API_KEY = '';
    process.env.ANTHROPIC_API_KEY = '';
    process.env.GEMINI_API_KEY = 'test';
    const origWarn = console.warn;
    const origLog = console.log;
    console.warn = () => {};
    console.log = () => {};
    global.fetch = async (url) => {
      const u = String(url);
      const jsonRes = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => '', headers: { get: () => null } });
      if (u.includes('generativelanguage')) {
        return jsonRes({
          candidates: [{ content: { parts: [{ text: AI_RESPONSE }] } }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
        });
      }
      if (u.includes('openrouter.ai')) return analyzer();
      throw new Error(`unexpected fetch in test: ${u}`);
    };
    try {
      return await runScan({ domain: 'suparank.com', name: 'Suparank', defaultModels: ['gemini'] },
        [{ _id: 'p1', prompt: 'best seo tool' }], [], async () => {}, undefined);
    } finally {
      console.warn = origWarn;
      console.log = origLog;
      for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  }

  it('runScan: a scan whose LLM analysis failed carries the degraded flag on the result and on the scan', async () => {
    const out = await scanWithAnalyzer(async () => ({ ok: false, status: 400, json: async () => ({}) }));
    const pr = out.results[0].platforms[0];
    assert.equal(pr.error, false, 'still a usable (and billed) result');
    assert.equal(pr.analysisDegraded, true);
    assert.equal(pr.position, null);
    assert.equal(out.degraded, true);
    assert.equal(out.degradedCount, 1);
    assert.equal(out.telemetry.fallbackCount, 1);
  });

  it('runScan: a healthy analysis is not flagged', async () => {
    const out = await scanWithAnalyzer(async () => orResponse(GOOD_JSON));
    const pr = out.results[0].platforms[0];
    assert.equal(pr.analysisDegraded, false);
    assert.equal(out.degraded, false);
    assert.equal(out.degradedCount, 0);
  });

  it('the scan model keeps the flag (strict casting used to drop undeclared fields)', () => {
    const doc = new AiTrackerScan({
      trackerId: new mongoose.Types.ObjectId(),
      results: [{ promptId: new mongoose.Types.ObjectId(), prompt: 'q', platforms: [
        { platformId: 'gemini', analysisDegraded: true },
        { platformId: 'chatgpt' },
      ] }],
    }).toObject();
    assert.equal(doc.results[0].platforms[0].analysisDegraded, true);
    assert.equal(doc.results[0].platforms[1].analysisDegraded, false);
  });
});
