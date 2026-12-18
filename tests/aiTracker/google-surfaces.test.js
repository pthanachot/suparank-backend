/**
 * Google surfaces: Google AI Overviews and Google AI Mode in the AI Tracker,
 * read through DataForSEO's SERP API (gs-fix/SPEC.md sections 2 and 3).
 *
 * Covers the port of engine/internal/dataforseo/serpai.go (parser, task
 * status handling, request rejection), the answer normaliser, the request
 * bodies and market, cost recording, availability, the noAnswer result in
 * runScan (no analyzer call) and in aggregateCompetitors (left out of the
 * denominators).
 *
 * The live fixture is a real AI Mode response captured 2026-07-08 (copied
 * byte for byte from engine/internal/dataforseo/testdata/aio_live.json).
 *
 * Run: node --test tests/aiTracker/google-surfaces.test.js
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const vendorMock = require('./helpers/vendorMock');
const live = require('./fixtures/dataforseo-ai-mode-live.json');

const engine = require('../../src/services/aiTrackerScanEngine');
const AiCostLedger = require('../../src/models/AiCostLedger');
const AiTrackerScan = require('../../src/models/AiTrackerScan');
const { costFor } = require('../../src/config/modelRegistry');

const { parseGoogleAiResult, normalizeGoogleAnswer, getAvailablePlatforms } = engine.__test;

const ENV_KEYS = [
  'DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD', 'TRACKER_GOOGLE_ENGINES',
  'TRACKER_GOOGLE_LOCATION_CODE', 'TRACKER_GOOGLE_LANGUAGE_CODE',
  'CHATGPT_API_KEY', 'GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'PERPLEXITY_API_KEY', 'OPENROUTER_API_KEY',
];
let savedEnv = {};

function restoreEnv() {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
}

/** A DataForSEO envelope around one task's items. */
function serp(items, { cost = 0.002, taskStatus = 20000, topStatus = 20000 } = {}) {
  return {
    status_code: topStatus,
    status_message: topStatus === 20000 ? 'Ok.' : 'Error.',
    cost,
    tasks: [{ status_code: taskStatus, status_message: taskStatus === 20000 ? 'Ok.' : 'Task error.', result: [{ keyword: 'k', items }] }],
  };
}

const clone = (o) => JSON.parse(JSON.stringify(o));

/** Let fire-and-forget costLedger.record() promises settle. */
const settle = () => new Promise((r) => setImmediate(r));

before(() => vendorMock.install());
after(() => {
  vendorMock.uninstall();
});
beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.DATAFORSEO_LOGIN = 'dfs-login';
  process.env.DATAFORSEO_PASSWORD = 'dfs-password';
  delete process.env.TRACKER_GOOGLE_ENGINES;
  delete process.env.TRACKER_GOOGLE_LOCATION_CODE;
  delete process.env.TRACKER_GOOGLE_LANGUAGE_CODE;
  vendorMock.script({});
});
afterEach(() => restoreEnv());

// ─────────────────────────────────────────────────────────────────────────
// Parser (serpai.go parseAIResult)
// ─────────────────────────────────────────────────────────────────────────

describe('parseGoogleAiResult: the live AI Mode capture', () => {
  it('the answer is exactly the parent markdown, with no child text repeated', () => {
    const parent = live.tasks[0].result[0].items[0];
    const { answer } = parseGoogleAiResult(live);
    assert.ok(answer.length > 1000, 'non-empty answer');
    assert.equal(answer, parent.markdown.trim());
    // Each child repeats a section of the parent; taking its text too would
    // duplicate it.
    const fragment = 'The primary biological and behavioral mechanisms include:';
    assert.equal(answer.split(fragment).length - 1, 1, 'a child fragment appears twice');
  });

  it('collects the 16 unique source URLs from parent and child references, in first-seen order', () => {
    const { citations } = parseGoogleAiResult(live);
    assert.equal(citations.length, 16);
    assert.equal(new Set(citations).size, 16, 'duplicates');
    // The parent's references come first.
    assert.equal(citations[0], live.tasks[0].result[0].items[0].references[0].url);
    for (const c of citations) assert.match(c, /^https:\/\//);
  });

  it('only ai_* subtrees count: organic results never leak into the answer or sources', () => {
    const r = parseGoogleAiResult(serp([
      { type: 'organic', text: 'Organic snippet', links: [{ url: 'https://organic.com' }] },
      { type: 'ai_overview', text: 'AI answer', references: [{ url: 'https://ai.com' }] },
    ]));
    assert.equal(r.answer, 'AI answer');
    assert.deepEqual(r.citations, ['https://ai.com']);
  });

  it('an item without its own text recurses; markdown wins over text', () => {
    const r = parseGoogleAiResult(serp([{
      type: 'ai_overview',
      items: [
        { type: 'ai_overview_element', markdown: '**From** markdown.', text: 'From markdown.' },
        { type: 'ai_overview_element', text: 'From text.', links: [{ url: 'https://b.com/wl' }] },
      ],
    }]));
    assert.equal(r.answer, '**From** markdown.\n\nFrom text.');
    assert.deepEqual(r.citations, ['https://b.com/wl']);
  });

  it('drops unsafe and duplicate reference URLs, and tolerates nulls', () => {
    const r = parseGoogleAiResult(serp([null, {
      type: 'ai_overview',
      text: 'Answer.',
      references: [{ url: 'javascript:alert(1)' }, { url: 'http://169.254.169.254/x' }, { url: ' https://a.com/x ' }, null],
      items: [{ type: 'ai_overview_element', references: [{ url: 'https://a.com/x' }], links: null }],
    }]));
    assert.deepEqual(r.citations, ['https://a.com/x']);
  });

  it('skips a task that did not succeed', () => {
    const data = serp([{ type: 'ai_overview', text: 'Answer.' }]);
    data.tasks[0].status_code = 40501;
    assert.equal(parseGoogleAiResult(data).answer, '');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Answer normalisation
// ─────────────────────────────────────────────────────────────────────────

describe('normalizeGoogleAnswer', () => {
  it('empty and numbered labels become the domain; a repeat right after itself is dropped', () => {
    assert.equal(
      normalizeGoogleAnswer('Text.[](https://www.a.com/x) [[1]](https://www.a.com/x)[[2]](https://b.com/y)'),
      'Text.[a.com](https://www.a.com/x) [b.com](https://b.com/y)',
    );
    assert.equal(normalizeGoogleAnswer('See [1](https://www.c.com/p).'), 'See [c.com](https://www.c.com/p).');
  });

  it('keeps real labels, and a link that differs from the one before', () => {
    assert.equal(
      normalizeGoogleAnswer('By [Harvard Health](https://h.edu/a) [[1]](https://h.edu/a)'),
      'By [Harvard Health](https://h.edu/a) [h.edu](https://h.edu/a)',
    );
    // The same link again further on (text between) is kept.
    assert.equal(
      normalizeGoogleAnswer('A.[](https://a.com/x) B.[](https://a.com/x)'),
      'A.[a.com](https://a.com/x) B.[a.com](https://a.com/x)',
    );
    // A repeat across a paragraph break is kept, so the break survives.
    assert.equal(
      normalizeGoogleAnswer('A.[](https://a.com/x)\n\n[](https://a.com/x) B.'),
      'A.[a.com](https://a.com/x)\n\n[a.com](https://a.com/x) B.',
    );
  });

  it('removes unsafe links but keeps their text (a marker has none)', () => {
    assert.equal(
      normalizeGoogleAnswer('see [docs](javascript:alert(1)) and [](http://127.0.0.1/a) [[2]](file:///etc/passwd) end'),
      'see docs and   end',
    );
  });

  it('keeps URLs with parentheses whole, and leaves bracketed text that is not a link', () => {
    assert.equal(
      normalizeGoogleAnswer('A [](https://en.wikipedia.org/wiki/Trial_(film)) [note] x'),
      'A [en.wikipedia.org](https://en.wikipedia.org/wiki/Trial_(film)) [note] x',
    );
  });

  it('appends sources the text does not link, in the appendGeminiSources shape', () => {
    assert.equal(
      normalizeGoogleAnswer('Answer.', ['https://www.a.com/x', 'https://b.com/y']),
      'Answer.\n\nSources: [a.com](https://www.a.com/x) [b.com](https://b.com/y)',
    );
    assert.equal(
      normalizeGoogleAnswer('A [](https://a.com/x#:~:text=fast)', ['https://a.com/x', 'https://b.com/y']),
      'A [a.com](https://a.com/x#:~:text=fast)\n\nSources: [b.com](https://b.com/y)',
      'a URL already linked (same page) is not listed again',
    );
    assert.equal(normalizeGoogleAnswer('Answer.', ['javascript:alert(1)']), 'Answer.');
  });

  it('the live capture: no empty or numbered labels left, every source linked once in a row', () => {
    const { answer, citations } = parseGoogleAiResult(live);
    const out = normalizeGoogleAnswer(answer, citations);
    assert.ok(!out.includes('[]('), 'an empty label is left');
    assert.ok(!/\[\[\d+\]\]\(/.test(out), 'a numbered label is left');
    assert.match(out, /\[hopkinsmedicine\.org\]\(https:\/\/www\.hopkinsmedicine\.org\/health\/expert-qa\/intermittent-fasting-what-is-it-and-how-does-it-work\)/);
    assert.match(out, /\[metabolic switch\]\(https:\/\/pmc\.ncbi\.nlm\.nih\.gov\/articles\/PMC5783752\/\)/, 'a real label was rewritten');
    assert.ok(!/(\[[^\]]+\]\([^)\s]+\))\s*\1/.test(out), 'an identical link follows itself');
    for (const c of citations) assert.ok(out.includes(`](${c})`), `source not linked: ${c}`);
    // Every source is linked inline in this capture, so no Sources block.
    assert.ok(!out.includes('Sources:'));
    // The prose rules see the domains as sources, not as brand mentions.
    assert.ok(!/hopkinsmedicine/.test(engine.__test.answerProse(out)));
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Requests, market, responses
// ─────────────────────────────────────────────────────────────────────────

describe('searchGoogleAiMode / searchGoogleAiOverview: requests and market', () => {
  it('AI Mode: endpoint, Basic auth and body (default market: United States, English)', async () => {
    let init = null;
    vendorMock.script({ dataforseo: [(url, i) => { init = i; return vendorMock.jsonReply(live); }] });
    const r = await engine.searchGoogleAiMode('how does intermittent fasting work', null);
    const call = vendorMock.calls[0];
    assert.equal(call.method, 'POST');
    assert.equal(call.url, 'https://api.dataforseo.com/v3/serp/google/ai_mode/live/advanced');
    assert.deepEqual(JSON.parse(call.body), [{ keyword: 'how does intermittent fasting work', location_code: 2840, language_code: 'en' }]);
    assert.equal(init.headers.Authorization, `Basic ${Buffer.from('dfs-login:dfs-password').toString('base64')}`);
    assert.ok(init.signal, 'request has an abort signal (90 s timeout)');
    assert.equal(r.modelVariant, 'dataforseo-ai-mode');
    assert.equal(r.costUsd, 0.004);
    assert.deepEqual(r.fanoutQueries, []);
    assert.equal(r.citations.length, 16);
    assert.ok(!r.noAnswer);
    assert.match(r.answer, /^Intermittent fasting works by/);
  });

  it('AI Overviews: the organic endpoint, desktop, and load_async_ai_overview on this call only', async () => {
    vendorMock.script({ dataforseo: [vendorMock.jsonReply(serp([
      { type: 'organic', text: 'Buy now', links: [{ url: 'https://shop.com' }] },
      { type: 'ai_overview', markdown: 'SupaRank tracks AI answers.[](https://suparank.com/f)', references: [{ url: 'https://suparank.com/f' }, { url: 'https://g2.com/x' }] },
    ]))] });
    const r = await engine.searchGoogleAiOverview('best ai visibility tool', null);
    const call = vendorMock.calls[0];
    assert.equal(call.url, 'https://api.dataforseo.com/v3/serp/google/organic/live/advanced');
    assert.deepEqual(JSON.parse(call.body), [{
      keyword: 'best ai visibility tool', location_code: 2840, language_code: 'en', device: 'desktop', load_async_ai_overview: true,
    }]);
    assert.equal(r.modelVariant, 'dataforseo-ai-overview');
    assert.equal(r.answer, 'SupaRank tracks AI answers.[suparank.com](https://suparank.com/f)\n\nSources: [g2.com](https://g2.com/x)');
    assert.deepEqual(r.citations, ['https://suparank.com/f', 'https://g2.com/x']);
    assert.ok(!r.answer.includes('Buy now'), 'organic text leaked');
  });

  it('the market comes from TRACKER_GOOGLE_LOCATION_CODE / TRACKER_GOOGLE_LANGUAGE_CODE', async () => {
    assert.deepEqual(engine.googleMarket(), { locationCode: 2840, languageCode: 'en', label: 'United States, English', country: 'US' });
    process.env.TRACKER_GOOGLE_LOCATION_CODE = '2826';
    process.env.TRACKER_GOOGLE_LANGUAGE_CODE = 'de';
    // Port (D9): + the country the location code belongs to. Review fix: a
    // known country reads by name, not by raw codes.
    assert.deepEqual(engine.googleMarket(), { locationCode: 2826, languageCode: 'de', label: 'United Kingdom, German', country: 'GB' });
    vendorMock.script({ dataforseo: [vendorMock.jsonReply(live), vendorMock.jsonReply(live)] });
    await engine.searchGoogleAiMode('q', null);
    await engine.searchGoogleAiOverview('q', null);
    for (const c of vendorMock.calls) {
      const [body] = JSON.parse(c.body);
      assert.equal(body.location_code, 2826);
      assert.equal(body.language_code, 'de');
    }
    // A location that is not a positive whole number falls back to the default.
    process.env.TRACKER_GOOGLE_LOCATION_CODE = 'abc';
    process.env.TRACKER_GOOGLE_LANGUAGE_CODE = '';
    assert.equal(engine.googleMarket().locationCode, 2840);
    assert.equal(engine.googleMarket().label, 'United States, English');
  });

  it('throws without both DataForSEO credentials, and makes no request', async () => {
    delete process.env.DATAFORSEO_PASSWORD;
    await assert.rejects(() => engine.searchGoogleAiMode('q', null), /DATAFORSEO_LOGIN \/ DATAFORSEO_PASSWORD not configured/);
    assert.equal(vendorMock.calls.length, 0);
  });
});

describe('searchGoogleAiMode: no answer, errors, retries', () => {
  it('every task "No Search Results" (40102) is no answer, not an error', async () => {
    vendorMock.script({ dataforseo: [vendorMock.jsonReply({
      status_code: 20000, cost: 0, tasks: [{ status_code: 40102, status_message: 'No Search Results.', result: null }],
    })] });
    const r = await engine.searchGoogleAiMode('q', null);
    // Tracker 2.0 (T4): every engine also says where the answer came from.
    const { source, provider, answeredAt, market, ...rest } = r;
    assert.equal(source, 'app');
    assert.equal(provider, 'dataforseo_serp');
    assert.ok(answeredAt instanceof Date);
    assert.equal(market.locationCode, 2840);
    assert.deepEqual(rest, { noAnswer: true, answer: '', citations: [], fanoutQueries: [], modelVariant: 'dataforseo-ai-mode', costUsd: 0 });
  });

  it('a page with no ai_* block is no answer (Google showed no AI Overview)', async () => {
    vendorMock.script({ dataforseo: [vendorMock.jsonReply(serp([
      { type: 'organic', text: 'Buy widgets now', links: [{ url: 'https://shop.com' }] },
    ], { cost: 0.002 }))] });
    const r = await engine.searchGoogleAiOverview('k', null);
    assert.equal(r.noAnswer, true);
    assert.equal(r.answer, '');
    assert.equal(r.modelVariant, 'dataforseo-ai-overview');
    assert.equal(r.costUsd, 0.002);
  });

  it('an AI block made only of unsafe links normalises to nothing: no answer, never a measured "not mentioned"', async () => {
    const onlyUnsafe = () => vendorMock.jsonReply(serp([{ type: 'ai_overview', markdown: '[](javascript:alert(1))' }], { cost: 0.002 }));
    vendorMock.script({ dataforseo: [onlyUnsafe(), onlyUnsafe()] });
    for (const [search, variant] of [[engine.searchGoogleAiOverview, 'dataforseo-ai-overview'], [engine.searchGoogleAiMode, 'dataforseo-ai-mode']]) {
      const r = await search('q', null);
      assert.equal(r.noAnswer, true, variant);
      assert.equal(r.answer, '');
      assert.deepEqual(r.citations, []);
      assert.equal(r.modelVariant, variant);
      assert.equal(r.costUsd, 0.002, 'the billed request keeps its cost');
    }
  });

  it('a top-level error status throws; an auth code is noRetry, a server code is not', async () => {
    vendorMock.script({ dataforseo: [vendorMock.jsonReply({ status_code: 40100, status_message: 'You are not authorized', tasks: [] })] });
    await assert.rejects(() => engine.searchGoogleAiMode('q', null), (err) => {
      assert.match(err.message, /40100/);
      assert.match(err.message, /not authorized/);
      assert.equal(err.noRetry, true);
      return true;
    });
    vendorMock.script({ dataforseo: [vendorMock.jsonReply({ status_code: 50000, status_message: 'Internal Error', tasks: [] })] });
    await assert.rejects(() => engine.searchGoogleAiMode('q', null), (err) => {
      assert.match(err.message, /50000/);
      assert.ok(!err.noRetry, 'a server error may pass on a retry');
      return true;
    });
  });

  it('a task rejection (e.g. 40501 Invalid Field, AI Mode not offered) throws noRetry; a 5xxxx task does not', async () => {
    vendorMock.script({ dataforseo: [vendorMock.jsonReply({
      status_code: 20000, tasks: [{ status_code: 40501, status_message: 'Invalid Field: location_code', result: null }],
    })] });
    await assert.rejects(() => engine.searchGoogleAiMode('q', null), (err) => {
      assert.match(err.message, /task error 40501: Invalid Field/);
      assert.equal(err.noRetry, true);
      return true;
    });
    vendorMock.script({ dataforseo: [vendorMock.jsonReply({
      status_code: 20000, tasks: [{ status_code: 50000, status_message: 'Internal Error.' }],
    })] });
    await assert.rejects(() => engine.searchGoogleAiMode('q', null), (err) => {
      assert.ok(!err.noRetry);
      return true;
    });
  });

  it('one 40102 next to a failed task is still an error (serpai.go taskError)', async () => {
    vendorMock.script({ dataforseo: [vendorMock.jsonReply({
      status_code: 20000, tasks: [{ status_code: 40102 }, { status_code: 40501, status_message: 'Invalid Field' }],
    })] });
    await assert.rejects(() => engine.searchGoogleAiMode('q', null), /40501/);
  });

  it('HTTP 401 is noRetry; HTTP 500 is not', async () => {
    vendorMock.script({ dataforseo: [{ status: 401, text: '{"status_message":"Unauthorized"}' }] });
    await assert.rejects(() => engine.searchGoogleAiMode('q', null), (err) => {
      assert.match(err.message, /status 401/);
      assert.equal(err.noRetry, true);
      return true;
    });
    vendorMock.script({ dataforseo: [{ status: 500, text: 'boom' }] });
    await assert.rejects(() => engine.searchGoogleAiMode('q', null), (err) => {
      assert.match(err.message, /status 500/);
      assert.ok(!err.noRetry);
      return true;
    });
  });

  it('a body that is not JSON throws', async () => {
    vendorMock.script({ dataforseo: [{ status: 200, text: '{not json' }] });
    await assert.rejects(() => engine.searchGoogleAiMode('q', null), /not JSON/);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Cost ledger
// ─────────────────────────────────────────────────────────────────────────

describe('cost ledger (DataForSEO reports the price per request)', () => {
  let rows;
  const realCreate = AiCostLedger.create;
  const ctx = { organizationId: 'org1', workspaceId: 'ws1', userId: 'u1', tier: 'agency', trackerId: 't1' };
  beforeEach(() => {
    rows = [];
    AiCostLedger.create = async (doc) => { rows.push(doc); return { ...doc, _id: 'x' }; };
  });
  afterEach(() => { AiCostLedger.create = realCreate; });

  it('both models are in the registry (provider dataforseo, no token price)', () => {
    for (const m of ['dataforseo/ai_overview', 'dataforseo/ai_mode']) {
      const r = costFor(m, 1000, 1000);
      assert.equal(r.known, true);
      assert.equal(r.provider, 'dataforseo');
      assert.equal(r.costUsd, 0);
    }
  });

  it('a search books the reported cost as the row cost', async () => {
    vendorMock.script({ dataforseo: [vendorMock.jsonReply(live)] });
    await engine.searchGoogleAiMode('q', ctx);
    await settle();
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.action, 'tracker_scan');
    assert.equal(row.model, 'dataforseo/ai_mode');
    assert.equal(row.provider, 'dataforseo');
    assert.equal(row.costUsd, 0.004);
    assert.equal(row.unknownModel, false);
    // The ledger (SPEC T5) adds the answer engine as `platform` for the cost report.
    assert.deepEqual(row.metadata, { trackerId: 't1', engine: 'ai_mode', step: 'search', platform: 'ai_mode' });
    assert.equal(row.pricing, 'vendor_reported');
    assert.equal(row.organizationId, 'org1');
  });

  it('the cost is recorded before a throw after a 200, and on a no answer', async () => {
    vendorMock.script({ dataforseo: [
      vendorMock.jsonReply({ status_code: 40200, status_message: 'Payment Required', cost: 0, tasks: [] }),
      vendorMock.jsonReply({ status_code: 20000, cost: 0.003, tasks: [{ status_code: 40501, status_message: 'Invalid Field' }] }),
      vendorMock.jsonReply(serp([{ type: 'organic', text: 'x' }], { cost: 0.002 })),
    ] });
    await assert.rejects(() => engine.searchGoogleAiOverview('q', ctx), (err) => err.noRetry === true);
    await assert.rejects(() => engine.searchGoogleAiOverview('q', ctx), /40501/);
    const r = await engine.searchGoogleAiOverview('q', ctx);
    assert.equal(r.noAnswer, true);
    await settle();
    assert.deepEqual(rows.map((x) => [x.model, x.costUsd, x.metadata.engine]), [
      ['dataforseo/ai_overview', 0, 'ai_overview'],
      ['dataforseo/ai_overview', 0.003, 'ai_overview'],
      ['dataforseo/ai_overview', 0.002, 'ai_overview'],
    ]);
  });

  it('a non-200 is not recorded (nothing was billed)', async () => {
    vendorMock.script({ dataforseo: [{ status: 402, text: 'Payment Required' }] });
    await assert.rejects(() => engine.searchGoogleAiMode('q', ctx), (err) => err.noRetry === true);
    await settle();
    assert.equal(rows.length, 0);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Availability
// ─────────────────────────────────────────────────────────────────────────

describe('availability', () => {
  function warningsOf(fn) {
    const orig = console.warn;
    const lines = [];
    console.warn = (...a) => lines.push(a.join(' '));
    try { fn(); } finally { console.warn = orig; }
    return lines;
  }

  it('PLATFORM_IDS lists the 6 engines in display order', () => {
    assert.deepEqual([...engine.PLATFORM_IDS], ['chatgpt', 'gemini', 'claude', 'perplexity', 'ai_overview', 'ai_mode']);
    assert.deepEqual(engine.PLATFORMS.map((p) => p.id), [...engine.PLATFORM_IDS]);
  });

  it('both Google engines are available with both DataForSEO vars, after the other four', () => {
    process.env.CHATGPT_API_KEY = 'k';
    process.env.GEMINI_API_KEY = 'k';
    process.env.ANTHROPIC_API_KEY = 'k';
    process.env.PERPLEXITY_API_KEY = 'k';
    assert.deepEqual(engine.getAvailablePlatformIdsSilent(), ['chatgpt', 'gemini', 'claude', 'perplexity', 'ai_overview', 'ai_mode']);
    process.env.TRACKER_GOOGLE_ENGINES = 'on';
    assert.ok(engine.getAvailablePlatformIdsSilent().includes('ai_mode'), 'only off/false/0 turn them off');
  });

  it('a missing var drops both, and the warning names the missing var only', () => {
    process.env.CHATGPT_API_KEY = 'k';
    delete process.env.DATAFORSEO_PASSWORD;
    assert.deepEqual(engine.getAvailablePlatformIdsSilent().filter((id) => id.startsWith('ai_')), []);
    const lines = warningsOf(() => getAvailablePlatforms());
    const google = lines.filter((l) => /'ai_(overview|mode)'/.test(l));
    assert.equal(google.length, 2);
    for (const l of google) {
      assert.match(l, /disabled: DATAFORSEO_PASSWORD not set/);
      assert.doesNotMatch(l, /DATAFORSEO_LOGIN/);
    }
    delete process.env.DATAFORSEO_LOGIN;
    const both = warningsOf(() => getAvailablePlatforms()).find((l) => l.includes("'ai_mode'"));
    assert.match(both, /DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD not set/);
  });

  it('the old engines keep their warning text', () => {
    delete process.env.PERPLEXITY_API_KEY;
    const line = warningsOf(() => getAvailablePlatforms()).find((l) => l.includes("'perplexity'"));
    assert.equal(line, "[ai-tracker] platform 'perplexity' disabled: PERPLEXITY_API_KEY not set");
  });

  for (const off of ['off', 'OFF', 'false', '0', ' off ']) {
    it(`TRACKER_GOOGLE_ENGINES=${JSON.stringify(off)} turns both off, the others unchanged`, () => {
      process.env.GEMINI_API_KEY = 'k';
      process.env.TRACKER_GOOGLE_ENGINES = off;
      const ids = engine.getAvailablePlatformIdsSilent();
      assert.ok(!ids.includes('ai_overview') && !ids.includes('ai_mode'));
      assert.ok(ids.includes('gemini'));
      const line = warningsOf(() => getAvailablePlatforms()).find((l) => l.includes("'ai_overview'"));
      assert.match(line, /TRACKER_GOOGLE_ENGINES is/);
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────
// runScan + aggregateCompetitors + schema
// ─────────────────────────────────────────────────────────────────────────

describe('runScan: a noAnswer result', () => {
  const NO_RESULTS = { status_code: 20000, cost: 0, tasks: [{ status_code: 40102, status_message: 'No Search Results.' }] };
  const AIO_ANSWER = serp([{
    type: 'ai_overview',
    markdown: 'SupaRank is a strong pick for AI visibility tracking.[](https://suparank.com/features)',
    references: [{ url: 'https://suparank.com/features' }],
  }]);
  const KIMI = {
    model: 'moonshotai/kimi-k2-0905',
    choices: [{ message: { content: JSON.stringify({ brands: [{ name: 'SupaRank', mentions: 1 }], citationUrls: ['https://suparank.com/features'], sentiment: { label: 'positive', score: 80 } }) }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  };

  let origLog;
  let origWarn;
  beforeEach(() => {
    // Only the Google engines (and the OpenRouter analyzer) are configured.
    process.env.CHATGPT_API_KEY = '';
    process.env.GEMINI_API_KEY = '';
    process.env.ANTHROPIC_API_KEY = '';
    process.env.PERPLEXITY_API_KEY = '';
    process.env.OPENROUTER_API_KEY = 'test';
    origLog = console.log;
    origWarn = console.warn;
    console.log = () => {};
    console.warn = () => {};
  });
  afterEach(() => {
    console.log = origLog;
    console.warn = origWarn;
  });

  it('is kept as noAnswer (not an error), and the analyzer is NOT called', async () => {
    vendorMock.script({
      dataforseo: [{ repeat: true, status: 200, json: NO_RESULTS }],
      kimi: [{ ...vendorMock.jsonReply(KIMI), repeat: true }],
    });
    const out = await engine.runScan(
      { domain: 'suparank.com', defaultModels: ['ai_mode'] },
      [{ _id: 'p1', prompt: 'best ai visibility tool' }], [], async () => {}, undefined,
    );
    const pr = out.results[0].platforms[0];
    assert.equal(pr.platformId, 'ai_mode');
    assert.equal(pr.noAnswer, true);
    assert.equal(pr.error, false, 'a delivered check, not a failure');
    assert.equal(pr.modelVariant, 'dataforseo-ai-mode');
    assert.equal(pr.aiResponse, '');
    assert.equal(pr.mentioned, false);
    assert.equal(pr.cited, false);
    assert.equal(pr.position, null);
    assert.deepEqual(pr.brandRanking, []);
    assert.equal(vendorMock.calls.filter((c) => c.vendor === 'kimi').length, 0, 'the analyzer ran on no answer');
    assert.equal(out.telemetry.analyzerCalls, 0);
    assert.equal(out.telemetry.noAnswerCount, 1);
    assert.equal(out.telemetry.errorCount, 0);
    assert.deepEqual(out.availablePlatformIds, ['ai_mode']);
  });

  it('next to an answered Google engine: only the answer is analyzed, and only it counts', async () => {
    // One reply per endpoint, whatever order the parallel engines call in (a
    // function step marked repeat is reused by the mock).
    vendorMock.script({
      dataforseo: [Object.assign((url) => vendorMock.jsonReply(url.includes('/ai_mode/') ? NO_RESULTS : AIO_ANSWER), { repeat: true })],
      kimi: [{ ...vendorMock.jsonReply(KIMI), repeat: true }],
    });
    const out = await engine.runScan(
      { domain: 'suparank.com', defaultModels: ['ai_overview', 'ai_mode'] },
      [{ _id: 'p1', prompt: 'best ai visibility tool' }], [], async () => {}, undefined,
    );
    const byId = Object.fromEntries(out.results[0].platforms.map((p) => [p.platformId, p]));
    assert.equal(byId.ai_mode.noAnswer, true);
    assert.equal(byId.ai_overview.noAnswer, undefined);
    assert.equal(byId.ai_overview.error, false);
    assert.equal(byId.ai_overview.mentioned, true);
    assert.equal(byId.ai_overview.cited, true);
    assert.equal(byId.ai_overview.modelVariant, 'dataforseo-ai-overview');
    assert.match(byId.ai_overview.aiResponse, /\[suparank\.com\]\(https:\/\/suparank\.com\/features\)/);
    assert.equal(vendorMock.calls.filter((c) => c.vendor === 'kimi').length, 1);
    assert.equal(out.telemetry.analyzerCalls, 1);
    // Own visibility over the measured result only: 1 of 1, not 1 of 2.
    const own = out.competitorResults.find((c) => c.isOwn);
    assert.equal(own.visibility, 100);
  });

  it('a refused DataForSEO key is one call (noRetry), an errored result', async () => {
    vendorMock.script({ dataforseo: [{ status: 401, text: 'Unauthorized', repeat: true }] });
    const out = await engine.runScan(
      { domain: 'suparank.com', defaultModels: ['ai_mode'] },
      [{ _id: 'p1', prompt: 'q' }], [], async () => {}, undefined,
    );
    const pr = out.results[0].platforms[0];
    assert.equal(pr.error, true);
    assert.ok(!pr.noAnswer);
    assert.equal(vendorMock.calls.filter((c) => c.vendor === 'dataforseo').length, 1);
  });
});

describe('aggregateCompetitors: a noAnswer result is left out like an errored one', () => {
  const measured = {
    platformId: 'chatgpt', error: false, mentioned: true, cited: true,
    citedUrls: ['https://hubspot.com/crm'],
    brandRanking: [
      { brandName: 'Suparank', isTargetBrand: true, mentionCount: 2 },
      { brandName: 'HubSpot', isTargetBrand: false, mentionCount: 1 },
    ],
  };
  // Defensive: a noAnswer result never carries brands, but if one did, they
  // must not count either.
  const noAnswer = {
    platformId: 'ai_overview', error: false, noAnswer: true, mentioned: true, cited: true,
    citedUrls: ['https://hubspot.com/x'],
    brandRanking: [{ brandName: 'Suparank', isTargetBrand: true, mentionCount: 5 }, { brandName: 'HubSpot', isTargetBrand: false, mentionCount: 7 }],
  };

  it('denominators, mentions, citations and appearances ignore it', () => {
    const { competitorResults } = engine.aggregateCompetitors([{ platforms: [measured, noAnswer] }], 'suparank');
    const own = competitorResults.find((c) => c.isOwn);
    const hubspot = competitorResults.find((c) => c.name === 'HubSpot');
    assert.equal(own.visibility, 100, 'own: 1 of 1 measured results');
    assert.equal(own.mentions, 2);
    assert.equal(own.citations, 1);
    assert.equal(hubspot.visibility, 100);
    assert.equal(hubspot.mentions, 1);
    assert.equal(hubspot.citations, 1);
  });

  it('the same as an errored result', () => {
    const asError = { ...noAnswer, noAnswer: false, error: true };
    const a = engine.aggregateCompetitors([{ platforms: [measured, noAnswer] }], 'suparank');
    const b = engine.aggregateCompetitors([{ platforms: [measured, asError] }], 'suparank');
    assert.deepEqual(a, b);
  });

  it('only noAnswer results: visibility 0, no division by zero', () => {
    const { competitorResults } = engine.aggregateCompetitors([{ platforms: [{ ...noAnswer, brandRanking: [] }] }], 'suparank');
    assert.equal(competitorResults[0].visibility, 0);
    assert.equal(competitorResults.length, 1);
  });
});

describe('AiTrackerScan schema', () => {
  it('keeps noAnswer, and defaults it to false', () => {
    const doc = new AiTrackerScan({
      trackerId: '507f1f77bcf86cd799439011',
      results: [{ promptId: '507f1f77bcf86cd799439012', prompt: 'q', platforms: [
        { platformId: 'ai_overview', noAnswer: true, modelVariant: 'dataforseo-ai-overview' },
        { platformId: 'chatgpt' },
      ] }],
    }).toObject();
    assert.equal(doc.results[0].platforms[0].noAnswer, true);
    assert.equal(doc.results[0].platforms[0].error, false);
    assert.equal(doc.results[0].platforms[1].noAnswer, false);
  });
});
