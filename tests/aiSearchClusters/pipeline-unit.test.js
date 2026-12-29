/**
 * AI Search Clusters: the pipeline services (kc/SPEC.md D2, D4).
 *   discover.js  normalizeDiscovery, DISCOVERY_SCHEMA, buildDiscoveryPrompt, discoverClusters
 *   evidence.js  pickEngine, marketFor, buildEvidence, gatherEvidence
 *   demand.js    demandKeywords, fetchDemand, applyDemand
 *   derive.js    opportunityOf, orderClusters, deriveRunView, summarizeRun
 *
 * No network and no database: global fetch, scanEngine.searchPlatform and
 * the vendor cost ledger are stubbed per test and restored after it.
 *
 * Run: node --test tests/aiSearchClusters/pipeline-unit.test.js
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const scanEngine = require('../../src/services/aiTrackerScanEngine');
const vendorCostLedger = require('../../src/services/vendorCostLedger');
const discover = require('../../src/services/aiSearchClusters/discover');
const evidence = require('../../src/services/aiSearchClusters/evidence');
const demand = require('../../src/services/aiSearchClusters/demand');
const derive = require('../../src/services/aiSearchClusters/derive');

const { normalizeDiscovery, DISCOVERY_SCHEMA, buildDiscoveryPrompt, discoverClusters } = discover;
const { ENGINE_PREFERENCE, pickEngine, marketFor, buildEvidence, gatherEvidence } = evidence;
const { fetchMetrics, applyEnrich, enrichKeywords, enrichClusters } = demand;
const { checkClusters, aiCheckAvailable } = evidence;
const { opportunityOf, orderClusters, deriveRunView, summarizeRun } = derive;

// ─── Shared stubs ───────────────────────────────────────────────────────────

const ENV_KEYS = ['CHATGPT_API_KEY', 'DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD', 'TRACKER_OPENAI_UTILITY_MODEL'];
const savedEnv = {};
const realFetch = globalThis.fetch;
const realWarn = console.warn;
const realLedger = {
  recordPromptResearch: vendorCostLedger.recordPromptResearch,
  recordDataForSeo: vendorCostLedger.recordDataForSeo,
};
const realSearchPlatform = scanEngine.searchPlatform;
const realAvailable = scanEngine.getAvailablePlatformIdsSilent;

let warnings = [];
let ledger = [];

before(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
});

after(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

beforeEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
  warnings = [];
  ledger = [];
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  vendorCostLedger.recordPromptResearch = (ctx, payload) => { ledger.push({ kind: 'prompt_research', ctx, ...payload }); return null; };
  vendorCostLedger.recordDataForSeo = (ctx, payload) => { ledger.push({ kind: 'dataforseo', ctx, ...payload }); return null; };
  globalThis.fetch = async () => { throw new Error('unexpected network call'); };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  console.warn = realWarn;
  vendorCostLedger.recordPromptResearch = realLedger.recordPromptResearch;
  vendorCostLedger.recordDataForSeo = realLedger.recordDataForSeo;
  scanEngine.searchPlatform = realSearchPlatform;
  scanEngine.getAvailablePlatformIdsSilent = realAvailable;
});

/** A fetch stub that answers each call with the next scripted reply and records the requests. */
function scriptFetch(replies) {
  const calls = [];
  const queue = replies.slice();
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init, body: init.body ? JSON.parse(init.body) : null });
    const next = queue.shift();
    if (!next) throw new Error('no scripted reply left');
    if (next instanceof Error) throw next;
    return next;
  };
  return calls;
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

// ─── Fixtures ───────────────────────────────────────────────────────────────

const TOPICS = [
  ['What a CRM is', 'what is a crm', 'learn'],
  ['Pricing and costs', 'crm pricing', 'choose'],
  ['CRM vs spreadsheet', 'crm vs spreadsheet', 'compare'],
  ['Setting up a CRM', 'crm setup', 'use'],
  ['Best CRM for small teams', 'best crm small business', 'choose'],
  ['CRM integrations', 'crm integrations', 'use'],
  ['CRM data migration', 'crm data migration', 'use'],
  ['CRM security', 'crm security', 'learn'],
  ['CRM reporting', 'crm reporting', 'use'],
  ['CRM mobile apps', 'crm mobile app', 'use'],
];

/** A model cluster with distinct text per index. */
function rawCluster(i, over = {}) {
  const [name, keyword, stage] = TOPICS[i % TOPICS.length];
  return {
    name,
    summary: `Small business owners ask about ${name.toLowerCase()}.`,
    keyword,
    intent: 'informational',
    stage,
    isPillar: false,
    prompts: [
      `Question ${i} one about ${keyword} for a five person team?`,
      `Question ${i} two about ${keyword} without IT help?`,
      `Question ${i} three about ${keyword} on a small budget?`,
    ],
    fanout: [`${keyword} guide`, `${keyword} checklist`, `${keyword} examples`],
    page: {
      format: 'guide',
      title: `${name}: a practical guide`,
      mustCover: [`Definition of ${keyword}`, `Steps for ${keyword}`, `Costs of ${keyword}`],
    },
    ...over,
  };
}

function rawClusters(n, overrides = {}) {
  return Array.from({ length: n }, (_, i) => rawCluster(i, overrides[i] || {}));
}

// ═══ discover.js ═══════════════════════════════════════════════════════════

describe('normalizeDiscovery', () => {
  it('shapes a clean answer: ids, contract fields, pillar first', () => {
    const out = normalizeDiscovery({ clusters: rawClusters(5, { 2: { isPillar: true } }) });
    assert.equal(out.length, 5);
    assert.deepEqual(out.map((c) => c.id), ['c1', 'c2', 'c3', 'c4', 'c5']);
    assert.equal(out[0].name, 'CRM vs spreadsheet', 'the marked pillar moves to the front');
    assert.equal(out.filter((c) => c.isPillar).length, 1);
    assert.equal(out[0].isPillar, true);
    const c = out[1];
    assert.deepEqual(Object.keys(c).sort(), [
      'demand', 'evidence', 'fanout', 'id', 'intent', 'isPillar', 'keyword', 'keywordVolume', 'name', 'page', 'prompts', 'stage', 'summary',
    ]);
    assert.equal(c.evidence, null);
    assert.equal(c.keywordVolume, null);
    assert.equal(c.demand, null);
    assert.deepEqual(c.fanout[0], { query: 'what is a crm guide', volume: null });
    assert.deepEqual(Object.keys(c.page).sort(), ['format', 'mustCover', 'title']);
  });

  it('accepts a bare array as the answer', () => {
    assert.equal(normalizeDiscovery(rawClusters(4)).length, 4);
  });

  it('returns [] for unusable answers', () => {
    assert.deepEqual(normalizeDiscovery(null), []);
    assert.deepEqual(normalizeDiscovery('text'), []);
    assert.deepEqual(normalizeDiscovery({ clusters: 'nope' }), []);
    assert.deepEqual(normalizeDiscovery({ clusters: [null, 3, 'x', []] }), []);
  });

  it('returns [] with fewer than 3 valid clusters', () => {
    assert.deepEqual(normalizeDiscovery({ clusters: rawClusters(2) }), []);
    // 4 raw, but 2 have no usable prompts.
    const raw = rawClusters(4, { 1: { prompts: [] }, 3: { prompts: ['no', 42, null] } });
    assert.deepEqual(normalizeDiscovery({ clusters: raw }), []);
  });

  it('defaults bad enums and maps format aliases', () => {
    const out = normalizeDiscovery({
      clusters: rawClusters(4, {
        0: { intent: 'Commercial', stage: 'COMPARE', page: { format: 'How To', title: 't', mustCover: [] } },
        1: { intent: 'shopping', stage: 'awareness', page: { format: 'whitepaper', title: 't', mustCover: [] } },
        2: { intent: null, stage: 7, page: { format: 'list', title: 't', mustCover: [] } },
        3: { page: null },
      }),
    });
    assert.equal(out[0].intent, 'commercial');
    assert.equal(out[0].stage, 'compare');
    assert.equal(out[0].page.format, 'how-to');
    assert.equal(out[1].intent, 'informational');
    assert.equal(out[1].stage, 'learn');
    assert.equal(out[1].page.format, 'guide');
    assert.equal(out[2].intent, 'informational');
    assert.equal(out[2].page.format, 'listicle');
    assert.equal(out[3].page.format, 'guide');
    assert.equal(out[3].page.title, out[3].name, 'a missing title falls back to the name');
    assert.deepEqual(out[3].page.mustCover, []);
  });

  it('keeps exactly one pillar: the first marked', () => {
    const out = normalizeDiscovery({ clusters: rawClusters(5, { 1: { isPillar: true }, 3: { isPillar: true } }) });
    assert.equal(out.filter((c) => c.isPillar).length, 1);
    assert.equal(out[0].name, 'Pricing and costs');
    assert.equal(out[0].isPillar, true);
  });

  it('makes the first cluster the pillar when none is marked', () => {
    const out = normalizeDiscovery({ clusters: rawClusters(4, { 2: { isPillar: 'true' } }) });
    assert.equal(out.filter((c) => c.isPillar).length, 1);
    assert.equal(out[0].name, 'What a CRM is', 'a non-boolean isPillar does not count');
  });

  it('dedupes prompts across the run, case and punctuation insensitive (first wins)', () => {
    const shared = 'Which CRM is easiest to set up?';
    const out = normalizeDiscovery({
      clusters: rawClusters(5, {
        0: { prompts: [shared, 'Prompt only in zero about leads?', 'Another zero prompt here?'] },
        1: { prompts: ['which crm is EASIEST to set up', 'Prompt in one about pricing?', 'Prompt only in zero about leads?'] },
        // Every prompt is a duplicate: the cluster is dropped.
        2: { prompts: [shared.toUpperCase(), 'another zero prompt here'] },
      }),
    });
    assert.equal(out.length, 4);
    assert.ok(!out.some((c) => c.name === 'CRM vs spreadsheet'));
    const all = out.flatMap((c) => c.prompts.map((p) => p.toLowerCase().replace(/[?]/g, '')));
    assert.equal(new Set(all).size, all.length, 'no prompt twice in the run');
    assert.deepEqual(out[1].prompts, ['Prompt in one about pricing?']);
  });

  it('places user prompts in exactly one cluster, in the user\'s words; unplaced ones go to the pillar', () => {
    const userPrompts = ['Which CRM works offline in rural Thailand?', 'Do I need a CRM for 2 staff?'];
    const out = normalizeDiscovery({
      clusters: rawClusters(5, {
        1: { isPillar: true },
        // The model placed the first user prompt twice, with other casing.
        3: { prompts: ['which crm works offline in rural thailand', 'Setup prompt?', 'Setup prompt two?'] },
        4: { prompts: ['Which CRM works offline in rural Thailand?', 'Best prompt?', 'Best prompt two?'] },
      }),
    }, { userPrompts });
    const holders = out.filter((c) => c.prompts.includes(userPrompts[0]));
    assert.equal(holders.length, 1);
    assert.equal(holders[0].name, 'Setting up a CRM');
    assert.ok(!out.some((c) => c.prompts.includes('which crm works offline in rural thailand')), 'the user wording replaces the model copy');
    assert.ok(!out[4].prompts.some((p) => /offline/i.test(p)), 'the second copy is dropped');
    // Never placed by the model: appended to the pillar.
    assert.equal(out[0].isPillar, true);
    assert.equal(out[0].prompts[out[0].prompts.length - 1], userPrompts[1]);
    const count = out.flatMap((c) => c.prompts).filter((p) => p === userPrompts[1]).length;
    assert.equal(count, 1);
  });

  it('never cuts user prompts with the 6 per cluster cap; model prompts stop at 6', () => {
    const userPrompts = Array.from({ length: 4 }, (_, i) => `My own question number ${i} about CRM?`);
    const modelPrompts = Array.from({ length: 9 }, (_, i) => `Model question ${i} about CRM setup?`);
    const out = normalizeDiscovery({
      clusters: rawClusters(3, { 0: { isPillar: true, prompts: [...modelPrompts, ...userPrompts] } }),
    }, { userPrompts });
    assert.equal(out[0].prompts.length, 10);
    for (const u of userPrompts) assert.ok(out[0].prompts.includes(u));
    assert.equal(out[0].prompts.filter((p) => p.startsWith('Model')).length, 6);
  });

  it('a prompt past one cluster\'s cap stays free for a later cluster', () => {
    const seven = Array.from({ length: 7 }, (_, i) => `Overflow question ${i} for CRM?`);
    const out = normalizeDiscovery({
      clusters: rawClusters(3, { 0: { prompts: seven }, 1: { prompts: [seven[6], 'Other one?', 'Other two?'] } }),
    });
    assert.equal(out[0].prompts.length, 6);
    assert.ok(out[1].prompts.includes(seven[6]));
  });

  it('enforces lengths: clips display text, drops cut prompts and searches', () => {
    const longWords = (n) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');
    const out = normalizeDiscovery({
      clusters: rawClusters(3, {
        0: {
          name: longWords(30),
          summary: longWords(80),
          keyword: longWords(30),
          prompts: [`Q ${longWords(60)}?`, 'Short ok prompt?', 'ab', 'Another fine prompt?'],
          fanout: [longWords(30), 'fine search', 'x', 'fine search two'],
          page: { format: 'guide', title: longWords(40), mustCover: [longWords(60), 'ok', 'A concrete item to cover'] },
        },
      }),
    });
    const c = out[0];
    assert.ok(c.name.length <= 60 && c.name.length >= 2);
    assert.ok(!c.name.endsWith(' '));
    assert.match(c.name, /word\d+$/, 'cut at a word boundary');
    assert.ok(c.summary.length <= 200);
    assert.ok(c.page.title.length <= 110);
    assert.ok(c.page.mustCover.every((m) => m.length <= 160 && m.length >= 3));
    assert.equal(c.page.mustCover.length, 2, 'too short items are dropped');
    assert.deepEqual(c.prompts, ['Short ok prompt?', 'Another fine prompt?']);
    assert.deepEqual(c.fanout.map((f) => f.query), ['fine search two'], 'the long one and "x" are dropped; the keyword fallback is removed from fan-out');
    assert.equal(c.keyword, 'fine search', 'an over-long keyword falls back to the first fan-out search');
  });

  it('removes em and en dashes from model text', () => {
    const out = normalizeDiscovery({
      clusters: rawClusters(3, {
        0: {
          name: 'CRM — the basics',
          summary: 'Teams of 5–10 people — mostly owners — ask this.',
          prompts: ['What is a CRM — and do I need one?', 'Second prompt?', 'Third prompt?'],
          fanout: ['crm – meaning', 'crm basics', 'crm examples'],
          page: { format: 'guide', title: 'CRM — explained', mustCover: ['Cost for 5–10 users', 'Item two', 'Item three'] },
        },
      }),
    });
    const text = JSON.stringify(out);
    assert.ok(!/[–—]/.test(text), text);
    assert.equal(out[0].name, 'CRM: the basics');
    assert.equal(out[0].summary, 'Teams of 5-10 people, mostly owners, ask this.');
    assert.equal(out[0].prompts[0], 'What is a CRM, and do I need one?');
    assert.equal(out[0].fanout[0].query, 'crm meaning');
    assert.equal(out[0].page.mustCover[0], 'Cost for 5-10 users');
  });

  it('caps fan-out and must-cover at 6, dedupes them, drops a fan-out equal to the keyword', () => {
    const out = normalizeDiscovery({
      clusters: rawClusters(3, {
        0: {
          keyword: 'crm pricing',
          fanout: ['CRM Pricing', 'a1', 'a2', 'A2', 'a3', 'a4', 'a5', 'a6', 'a7', 'Crm pricing?'],
          page: { format: 'guide', title: 'x', mustCover: ['m1 item', 'M1 item', 'm2 item', 'm3 item', 'm4 item', 'm5 item', 'm6 item', 'm7 item'] },
        },
        // Cluster 1's fixture keyword is also "crm pricing": give it another
        // one, or the two would merge (one page per keyword, review ASC-7).
        1: { keyword: 'crm price plans' },
      }),
    });
    assert.deepEqual(out[0].fanout.map((f) => f.query), ['a1', 'a2', 'a3', 'a4', 'a5', 'a6']);
    assert.deepEqual(out[0].page.mustCover, ['m1 item', 'm2 item', 'm3 item', 'm4 item', 'm5 item', 'm6 item']);
  });

  it('keeps at most 8 clusters and never cuts the pillar', () => {
    const out = normalizeDiscovery({ clusters: rawClusters(10, { 9: { isPillar: true } }) });
    assert.equal(out.length, 8);
    assert.equal(out[0].name, 'CRM mobile apps');
    assert.equal(out[0].isPillar, true);
    assert.deepEqual(out.map((c) => c.id), ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8']);
  });

  it('drops a cluster whose name repeats an earlier one', () => {
    const out = normalizeDiscovery({ clusters: rawClusters(4, { 3: { name: 'pricing AND costs', prompts: ['Fresh prompt a?', 'Fresh prompt b?', 'Fresh prompt c?'] } }) });
    assert.equal(out.length, 3);
  });

  it('merges a cluster whose target keyword repeats an earlier one into it (one page per keyword)', () => {
    const out = normalizeDiscovery({
      clusters: rawClusters(5, {
        1: { keyword: 'crm pricing', fanout: ['crm price list', 'crm cost per user'], prompts: ['How much is a CRM per month?', 'Is a free CRM enough?'] },
        // Same keyword in another case and with punctuation: the same Google keyword.
        3: {
          name: 'Free vs paid plans',
          keyword: 'CRM Pricing!',
          isPillar: true,
          fanout: ['crm cost per user', 'free crm limits', 'crm pricing'],
          prompts: ['Is a free CRM plan enough for 3 people?', 'How much is a CRM per month?'],
        },
      }),
    });
    assert.equal(out.length, 4, 'the repeat is merged, not kept as a second page');
    const keywords = out.map((c) => c.keyword.toLowerCase().replace(/[^a-z ]/g, ''));
    assert.equal(new Set(keywords).size, keywords.length, 'every kept cluster targets its own keyword');
    const merged = out.find((c) => c.name === 'Pricing and costs');
    assert.ok(merged, 'the first cluster with the keyword is the one kept');
    assert.equal(merged.isPillar, true, 'the pillar mark of the merged cluster is kept');
    assert.equal(out[0], merged, 'and it leads as the pillar');
    assert.ok(!out.some((c) => c.name === 'Free vs paid plans'));
    assert.deepEqual(merged.prompts, ['How much is a CRM per month?', 'Is a free CRM enough?', 'Is a free CRM plan enough for 3 people?'], 'its prompts join, deduped');
    assert.deepEqual(merged.fanout.map((f) => f.query), ['crm price list', 'crm cost per user', 'free crm limits'], 'fan-out joins, deduped, never the keyword');
    assert.equal(out.filter((c) => c.isPillar).length, 1);
  });

  it('a merged user prompt still sits in exactly one cluster', () => {
    const userPrompts = ['Which CRM is cheapest for a 3 person team?'];
    const out = normalizeDiscovery({
      clusters: rawClusters(4, { 3: { keyword: 'crm pricing', prompts: [userPrompts[0], 'Another pricing prompt?'] } }),
    }, { userPrompts });
    assert.equal(out.length, 3);
    assert.equal(out.flatMap((c) => c.prompts).filter((p) => p === userPrompts[0]).length, 1);
    assert.ok(out.find((c) => c.keyword === 'crm pricing').prompts.includes(userPrompts[0]));
  });

  it('a user prompt in a cluster cut by the cap goes to the pillar', () => {
    const userPrompts = ['How do CRM mobile apps work offline?'];
    const out = normalizeDiscovery({
      clusters: rawClusters(10, { 9: { prompts: ['How do CRM mobile apps work offline?', 'Mobile two?', 'Mobile three?'] } }),
    }, { userPrompts });
    assert.equal(out.length, 8);
    assert.ok(out[0].prompts.includes(userPrompts[0]));
    assert.equal(out.flatMap((c) => c.prompts).filter((p) => p === userPrompts[0]).length, 1);
  });
});

describe('DISCOVERY_SCHEMA', () => {
  it('is strict: every object has additionalProperties false and requires every property', () => {
    assert.equal(DISCOVERY_SCHEMA.strict, true);
    assert.equal(typeof DISCOVERY_SCHEMA.name, 'string');
    let objects = 0;
    const walk = (node, path) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'object') {
        objects++;
        assert.equal(node.additionalProperties, false, `${path} additionalProperties`);
        assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort(), `${path} required`);
        for (const [k, v] of Object.entries(node.properties)) walk(v, `${path}.${k}`);
      }
      if (node.type === 'array') walk(node.items, `${path}[]`);
    };
    walk(DISCOVERY_SCHEMA.schema, 'root');
    assert.equal(objects, 3);
    const item = DISCOVERY_SCHEMA.schema.properties.clusters.items.properties;
    assert.deepEqual(item.intent.enum, ['informational', 'commercial', 'transactional', 'navigational']);
    assert.deepEqual(item.stage.enum, ['learn', 'compare', 'choose', 'use']);
    assert.equal(item.page.properties.format.enum.length, 8);
  });

  it('cannot be mutated by a caller', () => {
    assert.ok(Object.isFrozen(DISCOVERY_SCHEMA.schema.properties.clusters.items.required));
    assert.throws(() => { 'use strict'; DISCOVERY_SCHEMA.schema.properties.clusters.items.required.push('x'); });
  });
});

describe('buildDiscoveryPrompt', () => {
  it('puts topic, market, language and numbered user prompts in the input', () => {
    const p = buildDiscoveryPrompt({
      topic: '  CRM for small business ',
      countryName: 'Thailand',
      languageName: 'Thai',
      userPrompts: ['Which CRM has a Thai interface?', 'which crm has a thai interface', 'CRM with LINE integration?'],
      today: '2026-12-20',
    });
    assert.match(p.input, /^Topic: CRM for small business$/m);
    assert.match(p.input, /^Market: Thailand$/m);
    assert.match(p.input, /^Market language: Thai$/m);
    assert.match(p.input, /^Today: 2026-12-20$/m);
    assert.match(p.input, /^1\. Which CRM has a Thai interface\?$/m);
    assert.match(p.input, /^2\. CRM with LINE integration\?$/m, 'duplicate user prompts are listed once');
    assert.ok(!/^3\./m.test(p.input));
  });

  it('asks for what the product needs and stays deterministic', () => {
    const args = { topic: 'Running shoes', countryName: 'United States', userPrompts: [] };
    const a = buildDiscoveryPrompt(args);
    assert.deepEqual(a, buildDiscoveryPrompt(args));
    assert.match(a.input, /User prompts: none\./);
    assert.match(a.input, /Market language: English/);
    for (const need of [/5 to 8 clusters/, /ONE page/, /isPillar/, /web search/i, /brands/, /fan-out|fanout/i, /mustCover/, /word for word/, /em dashes/]) {
      assert.match(a.instructions, need);
    }
    assert.ok(!/[–—]/.test(a.instructions), 'the prompt itself has no em or en dashes');
  });

  it('tells the model the length limits it is held to (prompts 200, searches 80)', () => {
    const { instructions } = buildDiscoveryPrompt({ topic: 'Running shoes', countryName: 'Germany' });
    assert.match(instructions, /Each prompt is at most 200 characters/);
    assert.match(instructions, /at most 80 characters/);
    const item = DISCOVERY_SCHEMA.schema.properties.clusters.items.properties;
    assert.match(item.prompts.description, /at most 200 characters/);
    assert.match(item.fanout.description, /at most 80 characters/);
    assert.ok(!/[–—]/.test(instructions + item.prompts.description + item.fanout.description));
    // The limit is still enforced: an over-long model prompt is dropped, not cut.
    const long = `Ich leite ein Steuerbuero mit 6 Mitarbeitenden ${'und brauche ein CRM '.repeat(10)}?`;
    assert.ok(long.length > 200);
    const out = normalizeDiscovery({ clusters: rawClusters(3, { 0: { prompts: [long, 'Short prompt one?', 'Short prompt two?'] } }) });
    assert.deepEqual(out[0].prompts, ['Short prompt one?', 'Short prompt two?']);
  });

  it('derives the market language when none is given', () => {
    assert.match(buildDiscoveryPrompt({ topic: 't', countryName: 'Thailand' }).input, /Market language: Thai/);
    assert.match(buildDiscoveryPrompt({ topic: 't', countryName: 'Taiwan' }).input, /Market language: Traditional Chinese/);
    assert.match(buildDiscoveryPrompt({ topic: 't', countryName: 'Germany' }).input, /Market language: German/);
    assert.match(buildDiscoveryPrompt({ topic: 't', countryName: 'Atlantis' }).input, /Market language: the main language of Atlantis/);
  });
});

describe('discoverClusters', () => {
  const okResponses = (clusters) => jsonResponse({
    status: 'completed',
    output: [
      { type: 'web_search_call', status: 'completed', action: { query: 'crm small business' } },
      { type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ clusters }) }] },
    ],
    usage: { input_tokens: 1200, output_tokens: 3400 },
  });
  const okChat = (clusters) => jsonResponse({
    choices: [{ message: { content: JSON.stringify({ clusters }) } }],
    usage: { prompt_tokens: 900, completion_tokens: 3000 },
  });
  const ctx = { organizationId: 'org1', workspaceId: 'ws1', userId: 'u1' };

  it('fails with AI_UNAVAILABLE and no call when CHATGPT_API_KEY is missing', async () => {
    const calls = scriptFetch([]);
    await assert.rejects(discoverClusters({ topic: 'crm', countryName: 'United States', ctx }), (err) => err.code === 'AI_UNAVAILABLE');
    assert.equal(calls.length, 0);
  });

  it('uses the Responses API with web search and strict json_schema, books the cost', async () => {
    process.env.CHATGPT_API_KEY = 'sk-test-secret-key';
    const calls = scriptFetch([okResponses(rawClusters(6, { 1: { isPillar: true } }))]);
    const out = await discoverClusters({ topic: 'CRM for small business', countryName: 'United States', userPrompts: [], ctx });
    assert.equal(out.api, 'responses');
    assert.equal(out.model, 'gpt-6-luna');
    assert.equal(out.clusters.length, 6);
    assert.equal(out.clusters[0].name, 'Pricing and costs');
    assert.equal(calls.length, 1);
    const { url, init, body } = calls[0];
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, 'Bearer sk-test-secret-key');
    assert.ok(init.signal, 'the call has an abort signal (timeout)');
    assert.equal(body.model, 'gpt-6-luna');
    assert.deepEqual(body.tools, [{ type: 'web_search', search_context_size: 'low' }]);
    assert.deepEqual(body.reasoning, { effort: 'low' });
    assert.equal(body.text.format.type, 'json_schema');
    assert.equal(body.text.format.strict, true);
    assert.equal(body.text.format.name, DISCOVERY_SCHEMA.name);
    assert.deepEqual(body.text.format.schema, DISCOVERY_SCHEMA.schema);
    assert.equal(body.store, false);
    assert.ok(body.max_output_tokens > 0);
    assert.match(body.input, /Topic: CRM for small business/);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].api, 'responses');
    assert.equal(ledger[0].model, 'gpt-6-luna');
    assert.deepEqual(ledger[0].ctx, ctx);
    assert.ok(ledger[0].data.usage);
  });

  it('falls back to Chat Completions when Responses fails', async () => {
    process.env.CHATGPT_API_KEY = 'sk-test-secret-key';
    const calls = scriptFetch([jsonResponse({ error: { message: 'boom sk-test-secret-key' } }, 500), okChat(rawClusters(5))]);
    const out = await discoverClusters({ topic: 'crm', countryName: 'Germany', userPrompts: ['Welches CRM ist DSGVO konform?'], ctx });
    assert.equal(out.api, 'chat');
    assert.equal(out.clusters.length, 5);
    assert.ok(out.clusters[0].prompts.includes('Welches CRM ist DSGVO konform?'), 'the unplaced user prompt joins the pillar');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, 'https://api.openai.com/v1/chat/completions');
    const body = calls[1].body;
    assert.equal(body.response_format.type, 'json_schema');
    assert.deepEqual(body.response_format.json_schema.schema, DISCOVERY_SCHEMA.schema);
    assert.equal(body.reasoning_effort, 'none');
    assert.ok(body.max_completion_tokens > 0);
    assert.equal(body.tools, undefined);
    assert.equal(body.messages[0].role, 'system');
    assert.match(body.messages[0].content, /Web search is not available/);
    assert.match(body.messages[1].content, /Market language: German/);
    assert.deepEqual(ledger.map((l) => l.api), ['chat'], 'only the 2xx answer is booked');
    assert.ok(!warnings.join('\n').includes('sk-test-secret-key'), 'the key never reaches the logs');
    assert.ok(!warnings.join('\n').includes('boom'), 'vendor bodies never reach the logs');
  });

  it('falls back when Responses answers but the JSON is unusable', async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    scriptFetch([
      jsonResponse({ output: [{ type: 'message', content: [{ type: 'output_text', text: '{"clusters": [' }] }] }),
      okChat(rawClusters(4)),
    ]);
    const out = await discoverClusters({ topic: 'crm', countryName: 'United States', ctx });
    assert.equal(out.api, 'chat');
    assert.deepEqual(ledger.map((l) => l.api), ['responses', 'chat']);
  });

  it('reads JSON wrapped in a code fence', async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    const fenced = '```json\n' + JSON.stringify({ clusters: rawClusters(3) }) + '\n```';
    scriptFetch([jsonResponse({ output: [{ type: 'message', content: [{ type: 'output_text', text: fenced }] }] })]);
    const out = await discoverClusters({ topic: 'crm', countryName: 'United States', ctx });
    assert.equal(out.clusters.length, 3);
  });

  it('throws DISCOVERY_FAILED when both calls fail', async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    scriptFetch([new Error('socket hang up'), jsonResponse({}, 503)]);
    await assert.rejects(discoverClusters({ topic: 'crm', countryName: 'United States', ctx }), (err) => {
      assert.equal(err.code, 'DISCOVERY_FAILED');
      assert.ok(!/socket/.test(err.message));
      return true;
    });
    assert.equal(ledger.length, 0);
  });

  it('throws DISCOVERY_EMPTY when the answers parse but give fewer than 3 clusters', async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    scriptFetch([okResponses(rawClusters(2)), okChat(rawClusters(1))]);
    await assert.rejects(discoverClusters({ topic: 'crm', countryName: 'United States', ctx }), (err) => err.code === 'DISCOVERY_EMPTY');
  });

  it('books an estimate when our timeout cuts the search-backed call off, then falls back', async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    discover.__test.setTimeouts({ responses: 20 });
    try {
      const calls = [];
      let n = 0;
      globalThis.fetch = (url, init = {}) => {
        calls.push(String(url));
        n += 1;
        // The Responses call hangs until our abort fires (OpenAI keeps working and bills it).
        if (n === 1) {
          return new Promise((_, reject) => {
            init.signal.addEventListener('abort', () => {
              const e = new Error('This operation was aborted');
              e.name = 'AbortError';
              reject(e);
            });
          });
        }
        return Promise.resolve(okChat(rawClusters(4)));
      };
      const out = await discoverClusters({ topic: 'crm', countryName: 'Thailand', ctx });
      assert.equal(out.api, 'chat');
      assert.deepEqual(calls, ['https://api.openai.com/v1/responses', 'https://api.openai.com/v1/chat/completions']);
      assert.deepEqual(ledger.map((l) => [l.api, l.data == null]), [['responses', true], ['chat', false]], 'the cut-off call is booked (no body), then the answer');
      assert.deepEqual(ledger[0].ctx, ctx);
      assert.ok(warnings.some((w) => /responses: timeout/.test(w)));
      // With no body, the ledger prices one web_search call as an estimate.
      const est = require('../../src/config/vendorFees').openAiWebSearchFees(null, ledger[0].model, { toolSent: true });
      assert.equal(est.estimated, true);
      assert.ok(est.fees.length >= 1);
    } finally {
      discover.__test.resetTimeouts();
    }
  });

  it('books nothing for a call that failed without our timeout (network error)', async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    scriptFetch([new Error('ECONNRESET'), okChat(rawClusters(3))]);
    await discoverClusters({ topic: 'crm', countryName: 'United States', ctx });
    assert.deepEqual(ledger.map((l) => l.api), ['chat']);
  });

  it('sends no reasoning fields to a non-reasoning model override', async () => {
    process.env.CHATGPT_API_KEY = 'sk-test';
    process.env.TRACKER_OPENAI_UTILITY_MODEL = 'gpt-4o-mini';
    const calls = scriptFetch([jsonResponse({}, 500), okChat(rawClusters(3))]);
    const out = await discoverClusters({ topic: 'crm', countryName: 'United States', ctx });
    assert.equal(out.model, 'gpt-4o-mini');
    assert.equal(calls[0].body.reasoning, undefined);
    assert.equal(calls[1].body.reasoning_effort, undefined);
  });
});

// ═══ evidence.js ═══════════════════════════════════════════════════════════

describe('pickEngine and marketFor', () => {
  it('picks the first engine in preference order', () => {
    assert.deepEqual(ENGINE_PREFERENCE, ['chatgpt', 'perplexity', 'gemini', 'ai_mode', 'claude']);
    assert.equal(pickEngine(['claude', 'gemini', 'perplexity']), 'perplexity');
    assert.equal(pickEngine(['claude', 'ai_mode']), 'ai_mode');
    assert.equal(pickEngine(['ai_overview']), null);
    assert.equal(pickEngine([]), null);
    assert.equal(pickEngine(null), null);
  });

  it('defaults to the engines usable now', () => {
    scanEngine.getAvailablePlatformIdsSilent = () => ['gemini', 'chatgpt'];
    assert.equal(pickEngine(), 'chatgpt');
    scanEngine.getAvailablePlatformIdsSilent = () => { throw new Error('x'); };
    assert.equal(pickEngine(), null);
  });

  it('maps a KR history country code to the Google market', () => {
    const uk = marketFor('UK');
    assert.equal(uk.locationCode, 2826);
    assert.equal(uk.languageCode, 'en');
    assert.equal(uk.country, 'GB');
    const th = marketFor('th');
    assert.equal(th.locationCode, 2764);
    assert.equal(th.languageCode, 'th');
    assert.equal(marketFor('GB').locationCode, 2826);
    assert.equal(marketFor('XX'), null);
    assert.equal(marketFor(''), null);
    assert.equal(marketFor(undefined), null);
  });
});

describe('buildEvidence', () => {
  const base = { engine: 'chatgpt', prompt: 'Which CRM is best?' };

  it('keeps safe http(s) citations, strips www, dedupes, max 10', () => {
    const citations = [
      'https://www.Example.com/a?utm_source=openai',
      { url: 'https://example.com/a' },
      { url: 'https://www.example.com/a#section' },
      'javascript:alert(1)',
      'ftp://files.example.com/x',
      'http://localhost:3000/x',
      'http://192.168.1.10/admin',
      'not a url',
      null,
      { nope: true },
      'https://www.google.com/search?q=crm',
      'https://www.google.com/url?q=https://real-site.com/page&sa=U',
      'http://plain-http.org/x',
    ];
    for (let i = 0; i < 12; i++) citations.push(`https://site${i}.com/p`);
    const ev = buildEvidence({ answer: 'text', citations }, base);
    assert.equal(ev.status, 'ok');
    assert.equal(ev.reason, null);
    assert.equal(ev.engine, 'chatgpt');
    assert.equal(ev.prompt, 'Which CRM is best?');
    assert.equal(ev.citations.length, 10);
    assert.deepEqual(ev.citations[0], { url: 'https://www.example.com/a', domain: 'example.com', title: null });
    assert.deepEqual(ev.citations[1], { url: 'https://example.com/a', domain: 'example.com', title: null });
    assert.deepEqual(ev.citations[2], { url: 'https://real-site.com/page', domain: 'real-site.com', title: null });
    assert.deepEqual(ev.citations[3], { url: 'http://plain-http.org/x', domain: 'plain-http.org', title: null });
    for (const c of ev.citations) assert.match(c.url, /^https?:\/\//);
    assert.ok(!ev.citations.some((c) => /localhost|192\.168|google\.com|javascript|ftp/.test(c.url)));
    assert.equal(typeof ev.checkedAt, 'string');
    assert.ok(!Number.isNaN(Date.parse(ev.checkedAt)));
    assert.ok(!('answer' in ev), 'the answer text is never stored');
  });

  it('matches the brand domain and its subdomains, not look-alikes', () => {
    const r = (urls) => ({ answer: '', citations: urls });
    assert.equal(buildEvidence(r(['https://blog.acme.com/post']), { ...base, brandDomain: 'https://www.ACME.com/' }).brandCited, true);
    assert.equal(buildEvidence(r(['https://www.acme.com/']), { ...base, brandDomain: 'acme.com' }).brandCited, true);
    assert.equal(buildEvidence(r(['https://notacme.com/']), { ...base, brandDomain: 'acme.com' }).brandCited, false);
    assert.equal(buildEvidence(r(['https://acme.com.evil.io/']), { ...base, brandDomain: 'acme.com' }).brandCited, false);
    assert.equal(buildEvidence(r(['https://acme.com/']), { ...base, brandDomain: '' }).brandCited, false);
  });

  it('finds the brand name as a whole word in the prose only', () => {
    const ev = (answer, brandDomain = 'acme.com') => buildEvidence({ answer, citations: [] }, { ...base, brandDomain });
    assert.equal(ev('Acme is a solid choice.').brandMentioned, true);
    assert.equal(ev('Teams like ACME\'s pipeline view.').brandMentioned, true);
    assert.equal(ev('Try acme.com for a free plan.').brandMentioned, true);
    assert.equal(ev('Acmeville and Acme_corp are different.').brandMentioned, false);
    assert.equal(ev('See [this review](https://acme.com/review) for more.').brandMentioned, false, 'a link target is not prose');
    assert.equal(ev('Source: https://www.acme.com/pricing').brandMentioned, false, 'a bare URL is not prose');
    assert.equal(ev('We like My Brand a lot.', 'my-brand.com').brandMentioned, true);
    assert.equal(ev('Acme is fine.', '').brandMentioned, false, 'no brand domain');
    assert.equal(ev('HP makes printers.', 'hp.com').brandMentioned, false, 'a brand name under 3 characters never counts');
    assert.equal(ev(undefined).brandMentioned, false);
  });

  it('a brand cited past the 10th source is still cited, and its citation is kept (review ASC-1)', () => {
    const urls = [];
    for (let i = 0; i < 4; i++) urls.push(`https://www.g2.com/crm-${i}`);
    for (let i = 0; i < 7; i++) urls.push(`https://site${i}.com/p`);
    urls.push('https://acme.com/pricing'); // index 11
    urls.push('https://other.com/x', 'https://more.com/y');
    assert.equal(urls.length, 14);
    const ev = buildEvidence({ answer: '', citations: urls }, { ...base, brandDomain: 'acme.com' });
    assert.equal(ev.brandCited, true);
    assert.equal(ev.citations.length, 10, 'still at most 10 stored');
    assert.deepEqual(ev.citations[9], { url: 'https://acme.com/pricing', domain: 'acme.com', title: null }, 'the brand citation takes the 10th slot');
    assert.deepEqual(ev.citations.slice(0, 9).map((c) => c.domain), ['g2.com', 'g2.com', 'g2.com', 'g2.com', 'site0.com', 'site1.com', 'site2.com', 'site3.com', 'site4.com']);
    // The stored evidence and the derived opportunity agree.
    assert.equal(opportunityOf({ evidence: ev }, 'acme.com'), 'covered');
    // No brand: the first 10, unchanged.
    const plain = buildEvidence({ answer: '', citations: urls }, base);
    assert.deepEqual(plain.citations.map((c) => c.url), urls.slice(0, 10));
    assert.equal(plain.brandCited, false);
    // A brand inside the first 10 keeps the list as it is.
    const early = buildEvidence({ answer: '', citations: ['https://acme.com/a', ...urls] }, { ...base, brandDomain: 'acme.com' });
    assert.equal(early.citations[0].domain, 'acme.com');
    assert.equal(early.citations[9].domain, 'site4.com');
  });

  it('a link labelled with a domain and a common word are not brand mentions (review ASC-2)', () => {
    const ev = (answer, brandDomain) => buildEvidence({ answer, citations: [] }, { ...base, brandDomain }).brandMentioned;
    // (a) A bare label only counts with a capital first letter.
    assert.equal(ev('Good tools help small teams close more deals.', 'close.com'), false);
    assert.equal(ev('Close is a CRM built for inside sales.', 'close.com'), true);
    assert.equal(ev('An apple a day keeps the doctor away.', 'apple.com'), false);
    assert.equal(ev('We plan sprints on monday mornings.', 'monday.com'), false);
    assert.equal(ev('Monday.com and Asana both have boards.', 'monday.com'), true, 'the domain spelling counts in any case');
    assert.equal(ev('Try CLOSE.COM for calling.', 'close.com'), true);
    // (b) A citation link labelled with the domain is a citation, not a mention.
    assert.equal(ev('Pricing starts at $49 [acme.com](https://acme.com/pricing).', 'acme.com'), false);
    assert.equal(ev('See [1](https://acme.com/x) and [www.acme.com/pricing](https://acme.com/pricing).', 'acme.com'), false);
    assert.equal(ev('Read the [Acme review](https://g2.com/acme) first.', 'acme.com'), true, 'a link labelled with the name still names it');
    // An international domain is read in its own script.
    assert.equal(ev('Bücher is the shop many readers use.', 'xn--bcher-kva.de'), true);
    assert.equal(ev('Many readers buy books online.', 'xn--bcher-kva.de'), false);
  });

  it('keeps ChatGPT searches only: trimmed, deduped, max 8', () => {
    const fanoutQueries = ['  crm  pricing ', 'CRM pricing', 'free crm', 42, '', ...Array.from({ length: 10 }, (_, i) => `q${i}`)];
    const gpt = buildEvidence({ answer: '', citations: [], fanoutQueries }, base);
    assert.deepEqual(gpt.aiSearches, ['crm pricing', 'free crm', 'q0', 'q1', 'q2', 'q3', 'q4', 'q5']);
    const pplx = buildEvidence({ answer: '', citations: [], fanoutQueries }, { ...base, engine: 'perplexity' });
    assert.deepEqual(pplx.aiSearches, []);
  });

  it('uses Claude citedUrls over the pages it only read', () => {
    const ev = buildEvidence({ answer: '', citations: ['https://read.com/a', 'https://cited.com/b'], citedUrls: ['https://cited.com/b'] }, { ...base, engine: 'claude' });
    assert.deepEqual(ev.citations.map((c) => c.domain), ['cited.com']);
  });

  it('marks a Google surface with no AI answer as an ok measurement with reason no_answer (v4)', () => {
    const ev = buildEvidence({ noAnswer: true, answer: '', citations: [] }, { ...base, engine: 'ai_mode', brandDomain: 'acme.com' });
    assert.equal(ev.status, 'ok');
    assert.equal(ev.reason, 'no_answer');
    assert.deepEqual(ev.citations, []);
    assert.equal(ev.brandCited, false);
  });

  it('survives a missing result', () => {
    const ev = buildEvidence(null, base);
    assert.equal(ev.status, 'ok');
    assert.deepEqual(ev.citations, []);
    assert.equal(ev.brandMentioned, false);
  });
});

describe('gatherEvidence', () => {
  const clusters = [
    { id: 'c1', prompts: ['ok prompt', 'second'] },
    { id: 'c2', prompts: ['throw prompt'] },
    { id: 'c3', prompts: ['slow prompt'] },
  ];
  const ctx = { organizationId: 'o', workspaceId: 'w', userId: 'u', tier: 'pro', ledgerAction: 'ai_search_clusters', runId: 'r1' };

  it('asks each first prompt once: one ok, one error, one timeout; never stores the error', async () => {
    const asked = [];
    scanEngine.searchPlatform = async (engine, prompt, c, opts) => {
      asked.push({ engine, prompt, ctx: c, opts });
      if (prompt === 'ok prompt') {
        return { answer: 'Acme leads. [Acme](https://acme.com/x)', citations: ['https://www.acme.com/x', 'https://g2.com/crm'], fanoutQueries: ['best crm'] };
      }
      if (prompt === 'throw prompt') throw new Error('secret vendor message with key sk-123');
      // Slow: answers after the deadline, then fails (must not be unhandled).
      return new Promise((_, reject) => setTimeout(() => reject(new Error('late failure')), 80));
    };
    const progress = [];
    const market = marketFor('UK');
    const out = await gatherEvidence({
      clusters, engine: 'chatgpt', brandDomain: 'acme.com', market, ctx,
      onProgress: (done, total) => progress.push([done, total]), timeoutMs: 25,
    });
    assert.equal(out.length, 3);
    assert.equal(out[0].status, 'ok');
    assert.equal(out[0].brandCited, true);
    assert.equal(out[0].brandMentioned, true);
    assert.deepEqual(out[0].aiSearches, ['best crm']);
    assert.equal(out[0].prompt, 'ok prompt');
    assert.deepEqual({ status: out[1].status, reason: out[1].reason, engine: out[1].engine, prompt: out[1].prompt }, { status: 'failed', reason: 'error', engine: 'chatgpt', prompt: 'throw prompt' });
    assert.deepEqual({ status: out[2].status, reason: out[2].reason }, { status: 'failed', reason: 'timeout' });
    assert.ok(!JSON.stringify(out).includes('secret'), 'no error text is stored');
    assert.ok(!warnings.join('\n').includes('sk-123'), 'no error text is logged');
    assert.deepEqual(asked.map((a) => a.prompt), ['ok prompt', 'throw prompt', 'slow prompt']);
    assert.deepEqual(asked[0].opts, { market });
    assert.equal(asked[0].ctx, ctx);
    assert.equal(progress.length, 3);
    assert.deepEqual(progress[progress.length - 1], [3, 3]);
    assert.ok(progress.every(([, total]) => total === 3));
    // Let the late rejection land: it must be swallowed.
    await new Promise((r) => setTimeout(r, 120));
  });

  it('skips every cluster with reason no_engine when there is no engine', async () => {
    let called = 0;
    scanEngine.searchPlatform = async () => { called++; return {}; };
    const out = await gatherEvidence({ clusters, engine: null, brandDomain: 'acme.com', ctx });
    assert.equal(called, 0);
    assert.equal(out.length, 3);
    assert.deepEqual(out[0], {
      status: 'skipped', reason: 'no_engine', engine: null, prompt: 'ok prompt',
      citations: [], brandCited: false, brandMentioned: false, aiSearches: [], checkedAt: null,
    });
  });

  it('respects the concurrency bound and keeps cluster order', async () => {
    let inFlight = 0;
    let peak = 0;
    scanEngine.searchPlatform = async (_e, prompt) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5 + (prompt.length % 3) * 5));
      inFlight--;
      return { answer: '', citations: [`https://${prompt.replace(/\s+/g, '')}.com/`] };
    };
    const many = Array.from({ length: 7 }, (_, i) => ({ id: `c${i + 1}`, prompts: [`p ${i}`] }));
    const out = await gatherEvidence({ clusters: many, engine: 'perplexity', concurrency: 2, onProgress: () => { throw new Error('ignored'); } });
    assert.ok(peak <= 2, `peak ${peak}`);
    assert.deepEqual(out.map((e) => e.citations[0].domain), many.map((_, i) => `p${i}.com`));
  });

  it('skips a cluster with no prompt and handles empty input', async () => {
    scanEngine.searchPlatform = async () => ({ answer: '', citations: [] });
    const out = await gatherEvidence({ clusters: [{ id: 'c1', prompts: [] }], engine: 'chatgpt' });
    assert.equal(out[0].status, 'skipped');
    assert.equal(out[0].reason, 'no_prompt');
    assert.deepEqual(await gatherEvidence({ clusters: [], engine: 'chatgpt' }), []);
  });
});

// ═══ demand.js ═════════════════════════════════════════════════════════════

describe('enrichKeywords', () => {
  it('lists the main keyword, fan-out and keywords without volume once, canonical, <= 80 chars, max 200', () => {
    const list = enrichKeywords([
      { keyword: 'CRM Pricing', fanout: [{ query: 'crm  pricing' }, { query: 'Free CRM' }, { query: 'x'.repeat(81) }, null], keywords: [] },
      { keyword: 'free crm', fanout: [{ query: 'CRM setup' }], keywords: [{ keyword: 'crm demo', volume: null }] },
      null,
    ]);
    assert.deepEqual(list, ['crm pricing', 'free crm', 'crm setup', 'crm demo']);
    const big = Array.from({ length: 50 }, (_, i) => ({ keyword: `k${i}`, fanout: Array.from({ length: 6 }, (__, j) => ({ query: `k${i} q${j}` })) }));
    assert.equal(enrichKeywords(big).length, 200);
  });

  it('skips what KR already measured (the reused keywords keep their metrics, no second purchase)', () => {
    const list = enrichKeywords([
      { keyword: 'crm', fanout: [{ query: 'crm software' }, { query: 'crm demo' }], keywords: [{ keyword: 'CRM', volume: 9000 }, { keyword: 'crm software', volume: 0 }, { keyword: 'what is a crm?', volume: null, source: 'question' }] },
    ]);
    assert.deepEqual(list, ['crm demo', 'what is a crm?']);
  });
});

describe('fetchMetrics', () => {
  const labsOk = {
    status_code: 20000,
    cost: 0.0103,
    tasks: [{
      status_code: 20000,
      result: [{
        items_count: 3,
        items: [
          { keyword: 'crm pricing', keyword_info: { search_volume: 1900, cpc: 12.5 }, keyword_properties: { keyword_difficulty: 40 }, search_intent_info: { main_intent: 'commercial' } },
          { keyword: 'free crm', keyword_info: { search_volume: null } },
          { keyword: 'CRM Setup', keyword_info: { search_volume: 0 } },
          { keyword_data: { keyword: 'wrapped one', keyword_info: { search_volume: 50 }, search_intent_info: { main_intent: 'weird' } } },
          { keyword: '' },
          null,
        ],
      }],
    }],
  };
  const ctx = { organizationId: 'o', workspaceId: 'w', userId: 'u' };

  it('returns an empty Map without credentials and makes no call', async () => {
    const calls = scriptFetch([]);
    const map = await fetchMetrics({ keywords: ['crm'], countryName: 'United States', ctx });
    assert.ok(map instanceof Map);
    assert.equal(map.size, 0);
    assert.equal(calls.length, 0);
  });

  it('calls Labs keyword_overview once and maps { volume, difficulty, intent, cpc } by canonical keyword', async () => {
    process.env.DATAFORSEO_LOGIN = 'login';
    process.env.DATAFORSEO_PASSWORD = 'pass';
    const calls = scriptFetch([jsonResponse(labsOk)]);
    const keywords = ['CRM Pricing', 'crm pricing', 'free crm', 'crm setup', 'y'.repeat(81), 42];
    const map = await fetchMetrics({ keywords, countryName: 'Thailand', ctx });
    assert.equal(calls.length, 1);
    const { url, init, body } = calls[0];
    assert.equal(url, 'https://api.dataforseo.com/v3/dataforseo_labs/google/keyword_overview/live');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, `Basic ${Buffer.from('login:pass').toString('base64')}`);
    assert.ok(init.signal);
    assert.deepEqual(body, [{ keywords: ['crm pricing', 'free crm', 'crm setup'], location_code: 2764, language_code: 'th' }]);
    assert.deepEqual(map.get('crm pricing'), { volume: 1900, difficulty: 40, intent: 'commercial', cpc: 12.5 });
    assert.deepEqual(map.get('free crm'), { volume: null, difficulty: null, intent: null, cpc: null });
    assert.equal(map.get('crm setup').volume, 0);
    assert.deepEqual(map.get('wrapped one'), { volume: 50, difficulty: null, intent: null, cpc: null });
    assert.equal(map.size, 4);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].endpoint, 'labs/keyword_overview');
    assert.equal(ledger[0].action, 'ai_search_clusters');
    assert.deepEqual(ledger[0].ctx, ctx);
  });

  it('caps the request at 200 keywords', async () => {
    process.env.DATAFORSEO_LOGIN = 'login';
    process.env.DATAFORSEO_PASSWORD = 'pass';
    const calls = scriptFetch([jsonResponse(labsOk)]);
    await fetchMetrics({ keywords: Array.from({ length: 260 }, (_, i) => `kw ${i}`), countryName: 'United States', ctx });
    assert.equal(calls[0].body[0].keywords.length, 200);
    assert.equal(calls[0].body[0].location_code, 2840);
  });

  it('never throws: http 500, task error, network error, empty input', async () => {
    process.env.DATAFORSEO_LOGIN = 'login';
    process.env.DATAFORSEO_PASSWORD = 'pass';
    scriptFetch([jsonResponse({ status_message: 'down' }, 500)]);
    assert.equal((await fetchMetrics({ keywords: ['crm'], countryName: 'United States', ctx })).size, 0);
    assert.equal(ledger.length, 0, 'a non-2xx is not booked');

    scriptFetch([jsonResponse({ status_code: 20000, cost: 0.01, tasks: [{ status_code: 40501, status_message: 'Invalid Field' }] })]);
    assert.equal((await fetchMetrics({ keywords: ['crm'], countryName: 'United States', ctx })).size, 0);
    assert.equal(ledger.length, 1, 'a 2xx with a failed task is still booked');

    const abort = new Error('aborted');
    abort.name = 'AbortError';
    scriptFetch([abort]);
    assert.equal((await fetchMetrics({ keywords: ['crm'], countryName: 'United States', ctx })).size, 0);

    const calls = scriptFetch([]);
    assert.equal((await fetchMetrics({ keywords: [], countryName: 'United States', ctx })).size, 0);
    assert.equal((await fetchMetrics({})).size, 0);
    assert.equal(calls.length, 0);
  });

  it('enrichClusters makes no call when everything is measured, one call otherwise; never throws', async () => {
    process.env.DATAFORSEO_LOGIN = 'login';
    process.env.DATAFORSEO_PASSWORD = 'pass';
    const none = scriptFetch([]);
    const measured = [{ keyword: 'crm', fanout: [], keywords: [{ keyword: 'crm', volume: 10, difficulty: 5, intent: 'commercial', source: 'google' }] }];
    const r0 = await enrichClusters({ clusters: measured, countryName: 'United States', ctx });
    assert.equal(none.length, 0);
    assert.equal(r0.clusters[0].keywordVolume, 10);
    const one = scriptFetch([jsonResponse(labsOk)]);
    const r1 = await enrichClusters({ clusters: [{ keyword: 'crm pricing', fanout: [{ query: 'free crm' }], keywords: [] }], countryName: 'United States', ctx });
    assert.equal(one.length, 1);
    assert.equal(r1.clusters[0].keywordVolume, 1900);
    assert.equal(r1.clusters[0].difficulty, 40);
    assert.equal(r1.clusters[0].keywords[0].source, 'ai', 'an invented main keyword is tagged ai');
  });
});

describe('applyEnrich', () => {
  const clusters = [
    {
      id: 'c1', keyword: 'CRM pricing', intent: 'informational',
      keywords: [
        { keyword: 'crm software', volume: 500, difficulty: 50, intent: 'commercial', cpc: 2, source: 'google' },
        { keyword: 'crm pricing', volume: 1000, difficulty: 35, intent: 'commercial', cpc: 4, source: 'google' },
        { keyword: 'what does a crm cost?', volume: null, difficulty: null, intent: null, cpc: null, source: 'question' },
        { keyword: 'CRM Software', volume: 1, source: 'google' },
      ],
      fanout: [{ query: 'crm pricing', volume: null }, { query: 'free crm', volume: null }, { query: 'crm cost', volume: null }],
      demand: null, keywordVolume: null,
    },
    { id: 'c2', keyword: 'crm setup', intent: 'transactional', keywords: [], fanout: [{ query: 'crm setup steps', volume: null }], demand: null, keywordVolume: null },
    { id: 'c3', keyword: 'crm zero', intent: 'navigational', keywords: [], fanout: [], demand: null, keywordVolume: null },
  ];

  it('main first then volume desc; KR metrics kept; the rest filled; intent mix, intent and demand', () => {
    const map = new Map([
      ['free crm', { volume: 300, difficulty: 20, intent: 'informational', cpc: 1 }],
      ['what does a crm cost?', { volume: 200, difficulty: 10, intent: 'informational', cpc: null }],
      ['crm cost', { volume: null, difficulty: null, intent: null, cpc: null }],
      ['crm pricing', { volume: 99999, difficulty: 99, intent: 'navigational', cpc: 9 }],
      ['crm zero', 0],
    ]);
    const out = applyEnrich(clusters, map);
    const c1 = out[0];
    assert.deepEqual(c1.keywords.map((k) => k.keyword), ['crm pricing', 'crm software', 'what does a crm cost?'], 'main first, then volume desc, deduped');
    assert.equal(c1.keywordVolume, 1000, 'KR volume is never overwritten');
    assert.equal(c1.difficulty, 35);
    assert.equal(c1.keywords[2].volume, 200, 'the question was measured');
    assert.deepEqual(c1.fanout.map((f) => f.volume), [1000, 300, null]);
    // Demand: keywords 1000 + 500 + 200, plus the fan-out "free crm" 300 (crm pricing already counted).
    assert.equal(c1.demand, 2000);
    assert.deepEqual(c1.intentMix, { informational: 0.118, commercial: 0.882, transactional: 0, navigational: 0 });
    assert.equal(c1.intent, 'commercial', 'the largest share wins over the model call');
    const c2 = out[1];
    assert.deepEqual(c2.keywords, [{ keyword: 'crm setup', volume: null, difficulty: null, intent: null, cpc: null, source: 'ai' }]);
    assert.equal(c2.intent, 'transactional', 'no volume: the model call stays');
    assert.equal(c2.intentMix, null);
    assert.equal(c2.demand, null);
    assert.equal(out[2].demand, 0, 'a real 0 is known');
    assert.equal(clusters[0].demand, null, 'the input is not mutated');
    assert.equal(clusters[0].fanout[0].volume, null);
  });

  it('caps keywords at 50 and leaves unknowns null with an empty or missing map', () => {
    const many = [{ keyword: 'k0', keywords: Array.from({ length: 70 }, (_, i) => ({ keyword: `k${i}`, volume: i, source: 'google' })), fanout: [] }];
    const out = applyEnrich(many, null)[0];
    assert.equal(out.keywords.length, 50);
    assert.equal(out.keywords[0].keyword, 'k0');
    assert.equal(out.keywords[1].keyword, 'k69');
    const empty = applyEnrich(clusters, new Map());
    assert.equal(empty[1].demand, null);
    assert.equal(empty[0].keywordVolume, 1000);
  });
});

describe('checkClusters (LLM Scraper only) and aiCheckAvailable', () => {
  const realScraper = scanEngine.searchChatGPTScraper;
  afterEach(() => { scanEngine.searchChatGPTScraper = realScraper; });

  const onEnv = () => {
    const saved = { l: process.env.DATAFORSEO_LOGIN, p: process.env.DATAFORSEO_PASSWORD, s: process.env.TRACKER_SCRAPER_ENGINES };
    process.env.DATAFORSEO_LOGIN = 'l';
    process.env.DATAFORSEO_PASSWORD = 'p';
    delete process.env.TRACKER_SCRAPER_ENGINES;
    return () => {
      for (const [k, v] of [['DATAFORSEO_LOGIN', saved.l], ['DATAFORSEO_PASSWORD', saved.p], ['TRACKER_SCRAPER_ENGINES', saved.s]]) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    };
  };

  it('asks each first prompt ONCE through the scraper, max 10 pages; never searchPlatform (v4 shape)', async () => {
    const restore = onEnv();
    const asked = [];
    scanEngine.searchPlatform = async () => { throw new Error('the API chain must never be used'); };
    scanEngine.searchChatGPTScraper = async (prompt, ctx, opts) => {
      asked.push({ prompt, ctx, opts });
      await new Promise((r) => setTimeout(r, 5));
      if (prompt.includes('boom')) throw new Error('vendor said secret');
      return { answer: 'Acme is good.', citations: ['https://acme.com/x', 'https://g2.com/y'], fanoutQueries: ['crm acme'] };
    };
    const clusters = Array.from({ length: 12 }, (_, i) => ({ prompts: [i === 3 ? 'boom prompt' : `prompt ${i}`] }));
    clusters[5] = { prompts: [] };
    try {
      const { answers, answeredEngines } = await checkClusters({ clusters, engines: ['chatgpt'], brandDomain: 'acme.com', market: { locationCode: 2840, languageCode: 'en' }, ctx: { runId: 'r' }, deadlineMs: 1000 });
      assert.equal(answers.length, 10, 'max 10 pages');
      assert.equal(asked.length, 9, 'one call per prompt, the empty one skipped');
      assert.deepEqual(answeredEngines, ['chatgpt']);
      const out = answers.map((a) => a[0]);
      assert.ok(answers.every((a, i) => (i === 5 ? a.length === 0 : a.length === 1)));
      assert.ok(out.filter(Boolean).every((e) => e.source === 'check'));
      assert.equal(out[0].status, 'ok');
      assert.equal(out[0].engine, 'chatgpt');
      assert.equal(out[0].brandCited, true);
      assert.deepEqual(out[0].aiSearches, ['crm acme']);
      assert.deepEqual([out[3].status, out[3].reason], ['failed', 'error']);
      assert.ok(!JSON.stringify(answers).includes('secret'));
      assert.deepEqual(asked[0].opts, { market: { locationCode: 2840, languageCode: 'en' } });
    } finally { restore(); }
  });

  it('times out per call and asks nothing when the engine is unavailable', async () => {
    const restore = onEnv();
    try {
      scanEngine.searchChatGPTScraper = () => new Promise(() => {});
      const slow = await checkClusters({ clusters: [{ prompts: ['p'] }], engines: ['chatgpt'], deadlineMs: 20 });
      assert.deepEqual([slow.answers[0][0].status, slow.answers[0][0].reason, slow.answers[0][0].source], ['failed', 'timeout', 'check']);
      assert.deepEqual(slow.answeredEngines, []);
    } finally { restore(); }
    delete process.env.DATAFORSEO_LOGIN;
    let called = 0;
    scanEngine.searchChatGPTScraper = async () => { called++; return {}; };
    const off = await checkClusters({ clusters: [{ prompts: ['p'] }, { prompts: ['q'] }], engines: ['chatgpt'] });
    assert.equal(called, 0);
    assert.deepEqual(off, { answers: [[], []], answeredEngines: [] });
  });

  it('aiCheckAvailable needs DataForSEO credentials and the scraper on for ChatGPT', () => {
    const saved = process.env.TRACKER_SCRAPER_ENGINES;
    delete process.env.DATAFORSEO_LOGIN;
    delete process.env.DATAFORSEO_PASSWORD;
    assert.equal(aiCheckAvailable(), false);
    process.env.DATAFORSEO_LOGIN = 'l';
    process.env.DATAFORSEO_PASSWORD = 'p';
    delete process.env.TRACKER_SCRAPER_ENGINES;
    assert.equal(aiCheckAvailable(), true);
    process.env.TRACKER_SCRAPER_ENGINES = 'gemini';
    assert.equal(aiCheckAvailable(), false);
    if (saved === undefined) delete process.env.TRACKER_SCRAPER_ENGINES;
    else process.env.TRACKER_SCRAPER_ENGINES = saved;
  });

  it('keeps the brand helpers exported for gather.js', () => {
    for (const k of ['citationsOf', 'hostMatchesBrand', 'mentionsBrand', 'buildEvidence', 'normalizeHost']) {
      assert.equal(typeof evidence[k], 'function', k);
    }
  });
});

// ═══ derive.js ═════════════════════════════════════════════════════════════

/** A stored cluster (no opportunity), as the runner saves it. */
function storedCluster(id, over = {}) {
  return {
    _id: { toHexString: () => 'deadbeefdeadbeefdeadbeef' },
    id,
    name: `Cluster ${id}`,
    summary: 's',
    keyword: `kw ${id}`,
    keywordVolume: null,
    intent: 'informational',
    stage: 'learn',
    isPillar: false,
    prompts: [`prompt ${id} a`, `prompt ${id} b`],
    fanout: [{ query: `search ${id}`, volume: null }],
    page: { format: 'guide', title: `Title ${id}`, mustCover: ['a', 'b', 'c'] },
    evidence: null,
    demand: null,
    ...over,
  };
}

function okEvidence(urls, over = {}) {
  return {
    status: 'ok', reason: null, engine: 'chatgpt', prompt: 'p',
    citations: urls.map((url) => ({ url, domain: new URL(url).hostname.replace(/^www\./, '') })),
    brandCited: false, brandMentioned: false, aiSearches: [], checkedAt: new Date('2026-12-20T10:00:00Z'),
    ...over,
  };
}

describe('opportunityOf', () => {
  it('covered, gap, unchecked', () => {
    const cited = { evidence: okEvidence(['https://acme.com/x'], { brandCited: true }) };
    const notCited = { evidence: okEvidence(['https://other.com/x']) };
    assert.equal(opportunityOf(cited, 'acme.com'), 'covered');
    assert.equal(opportunityOf(notCited, 'acme.com'), 'gap');
    assert.equal(opportunityOf(cited, null), 'unchecked', 'no brand domain');
    assert.equal(opportunityOf(cited, ''), 'unchecked');
    assert.equal(opportunityOf({ evidence: { ...okEvidence([]), status: 'failed' } }, 'acme.com'), 'unchecked');
    assert.equal(opportunityOf({ evidence: { ...okEvidence([]), status: 'skipped' } }, 'acme.com'), 'unchecked');
    assert.equal(opportunityOf({ evidence: null }, 'acme.com'), 'unchecked');
    assert.equal(opportunityOf({}, 'acme.com'), 'unchecked');
    // The stored flag is backed by the citations themselves.
    assert.equal(opportunityOf({ evidence: okEvidence(['https://blog.acme.com/x']) }, 'www.acme.com'), 'covered');
  });
});

describe('orderClusters', () => {
  it('pillar first, then gap, covered, unchecked, then demand (null last), then name', () => {
    const list = [
      { id: 'c1', name: 'B unchecked', opportunity: 'unchecked', demand: 5000, isPillar: false },
      { id: 'c2', name: 'Covered small', opportunity: 'covered', demand: 10, isPillar: false },
      { id: 'c3', name: 'Gap null', opportunity: 'gap', demand: null, isPillar: false },
      { id: 'c4', name: 'Pillar', opportunity: 'unchecked', demand: null, isPillar: true },
      { id: 'c5', name: 'Gap big', opportunity: 'gap', demand: 900, isPillar: false },
      { id: 'c6', name: 'a unchecked', opportunity: 'unchecked', demand: 5000, isPillar: false },
      { id: 'c7', name: 'Covered big', opportunity: 'covered', demand: 20, isPillar: false },
    ];
    const ordered = orderClusters(list);
    assert.deepEqual(ordered.map((c) => c.id), ['c4', 'c5', 'c3', 'c7', 'c2', 'c6', 'c1']);
    assert.equal(list[0].id, 'c1', 'a sorted copy; the input keeps its order');
    assert.deepEqual(orderClusters(null), []);
  });
});

describe('deriveRunView', () => {
  const runId = '6765a1b2c3d4e5f6a7b8c9d0';
  const brand = 'acme.com';
  const sharedSearches = ['crm pricing', 'CRM Pricing '];
  const run = {
    _id: { toHexString: () => runId },
    topic: 'CRM for small business',
    countryCode: 'UK',
    countryName: 'United Kingdom',
    status: 'done',
    stage: 'done',
    createdAt: new Date('2026-12-20T09:00:00Z'),
    finishedAt: '2026-12-20T09:01:00.000Z',
    brandDomain: brand,
    userPrompts: ['My own prompt?'],
    engine: 'chatgpt',
    progress: { stage: 'done', done: 4, total: 4 },
    error: null,
    credits: { charged: 15, refunded: 0 },
    aiCheck: true,
    inputs: { keywordSource: 'kr_history', keywordsFetchedAt: new Date('2026-12-15T08:00:00Z'), googleKeywords: 120, questions: 6, trackedPrompts: 3 },
    runToken: 'secret-token',
    clusters: [
      storedCluster('c1', {
        isPillar: true,
        keyword: 'crm',
        keywordVolume: 10000,
        fanout: [{ query: 'crm pricing', volume: 1000 }, { query: 'best crm', volume: null }],
        demand: 11000,
        difficulty: 62,
        intentMix: { informational: 0.7, commercial: 0.3, transactional: 0, navigational: 0 },
        keywords: [
          { keyword: 'crm', volume: 10000, difficulty: 62, intent: 'informational', cpc: 3, source: 'google' },
          { keyword: 'what is a crm', volume: null, difficulty: null, intent: 'bogus', cpc: null, source: 'question' },
          { keyword: 'crm for me', volume: null, source: 'ai' },
          { keyword: '' },
        ],
        tracked: [{ promptId: 'p1', trackerId: 't1', prompt: 'best crm uk', engine: 'chatgpt', cited: true, mentioned: false, answeredAt: new Date('2026-12-18T10:00:00Z'), evidence: { x: 1 } }],
        evidence: okEvidence(['https://g2.com/a', 'https://g2.com/b', 'https://acme.com/'], { brandCited: true, aiSearches: sharedSearches, source: 'tracker' }),
      }),
      storedCluster('c2', {
        keyword: 'crm setup',
        keywordVolume: 200,
        fanout: [{ query: 'CRM pricing', volume: 1000 }, { query: 'crm setup steps', volume: 50 }],
        demand: 1250,
        evidence: okEvidence(['https://g2.com/c', 'https://capterra.com/x', 'javascript:alert(1)']),
      }),
      storedCluster('c3', { demand: 5, keywordVolume: 5, evidence: { status: 'failed', reason: 'timeout', engine: 'chatgpt', prompt: 'p', citations: [], brandCited: false, brandMentioned: false, aiSearches: [], checkedAt: null } }),
      storedCluster('c4', { evidence: okEvidence(['https://zeta.com/']) }),
    ],
  };

  it('builds the RunDetail contract', () => {
    const view = deriveRunView(run);
    assert.deepEqual(Object.keys(view).sort(), [
      'aiCheck', 'brandCitedClusters', 'brandDomain', 'checkEngines', 'checkedClusters', 'children', 'clusterCount', 'clusters', 'countryCode', 'countryName',
      'createdAt', 'credits', 'engine', 'error', 'finishedAt', 'id', 'inputs', 'keywordCount', 'mapKeywordCount', 'mode', 'moreCount', 'parent', 'parentClusterId', 'parentRunId',
      'progress', 'promptCount', 'stage', 'status', 'summary', 'topDomains', 'topic', 'userPrompts',
    ]);
    assert.deepEqual(view.checkEngines, ['chatgpt'], 'a v3 run with aiCheck reads as checkEngines [chatgpt]');
    assert.deepEqual([view.mode, view.parentRunId, view.parentClusterId, view.parent, view.children, view.moreCount], ['new', null, null, null, [], null]);
    assert.equal(view.aiCheck, true);
    // UX issue 11: 2 placed (crm, what is a crm), 120 + 6 - 2 left out.
    assert.deepEqual(view.inputs, {
      keywordSource: 'kr_history', keywordsFetchedAt: '2026-12-15T08:00:00.000Z', googleKeywords: 120, questions: 6, trackedPrompts: 3, keywordsPlaced: 2, keywordsDropped: 124,
    });
    const c1 = view.clusters[0];
    assert.deepEqual(Object.keys(c1).sort(), ['answers', 'demand', 'difficulty', 'drills', 'evidence', 'fanout', 'id', 'intent', 'intentMix', 'isPillar', 'keyword', 'keywordVolume',
      'keywords', 'kept', 'name', 'opportunity', 'page', 'prompts', 'stage', 'summary', 'tracked'].sort());
    assert.deepEqual(c1.answers, [c1.evidence], 'a legacy run: answers = [evidence]');
    assert.equal(c1.kept, false);
    assert.deepEqual(c1.drills, []);
    assert.equal(c1.difficulty, 62);
    assert.deepEqual(c1.intentMix, { informational: 0.7, commercial: 0.3, transactional: 0, navigational: 0 });
    assert.deepEqual(c1.keywords, [
      { keyword: 'crm', volume: 10000, difficulty: 62, intent: 'informational', cpc: 3, source: 'google' },
      { keyword: 'what is a crm', volume: null, difficulty: null, intent: null, cpc: null, source: 'question' },
      { keyword: 'crm for me', volume: null, difficulty: null, intent: null, cpc: null, source: 'ai' },
    ]);
    assert.deepEqual(c1.tracked, [{ promptId: 'p1', trackerId: 't1', prompt: 'best crm uk', engine: 'chatgpt', cited: true, mentioned: false, answeredAt: '2026-12-18T10:00:00.000Z' }]);
    assert.equal(c1.evidence.source, 'tracker');
    assert.equal(view.clusters[1].evidence.source, 'check', 'no stored source (v2) reads as check');
    assert.equal(view.keywordCount, 2, 'Google keywords and questions only');
    assert.equal(view.summary.keywords, 2);
    assert.equal(view.summary.tracked, 1);
    assert.equal(view.id, runId);
    assert.equal(view.createdAt, '2026-12-20T09:00:00.000Z');
    assert.equal(view.finishedAt, '2026-12-20T09:01:00.000Z');
    assert.equal(view.brandDomain, 'acme.com');
    assert.equal(view.engine, 'chatgpt');
    assert.deepEqual(view.progress, { stage: 'done', done: 4, total: 4 });
    assert.deepEqual(view.credits, { charged: 15, refunded: 0 });
    assert.equal(view.error, null);
    assert.deepEqual(view.userPrompts, ['My own prompt?']);
    assert.ok(!JSON.stringify(view).includes('secret-token'));
    assert.ok(!JSON.stringify(view).includes('deadbeef'), 'subdocument ids are not served');

    // Opportunity and order: pillar, then the gaps (demand high to low), then unchecked.
    assert.deepEqual(view.clusters.map((c) => [c.id, c.opportunity]), [
      ['c1', 'covered'], ['c2', 'gap'], ['c4', 'gap'], ['c3', 'unchecked'],
    ]);
    const c2 = view.clusters[1];
    assert.equal(c2.evidence.citations.length, 2, 'a non-http(s) citation is never served');
    assert.equal(c2.evidence.checkedAt, '2026-12-20T10:00:00.000Z');
    assert.ok(!('_id' in c2));

    // Counts
    assert.equal(view.clusterCount, 4);
    assert.equal(view.promptCount, 8);
    assert.equal(view.brandCitedClusters, 1);
    assert.equal(view.checkedClusters, 3);
    assert.equal(view.summary.clusters, 4);
    assert.equal(view.summary.prompts, 8);
    assert.equal(view.summary.checked, 3);
    assert.equal(view.summary.brandCited, 1);
    // Unique searches: crm pricing, best crm, crm setup steps, search c3, search c4 (+ the ChatGPT ones, same as crm pricing).
    assert.equal(view.summary.aiSearches, 5);
    // Demand: each query once: crm 10000 + crm pricing 1000 + crm setup 200 + crm setup steps 50 + kw c3 5.
    assert.equal(view.summary.demand, 11255);

    // Top domains: g2 in 2 clusters (3 citations), then the 1 cluster ones by citations then name.
    assert.deepEqual(view.topDomains.map(({ pages, ...d }) => d), [
      { domain: 'g2.com', clusters: 2, citations: 3, isBrand: false },
      { domain: 'acme.com', clusters: 1, citations: 1, isBrand: true },
      { domain: 'capterra.com', clusters: 1, citations: 1, isBrand: false },
      { domain: 'zeta.com', clusters: 1, citations: 1, isBrand: false },
    ]);
  });

  it('caps top domains at 12', () => {
    const many = { ...run, clusters: [storedCluster('c1', { isPillar: true, evidence: okEvidence(Array.from({ length: 10 }, (_, i) => `https://d${i}.com/`)) }), storedCluster('c2', { evidence: okEvidence(Array.from({ length: 10 }, (_, i) => `https://e${i}.com/`)) })] };
    const top = deriveRunView(many).topDomains;
    // UX issue 10: 12 cited sites, plus the run's own site (not cited) so the UI can pin it.
    assert.equal(top.length, 13);
    assert.equal(top.filter((d) => !d.isBrand).length, 12);
    assert.deepEqual(top[12], { domain: 'acme.com', clusters: 0, citations: 0, isBrand: true, pages: [] });
    assert.equal(deriveRunView({ ...many, brandDomain: null }).topDomains.length, 12, 'no brand: 12');
  });

  it('without a brand domain every cluster is unchecked', () => {
    const view = deriveRunView({ ...run, brandDomain: null });
    assert.ok(view.clusters.every((c) => c.opportunity === 'unchecked'));
    assert.equal(view.brandDomain, null);
    assert.equal(view.summary.brandCited, 0);
    assert.ok(view.topDomains.every((d) => d.isBrand === false));
    // Review ASC-UX-04: no site was checked, so the runs list must not read
    // "0 of 3 cited". The AI answers themselves still count as checked.
    assert.equal(view.checkedClusters, 0);
    assert.equal(view.brandCitedClusters, 0);
    assert.equal(view.summary.checked, 3);
    assert.equal(summarizeRun({ ...run, brandDomain: null }).checkedClusters, 0);
  });

  it('fills a queued run with safe defaults', () => {
    const view = deriveRunView({ _id: runId, topic: 'x', countryCode: 'US', countryName: 'United States', status: 'queued', stage: 'queued' });
    assert.equal(view.id, runId);
    assert.equal(view.createdAt, new Date(parseInt(runId.slice(0, 8), 16) * 1000).toISOString(), 'createdAt falls back to the id time');
    assert.equal(view.finishedAt, null);
    assert.deepEqual(view.clusters, []);
    assert.deepEqual(view.topDomains, []);
    assert.deepEqual(view.userPrompts, []);
    assert.deepEqual(view.progress, { stage: 'queued', done: 0, total: 0 });
    assert.deepEqual(view.credits, { charged: 0, refunded: 0 });
    assert.equal(view.engine, null);
    assert.equal(view.brandDomain, null);
    assert.deepEqual(view.summary, {
      clusters: 0, keywords: 0, prompts: 0, tracked: 0, aiSearches: 0, checked: 0, brandCited: 0, demand: null, answersChecked: 0, answersCited: 0, promptsUnchecked: 0,
    });
    assert.equal(view.aiCheck, false);
    assert.deepEqual(view.inputs, { keywordSource: 'none', keywordsFetchedAt: null, googleKeywords: 0, questions: 0, trackedPrompts: 0, keywordsPlaced: 0, keywordsDropped: 0 });
  });

  it('reads v2 stage values as the v3 stage doing the same work', () => {
    for (const [old, now] of [['discover', 'group'], ['evidence', 'check'], ['demand', 'enrich']]) {
      const view = deriveRunView({ _id: runId, status: 'running', stage: old, progress: { stage: old, done: 1, total: 2 } });
      assert.equal(view.stage, now);
      assert.equal(view.progress.stage, now);
    }
  });

  it('serves a failed run\'s error code and message', () => {
    const view = deriveRunView({ _id: runId, status: 'failed', stage: 'failed', error: { code: 'DISCOVERY_EMPTY', message: 'Too few clusters.', stack: 'x' }, credits: { charged: 25, refunded: 25 } });
    assert.deepEqual(view.error, { code: 'DISCOVERY_EMPTY', message: 'Too few clusters.' });
    assert.deepEqual(view.credits, { charged: 25, refunded: 25 });
  });
});

describe('summarizeRun', () => {
  it('returns the RunSummary fields only', () => {
    const s = summarizeRun({
      _id: '6765a1b2c3d4e5f6a7b8c9d0', topic: 't', countryCode: 'TH', countryName: 'Thailand', status: 'done', stage: 'done',
      createdAt: new Date('2026-12-01T00:00:00Z'), finishedAt: null, brandDomain: 'acme.com',
      clusters: [
        storedCluster('c1', { isPillar: true, evidence: okEvidence(['https://acme.com/']) }),
        storedCluster('c2', { evidence: okEvidence(['https://x.com/']) }),
        storedCluster('c3'),
      ],
    });
    assert.deepEqual(s, {
      id: '6765a1b2c3d4e5f6a7b8c9d0', topic: 't', countryCode: 'TH', countryName: 'Thailand', status: 'done', stage: 'done',
      createdAt: '2026-12-01T00:00:00.000Z', finishedAt: null,
      clusterCount: 3, promptCount: 6, keywordCount: 0, mapKeywordCount: 3, brandCitedClusters: 1, checkedClusters: 2, mode: 'new', parentRunId: null, parentClusterId: null,
    });
  });

  it('counts every hexagon of the map once: main, Google and AI keywords, whatever their case and spaces', () => {
    const word = (keyword, source = 'google') => ({ keyword, volume: 10, difficulty: 5, intent: 'informational', isQuestion: false, source });
    const s = summarizeRun({
      _id: '6765a1b2c3d4e5f6a7b8c9d0', topic: 't', status: 'done',
      clusters: [
        storedCluster('c1', { keyword: 'crm', keywords: [word('CRM'), word('what is  a crm', 'question'), word('crm for a bakery', 'ai')] }),
        // An older run: the main keyword is not in its list, and one keyword stands in two pages.
        storedCluster('c2', { keyword: 'รองเท้าวิ่ง', keywords: [word('What is a CRM'), word('best "crm" 🚀')] }),
      ],
    });
    assert.equal(s.keywordCount, 4, 'Google keywords only, as before');
    assert.equal(s.mapKeywordCount, 5);
  });
});

// ═══ The stages together (pure parts) ══════════════════════════════════════

describe('pipeline: discover → evidence → enrich → view', () => {
  it('produces a coherent RunDetail', async () => {
    const clusters = normalizeDiscovery({ clusters: rawClusters(5, { 0: { isPillar: true } }) }, { userPrompts: ['Is a CRM worth it for 3 people?'] });
    scanEngine.searchPlatform = async (_e, prompt) => ({
      answer: prompt.includes('Question 1') ? 'Acme is popular.' : 'Many tools exist.',
      citations: prompt.includes('Question 1') ? ['https://acme.com/', 'https://g2.com/'] : ['https://g2.com/'],
      fanoutQueries: ['crm pricing uk'],
    });
    const ev = await gatherEvidence({ clusters, engine: 'chatgpt', brandDomain: 'acme.com', market: marketFor('UK') });
    const withEvidence = clusters.map((c, i) => ({ ...c, evidence: ev[i] }));
    const keys = enrichKeywords(withEvidence);
    const volumes = new Map(keys.map((k, i) => [k, i % 2 === 0 ? 100 : null]));
    const stored = applyEnrich(withEvidence, volumes);
    const view = deriveRunView({ _id: '6765a1b2c3d4e5f6a7b8c9d0', topic: 'CRM', countryCode: 'UK', countryName: 'United Kingdom', status: 'done', stage: 'done', createdAt: new Date(), brandDomain: 'acme.com', engine: 'chatgpt', clusters: stored });
    assert.equal(view.clusters.length, 5);
    assert.equal(view.clusters[0].isPillar, true);
    assert.equal(view.summary.checked, 5);
    assert.equal(view.summary.brandCited, 1);
    assert.equal(view.clusters.find((c) => c.opportunity === 'covered').name, 'Pricing and costs');
    assert.equal(view.topDomains[0].domain, 'g2.com');
    assert.equal(view.topDomains[0].clusters, 5);
    assert.ok(view.summary.demand > 0);
    assert.ok(view.clusters[0].prompts.includes('Is a CRM worth it for 3 people?'));
  });
});
