'use strict';
/**
 * UX audit H7 and H2 (D8, D28): action items carry stable keys and engines,
 * are sorted by their estimate, are generated per engine for the engine
 * filter, and fold in the team's done / dismissed / started states.
 * Run: node --test tests/aiTracker/actionItems.test.js
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  generateActionItems, viewForEngine, applyActionStates, openActionItems, promptIdOfKey, settledKeys, ACTION_KEY_RE,
  gapClosed, actionItemScopes, engineSetKey,
} = require('../../src/services/aiTrackerActionItems');

const brands = (...names) => names.map((n) => ({ brandName: n.replace('*', ''), isTargetBrand: n.endsWith('*'), mentionCount: 1 }));
const plat = (platformId, over) => ({ platformId, mentioned: false, cited: false, error: false, position: null, citedUrls: [], brandRanking: [], ...over });

const P1 = 'aaaaaaaaaaaaaaaaaaaaaaa1';
const P2 = 'aaaaaaaaaaaaaaaaaaaaaaa2';
const P3 = 'aaaaaaaaaaaaaaaaaaaaaaa3';

const view = () => ({
  results: [
    { promptId: P1, prompt: 'best CRM, for small teams', platforms: [
      plat('perplexity', { brandRanking: brands('HubSpot', 'Attio'), citedUrls: ['https://www.g2.com/crm', 'https://attio.com/x'] }),
      plat('chatgpt', { brandRanking: brands('HubSpot', 'Salesforce') }),
    ] },
    { promptId: P2, prompt: 'what is a sales pipeline', platforms: [
      plat('chatgpt', { mentioned: true, position: 3, citedUrls: ['https://zapier.com/blog'] }),
      plat('perplexity', { mentioned: true, cited: true, position: 1 }),
    ] },
    { promptId: P3, prompt: 'crm with email sync', platforms: [
      plat('chatgpt', { mentioned: true, cited: true, position: 1 }),
      plat('perplexity', { mentioned: true, cited: true, position: 2 }),
    ] },
  ],
});
const opts = { domain: 'pipedrive.com', brandName: 'Pipedrive', limit: Infinity };

describe('generateActionItems: stable keys, engines, sort by estimate', () => {
  const items = generateActionItems(view(), opts);

  it('every item has a stable key (also its id), engines in MODELS order and a numeric range', () => {
    assert.ok(items.length >= 2);
    for (const i of items) {
      assert.match(i.key, ACTION_KEY_RE);
      assert.equal(i.id, i.key);
      assert.ok(Array.isArray(i.engines) && i.engines.length > 0);
      assert.ok(Number.isInteger(i.scoreUplift.low) && Number.isInteger(i.scoreUplift.high));
      assert.ok(i.scoreUplift.low <= i.scoreUplift.high);
      assert.ok(['high', 'medium', 'low'].includes(i.priority));
      assert.ok(!/[—]/.test(`${i.title} ${i.description} ${i.impact} ${i.brief || ''}`));
    }
    const mention = items.find((i) => i.key === `mention:${P1}`);
    assert.deepEqual(mention.engines, ['chatgpt', 'perplexity']);
    assert.equal(mention.titleLead, 'Get Pipedrive into the ChatGPT and Perplexity answers for');
    assert.equal(mention.promptText, 'best CRM, for small teams');
    assert.equal(mention.outcome, '+2 answers name you');
    assert.deepEqual(mention.competitors, ['HubSpot', 'Attio', 'Salesforce']);
    assert.deepEqual(mention.sources, ['g2.com', 'attio.com']);
    assert.match(mention.brief, /"best CRM, for small teams"/);
  });

  it('is sorted by the high end of the estimate and the priority follows it', () => {
    for (let k = 1; k < items.length; k++) {
      assert.ok(items[k - 1].scoreUplift.high >= items[k].scoreUplift.high);
    }
    for (const i of items) {
      const expected = i.scoreUplift.high >= 8 ? 'high' : i.scoreUplift.high >= 4 ? 'medium' : 'low';
      assert.equal(i.priority, expected, i.key);
    }
  });

  it('caps the list at `limit` (default 10)', () => {
    assert.equal(generateActionItems(view(), { ...opts, limit: 1 }).length, 1);
    const many = { results: Array.from({ length: 14 }, (_, n) => ({
      promptId: `bbbbbbbbbbbbbbbbbbbbbb${String(n).padStart(2, '0')}`, prompt: `q${n}`, platforms: [plat('chatgpt')],
    })) };
    assert.equal(generateActionItems(many, { domain: 'pipedrive.com' }).length, 10);
  });

  it('the citation item names its sources without the own site', () => {
    const cite = items.find((i) => i.key === `citation:${P2}`);
    assert.deepEqual(cite.engines, ['chatgpt']);
    assert.deepEqual(cite.sources, ['zapier.com']);
    assert.equal(cite.outcome, '+1 answer cites your pages');
  });
});

describe('H2: one list per engine', () => {
  it('a per-engine list names only that engine and keeps the same keys', () => {
    const all = generateActionItems(view(), opts);
    const gpt = generateActionItems(viewForEngine(view(), 'chatgpt'), opts);
    const pplx = generateActionItems(viewForEngine(view(), 'perplexity'), opts);
    for (const i of gpt) assert.deepEqual(i.engines, ['chatgpt']);
    for (const i of pplx) assert.deepEqual(i.engines, ['perplexity']);
    assert.ok(gpt.some((i) => i.key === `mention:${P1}`));
    assert.equal(gpt.find((i) => i.key === `mention:${P1}`).titleLead, 'Get Pipedrive into the ChatGPT answer for');
    // The citation gap is ChatGPT's only.
    assert.ok(gpt.some((i) => i.key === `citation:${P2}`));
    assert.ok(!pplx.some((i) => i.key === `citation:${P2}`));
    const keys = new Set(all.map((i) => i.key));
    for (const i of [...gpt, ...pplx]) assert.ok(keys.has(i.key) || i.key.startsWith('engine:'), i.key);
  });

  it('viewForEngine drops prompts that engine did not answer', () => {
    const v = viewForEngine({ results: [{ promptId: P1, platforms: [plat('chatgpt')] }, { promptId: P2, platforms: [plat('gemini')] }] }, 'gemini');
    assert.equal(v.results.length, 1);
    assert.equal(v.results[0].promptId, P2);
  });
});

describe('applyActionStates (D28: done, dismissed, fixed, reopened)', () => {
  const items = generateActionItems(view(), opts);
  const mentionKey = `mention:${P1}`;
  const citeKey = `citation:${P2}`;
  const marked = new Date('2026-12-10T10:00:00Z');
  const ctx = (scannedAt) => ({
    promptScannedAt: new Map([[P1, scannedAt], [P2, scannedAt], [P3, scannedAt]]),
    trackerScannedAt: scannedAt,
    activePromptIds: new Set([P1, P2, P3]),
    engineIds: new Set(['chatgpt', 'perplexity']),
  });

  it('dismissed: hidden from every list, listed under Dismissed', () => {
    const r = applyActionStates(items, [{ key: mentionKey, status: 'dismissed', at: marked, title: 'old' }], ctx(new Date('2026-12-09T00:00:00Z')));
    assert.ok(!openActionItems(items, r.view).some((i) => i.key === mentionKey));
    assert.equal(r.dismissed.length, 1);
    assert.equal(r.dismissed[0].key, mentionKey);
    assert.equal(r.dismissed[0].promptId, P1);
    assert.match(r.dismissed[0].title, /^Get Pipedrive into/);
  });

  it('done with no scan since: hidden and waiting for the next scan', () => {
    const r = applyActionStates(items, [{ key: mentionKey, status: 'done', at: marked }], ctx(new Date('2026-12-09T00:00:00Z')));
    assert.ok(!openActionItems(items, r.view).some((i) => i.key === mentionKey));
    assert.deepEqual(r.done.map((d) => [d.key, d.status, d.checkedAt]), [[mentionKey, 'waiting', null]]);
  });

  it('done, a scan within the grace period still finds it: waiting, not picked up yet', () => {
    const scan = new Date('2026-12-12T10:00:00Z');
    const r = applyActionStates(items, [{ key: mentionKey, status: 'done', at: marked }], ctx(scan));
    assert.deepEqual(r.done.map((d) => [d.status, d.checkedAt]), [['waiting', scan.toISOString()]]);
  });

  it('done, a scan more than 7 days later still finds it: reopened in the open list', () => {
    const scan = new Date('2026-12-18T10:00:00Z');
    const r = applyActionStates(items, [{ key: mentionKey, status: 'done', at: marked }], ctx(scan));
    const open = openActionItems(items, r.view);
    const item = open.find((i) => i.key === mentionKey);
    assert.deepEqual(item.state, { status: 'reopened', doneAt: marked.toISOString(), checkedAt: scan.toISOString() });
    assert.equal(r.done.length, 0);
  });

  it('done and the gap closed (no longer generated, the answers prove it): fixed, with the stored title', () => {
    const scan = new Date('2026-12-12T10:00:00Z');
    // The next scan: ChatGPT now links for P2.
    const after = view();
    after.results[1].platforms[0] = plat('chatgpt', { mentioned: true, cited: true, position: 2 });
    const gen = generateActionItems(after, opts);
    assert.ok(!gen.some((i) => i.key === citeKey));
    const r = applyActionStates(gen, [{ key: citeKey, status: 'done', at: marked, title: 'Get pipedrive.com cited' }], { ...ctx(scan), results: after.results });
    assert.deepEqual(r.done.map((d) => [d.key, d.status, d.title, d.checkedAt]), [[citeKey, 'fixed', 'Get pipedrive.com cited', scan.toISOString()]]);
  });

  it('an item that is simply missing, with no answers to prove a fix, is never "fixed"', () => {
    const scan = new Date('2026-12-12T10:00:00Z');
    const closed = items.filter((i) => i.key !== citeKey);
    const r = applyActionStates(closed, [{ key: citeKey, status: 'done', at: marked, title: 'Get pipedrive.com cited' }], ctx(scan));
    assert.deepEqual(r.done.map((d) => [d.key, d.status, d.checkedAt]), [[citeKey, 'waiting', scan.toISOString()]]);
  });

  it('started: stays open with the draft number', () => {
    const r = applyActionStates(items, [{ key: mentionKey, status: 'started', contentNumber: 42, at: marked }], ctx(marked));
    const item = openActionItems(items, r.view).find((i) => i.key === mentionKey);
    assert.deepEqual(item.state, { status: 'started', contentNumber: 42, at: marked.toISOString() });
  });

  it('a state of a paused prompt or an engine no longer scanned is left out', () => {
    const c = ctx(new Date('2026-12-12T10:00:00Z'));
    c.activePromptIds = new Set([P2, P3]);
    c.engineIds = new Set(['chatgpt']);
    const r = applyActionStates(items, [
      { key: mentionKey, status: 'done', at: marked },
      { key: 'engine:perplexity', status: 'dismissed', at: marked },
      { key: 'bogus', status: 'done', at: marked },
    ], c);
    assert.deepEqual(r.done, []);
    assert.deepEqual(r.dismissed, []);
  });

  it('per-engine lists use the same view (a state applies everywhere)', () => {
    const r = applyActionStates(items, [{ key: mentionKey, status: 'dismissed', at: marked }], ctx(marked));
    const gpt = generateActionItems(viewForEngine(view(), 'chatgpt'), opts);
    assert.ok(gpt.some((i) => i.key === mentionKey));
    assert.ok(!openActionItems(gpt, r.view).some((i) => i.key === mentionKey));
  });

  it('openActionItems attaches state null and caps', () => {
    const open = openActionItems(items, new Map(), 1);
    assert.equal(open.length, 1);
    assert.equal(open[0].state, null);
  });

  it('helpers: promptIdOfKey and settledKeys', () => {
    assert.equal(promptIdOfKey(mentionKey), P1);
    assert.equal(promptIdOfKey('engine:chatgpt'), null);
    assert.equal(promptIdOfKey('mention:nope'), null);
    assert.deepEqual([...settledKeys([{ key: 'a', status: 'done' }, { key: 'b', status: 'started' }, { key: 'c', status: 'dismissed' }])], ['a', 'c']);
  });
});

describe('review fix: "Fixed" only on positive evidence (D28)', () => {
  const P = 'cccccccccccccccccccccccc';
  const marked = new Date('2026-12-10T10:00:00Z');
  const scan = new Date('2026-12-12T10:00:00Z');
  const ctxFor = (results) => ({
    promptScannedAt: new Map([[P, scan]]), trackerScannedAt: scan,
    activePromptIds: new Set([P]), engineIds: new Set(['chatgpt', 'perplexity']), results,
  });
  const scanOf = (...platforms) => ({ results: [{ promptId: P, prompt: 'best crm for startups', platforms }] });
  const statusOf = (after, state) => {
    const gen = generateActionItems(after, opts);
    return applyActionStates(gen, [state], ctxFor(after.results)).done.map((d) => d.status);
  };
  const citeDone = { key: `citation:${P}`, status: 'done', at: marked, title: 'Get pipedrive.com cited on Perplexity' };
  const mentionDone = { key: `mention:${P}`, status: 'done', at: marked, title: 'Get Pipedrive into the Perplexity answer' };

  it('(A) citation marked done, then the engine stops naming the brand: a mention item, not "fixed"', () => {
    const after = scanOf(plat('chatgpt', { mentioned: true, cited: true, position: 1 }), plat('perplexity'));
    const gen = generateActionItems(after, opts);
    assert.ok(gen.some((i) => i.key === `mention:${P}`));
    assert.ok(!gen.some((i) => i.key === `citation:${P}`));
    assert.deepEqual(statusOf(after, citeDone), ['waiting']);
    assert.deepEqual(statusOf(after, { ...citeDone, engines: ['perplexity'] }), ['waiting']);
  });

  it('(B) citation marked done, then the engine\'s answer failed: not "fixed"', () => {
    const after = scanOf(plat('chatgpt', { mentioned: true, cited: true, position: 1 }), plat('perplexity', { error: 'timeout' }));
    assert.equal(generateActionItems(after, opts).length, 0);
    assert.deepEqual(statusOf(after, citeDone), ['waiting']);
    assert.deepEqual(statusOf(after, { ...citeDone, engines: ['perplexity'] }), ['waiting']);
  });

  it('a mention item whose missing engine failed is not "fixed" either', () => {
    const after = scanOf(plat('chatgpt', { mentioned: true, position: 1 }), plat('perplexity', { error: 'rate limited' }));
    assert.ok(!generateActionItems(after, opts).some((i) => i.key === `mention:${P}`));
    assert.deepEqual(statusOf(after, mentionDone), ['waiting']);
    assert.deepEqual(statusOf(after, { ...mentionDone, engines: ['perplexity'] }), ['waiting']);
  });

  it('fixed when every targeted answer names (and for citations links to) the brand', () => {
    const named = scanOf(plat('chatgpt', { mentioned: true, position: 1 }), plat('perplexity', { mentioned: true, position: 2 }));
    assert.deepEqual(statusOf(named, mentionDone), ['fixed']);
    const linked = scanOf(plat('chatgpt', { mentioned: true, cited: true, position: 1 }), plat('perplexity', { mentioned: true, cited: true, position: 2 }));
    assert.deepEqual(statusOf(linked, citeDone), ['fixed']);
  });

  it('stored engines: only the answers the card named are checked', () => {
    // ChatGPT failed, but the item was about Perplexity only, which now links.
    const after = scanOf(plat('chatgpt', { error: 'timeout' }), plat('perplexity', { mentioned: true, cited: true, position: 1 }));
    assert.deepEqual(statusOf(after, { ...citeDone, engines: ['perplexity'] }), ['fixed']);
    // Without stored engines every answer must prove it.
    assert.deepEqual(statusOf(after, citeDone), ['waiting']);
  });

  it('an item marked done 8+ days ago that is gone without proof stays waiting (never reopened, it has no card)', () => {
    const after = scanOf(plat('chatgpt', { mentioned: true, cited: true, position: 1 }), plat('perplexity', { error: 'x' }));
    const gen = generateActionItems(after, opts);
    const late = new Date('2026-12-20T10:00:00Z');
    const r = applyActionStates(gen, [citeDone], { ...ctxFor(after.results), promptScannedAt: new Map([[P, late]]) });
    assert.deepEqual(r.done.map((d) => [d.status, d.checkedAt]), [['waiting', late.toISOString()]]);
    assert.equal(r.view.get(citeDone.key).hide, true);
  });

  it('engine keys: fixed only when at least half of all its answers name the brand (failures count as misses)', () => {
    const Q = 'dddddddddddddddddddddddd';
    const results = [
      { promptId: P, platforms: [plat('perplexity', { mentioned: true })] },
      { promptId: Q, platforms: [plat('perplexity', { error: 'x' })] },
    ];
    assert.equal(gapClosed('engine:perplexity', { results }), true);
    results.push({ promptId: 'eeeeeeeeeeeeeeeeeeeeeeee', platforms: [plat('perplexity', { error: 'x' })] });
    assert.equal(gapClosed('engine:perplexity', { results }), false);
    assert.equal(gapClosed('engine:gemini', { results }), false, 'no answers is no proof');
  });
});

describe('review fix: counts past the cap and the multi-engine narrowing', () => {
  const ENG = ['chatgpt', 'gemini', 'claude', 'perplexity'];
  // 30 open all-engine items; the first 20 are about ChatGPT only, so the
  // top 10 overall never shows a Gemini item.
  const all = Array.from({ length: 30 }, (_, n) => ({
    key: `mention:${String(n).padStart(24, 'f')}`,
    engines: n < 20 ? ['chatgpt'] : n < 25 ? ['gemini'] : ['claude', 'perplexity'],
    scoreUplift: { low: 0, high: 30 - n },
  }));
  const byEngine = { chatgpt: all.slice(0, 20), gemini: all.slice(20, 25), claude: all.slice(25), perplexity: all.slice(25) };

  it('counts every open item per scope: all, each engine, each multi-engine filter', () => {
    const { counts } = actionItemScopes(all, byEngine, ENG, 10);
    assert.equal(counts.all, 30);
    assert.equal(counts.chatgpt, 20);
    assert.equal(counts.gemini, 5);
    assert.equal(counts['chatgpt,gemini'], 25);
    assert.equal(counts['gemini,perplexity'], 10);
    assert.equal(counts['chatgpt,gemini,claude'], 30);
    assert.equal(counts['chatgpt,gemini,claude,perplexity'], undefined, 'every engine is the "all" scope');
    assert.equal(Object.keys(counts).length, 1 + 4 + 6 + 4);
  });

  it('extra holds what a multi-engine filter needs past the cap, so its top 10 is exact', () => {
    const { extra } = actionItemScopes(all, byEngine, ENG, 10);
    const pool = [...all.slice(0, 10), ...extra];
    for (const set of [['gemini', 'perplexity'], ['chatgpt', 'gemini'], ['gemini', 'claude', 'perplexity']]) {
      const exact = all.filter((i) => i.engines.some((e) => set.includes(e))).slice(0, 10).map((i) => i.key);
      const fromPool = pool.filter((i) => i.engines.some((e) => set.includes(e))).slice(0, 10).map((i) => i.key);
      assert.deepEqual(fromPool, exact, set.join(','));
    }
    assert.ok(extra.length <= 3 * 10);
  });

  it('two tracked engines need no extra (no multi-engine filter short of all)', () => {
    const r = actionItemScopes(all, { chatgpt: all, gemini: [] }, ['chatgpt', 'gemini'], 10);
    assert.deepEqual(r.extra, []);
    assert.deepEqual(Object.keys(r.counts).sort(), ['all', 'chatgpt', 'gemini']);
  });

  it('engineSetKey uses MODELS order', () => {
    assert.equal(engineSetKey(['perplexity', 'chatgpt']), 'chatgpt,perplexity');
  });
});
