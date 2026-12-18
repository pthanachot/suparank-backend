/**
 * Tracker 2.0 (SPEC T4, tracker2.md 4.5/4.6, D5/D6): write-time carry-forward.
 *
 * Part 1 (pure): carried entries are composed with a pointer, never chain,
 * are dropped after 14 days, never count as delivered or as a change; every
 * reader (headline, prompt rows, trend point, report trend point, change
 * list) reads a carried day the same as a fresh day with the same answers.
 *
 * Part 2 (executeScan end to end, replica-set memory Mongo + vendorMock,
 * no vendor call leaves the process): a scheduled scan asks only the due
 * engines and carries the others (no search, no analyzer call), refresh all
 * asks every engine and resets only the due ones, a single refresh resets
 * every engine, a run whose asked engines all fail is not delivered, a stale
 * carry is dropped, a prompt from before Tracker 2.0 carries from its window
 * and gets its pointers, carried answers get their text back for the answer
 * view, the per-day series is the same on a carried day, and the engine-state
 * migration (dry run default, idempotent).
 *
 * Run: node --test tests/aiTracker/carry-forward.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const db = require('./helpers/db');
const vendorMock = require('./helpers/vendorMock');

const chatgptFixture = require('./fixtures/chatgpt-responses-clean.json');
const perplexityFixture = require('./fixtures/perplexity-clean.json');
const kimiFixture = require('./fixtures/kimi-analyzer-clean.json');

process.env.NODE_ENV = 'test';
process.env.CHATGPT_API_KEY = 'test-key';
process.env.PERPLEXITY_API_KEY = 'test-key';
process.env.OPENROUTER_API_KEY = 'test-key';
delete process.env.GEMINI_API_KEY;
delete process.env.ANTHROPIC_API_KEY;
delete process.env.DATAFORSEO_LOGIN;
delete process.env.DATAFORSEO_PASSWORD;
delete process.env.TRACKER_ENGINE_FLOOR_DAYS;
delete process.env.TRACKER_CARRY_MAX_AGE_DAYS;

const Workspace = require('../../src/models/Workspace');
const AiTracker = require('../../src/models/AiTracker');
const AiTrackerPrompt = require('../../src/models/AiTrackerPrompt');
const AiTrackerScan = require('../../src/models/AiTrackerScan');
const Subscription = require('../../src/models/Subscription');
const creditService = require('../../src/services/creditService');
const aiTrackerController = require('../../src/controllers/aiTrackerController');
const carry = require('../../src/services/aiTrackerCarry');
const cadence = require('../../src/services/aiTrackerCadence');
const view = require('../../src/services/aiTrackerView');
const reportService = require('../../src/services/reportService');
const trackerSeries = require('../../src/services/trackerSeriesService');
const migration = require('../../scripts/migrations/2026-12-tracker2-engine-state');

const {
  computeMetrics, formatTrackedPrompts, computeTrendData, computeChanges, buildEffectiveScan,
  deliveredPromptCount, patchAnswers, carriedFields, freshAnswerCount,
} = aiTrackerController.__test;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const DOMAIN = 'suparank.com';
const oid = () => new mongoose.Types.ObjectId();

// ─── Synthetic answers (hand-made; no vendor output) ────────────────────────

function answer(platformId, { mentioned = true, rank = 2, cited = true, text = null, brands = null } = {}) {
  const ranking = brands || [
    { brandName: 'HubSpot', isTargetBrand: false, mentionCount: 2 },
    ...(mentioned ? [{ brandName: 'SupaRank', isTargetBrand: true, mentionCount: 1 }] : []),
    { brandName: 'Semrush', isTargetBrand: false, mentionCount: 1 },
  ];
  return {
    platformId,
    mentioned,
    position: mentioned ? 3 : null,
    cited,
    citationCount: cited ? 1 : 0,
    citedUrls: cited ? ['https://suparank.com/features'] : [],
    brandRanking: ranking,
    aiResponse: text || `HubSpot is popular. ${mentioned ? 'SupaRank tracks AI answers. ' : ''}Semrush is an all-in-one suite (${platformId}).`,
    sentiment: mentioned ? 'positive' : null,
    sentimentScore: mentioned ? 70 : null,
    error: false,
    fanoutQueries: [`${platformId} sub-query`],
    rankMethod: 'text-order',
    rank: mentioned ? rank : null,
    rankTotal: mentioned ? ranking.length : null,
    ownSubjectOnly: false,
    excludedBrands: [],
  };
}

function scanDoc({ id = oid(), at, results, trigger = 'cron' }) {
  return { _id: id, trackerId: null, status: 'ready', trigger, startedAt: new Date(at.getTime() - 60_000), completedAt: at, results, competitorResults: [] };
}

const clone = (x) => JSON.parse(JSON.stringify(x), (k, v) => (typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? new Date(v) : v));

/**
 * Two worlds for the same prompt over two days. Day 1: fresh answers on
 * ChatGPT and Perplexity. Day 2: ChatGPT fresh again; Perplexity either
 * answered again with the same answer (fresh world) or carried from day 1
 * (carried world, text read back like patchAnswers does).
 */
function twoWorlds() {
  const promptId = oid();
  const t1 = new Date(Date.UTC(2026, 11, 10, 3, 0));
  const t2 = new Date(t1.getTime() + DAY);
  const day1 = scanDoc({ at: t1, results: [{ promptId, prompt: 'best ai visibility tool', platforms: [answer('chatgpt', { rank: 2 }), answer('perplexity', { rank: 1 })] }] });
  const chat2 = answer('chatgpt', { rank: 1 });
  const fresh2 = scanDoc({ at: t2, results: [{ promptId, prompt: 'best ai visibility tool', platforms: [chat2, clone(day1.results[0].platforms[1])] }] });
  const carried = carry.composeCarriedEntry(day1.results[0].platforms[1], day1);
  carried.aiResponse = day1.results[0].platforms[1].aiResponse; // patchAnswers reads it back
  const carried2 = scanDoc({ id: fresh2._id, at: t2, results: [{ promptId, prompt: 'best ai visibility tool', platforms: [clone(chat2), carried] }] });
  const prompt = { _id: promptId, prompt: 'best ai visibility tool', frequency: 'Daily', active: true, models: ['chatgpt', 'perplexity'], lastScannedAt: t2 };
  return { promptId, prompt, day1, fresh2, carried2 };
}

const stripCarry = (rows) => JSON.parse(JSON.stringify(rows, (k, v) => (k === 'carried' || k === 'carriedFrom' ? undefined : v)));

describe('carried entries (pure)', () => {
  it('composeCarriedEntry: a copy of the measurement, no text, carried with a pointer and the answer time', () => {
    const src = { ...answer('perplexity'), brandRanking: [{ _id: oid(), brandName: 'HubSpot', isTargetBrand: false, mentionCount: 2 }] };
    const scan = scanDoc({ at: new Date(Date.UTC(2026, 11, 1)), results: [] });
    const c = carry.composeCarriedEntry(src, scan);
    assert.equal(c.carried, true);
    assert.equal(c.aiResponse, '');
    assert.equal(c.error, false);
    assert.equal(String(c.carriedFrom.scanId), String(scan._id));
    assert.equal(c.carriedFrom.answeredAt.getTime(), scan.completedAt.getTime());
    for (const k of ['mentioned', 'position', 'cited', 'citationCount', 'sentiment', 'sentimentScore', 'rank', 'rankTotal', 'rankMethod', 'ownSubjectOnly']) {
      assert.deepEqual(c[k], src[k], k);
    }
    assert.deepEqual(c.citedUrls, src.citedUrls);
    assert.deepEqual(c.fanoutQueries, src.fanoutQueries);
    assert.equal(c.brandRanking[0]._id, undefined, 'no subdocument ids copied');
    assert.notEqual(c.citedUrls, src.citedUrls, 'a copy, not the same array');
  });

  it('answeredAt kept: the source answer time wins over its scan time; a carried source keeps its original pointer (no chains)', () => {
    const answeredAt = new Date(Date.UTC(2026, 11, 1, 3, 2));
    const s1 = scanDoc({ at: new Date(Date.UTC(2026, 11, 1, 3, 9)), results: [] });
    const first = carry.composeCarriedEntry({ ...answer('claude'), answeredAt }, s1);
    assert.equal(first.carriedFrom.answeredAt.getTime(), answeredAt.getTime());
    assert.equal(first.answeredAt.getTime(), answeredAt.getTime(), 'answeredAt copied');
    const s2 = scanDoc({ at: new Date(Date.UTC(2026, 11, 2, 3, 0)), results: [] });
    const again = carry.composeCarriedEntry(first, s2);
    assert.equal(String(again.carriedFrom.scanId), String(s1._id), 'still points at the answer, not at s2');
    assert.equal(again.carriedFrom.answeredAt.getTime(), answeredAt.getTime());
  });

  it('an errored answer is never carried', () => {
    assert.equal(carry.composeCarriedEntry({ ...answer('claude'), error: true }, scanDoc({ at: new Date(), results: [] })), null);
    assert.equal(carry.composeCarriedEntry(null, scanDoc({ at: new Date(), results: [] })), null);
  });

  it('14-day staleness (TRACKER_CARRY_MAX_AGE_DAYS overrides)', () => {
    const now = new Date(Date.UTC(2026, 11, 20));
    const at = (days) => ({ carriedFrom: { answeredAt: new Date(now.getTime() - days * DAY) } });
    assert.equal(carry.isStaleCarry(at(13.9), now), false);
    assert.equal(carry.isStaleCarry(at(14), now), false, 'exactly 14 days is kept');
    assert.equal(carry.isStaleCarry(at(14.1), now), true);
    assert.equal(carry.isStaleCarry({ carriedFrom: {} }, now), true, 'unknown age is not shown');
    process.env.TRACKER_CARRY_MAX_AGE_DAYS = '3';
    try {
      assert.equal(carry.isStaleCarry(at(4), now), true);
    } finally {
      delete process.env.TRACKER_CARRY_MAX_AGE_DAYS;
    }
  });

  it('review fix: a pair whose interval is longer than 14 days keeps its carry until its next ask (maxAgeDaysOf)', async () => {
    const now = new Date(Date.UTC(2026, 11, 20));
    const promptId = oid();
    const src = scanDoc({ at: new Date(now.getTime() - 20 * DAY), results: [{ promptId, platforms: [answer('claude')] }] });
    const Scan = { find: () => ({ select: () => ({ lean: async () => [src] }), sort: () => ({ limit: () => ({ select: () => ({ lean: async () => [src] }) }) }) }) };
    const prompts = [{ _id: promptId, frequency: 'Daily', engineState: { claude: { lastScanId: src._id } } }];
    const plan = new Map([[String(promptId), { carry: ['claude'] }]]);
    const base = { trackerId: oid(), prompts, plan, now, engineStateOf: cadence.engineStateOf, Scan };
    const dropped = await carry.loadCarriedEntries(base);
    assert.equal(dropped.size, 0, '20 days > the 14-day default');
    const kept = await carry.loadCarriedEntries({ ...base, maxAgeDaysOf: (p, e) => cadence.carryMaxAgeDaysFor(p, e, { minFrequency: 'Monthly' }) });
    assert.equal(kept.get(String(promptId)).length, 1, 'a Monthly cadence keeps it (37 days)');
  });

  it('appendCarried never duplicates an engine the run asked', () => {
    const pid = oid();
    const results = [{ promptId: pid, platforms: [answer('chatgpt')] }];
    const c1 = carry.composeCarriedEntry(answer('chatgpt'), scanDoc({ at: new Date(), results: [] }));
    const c2 = carry.composeCarriedEntry(answer('claude'), scanDoc({ at: new Date(), results: [] }));
    assert.equal(carry.appendCarried(results, new Map([[String(pid), [c1, c2]]])), 1);
    assert.deepEqual(results[0].platforms.map((p) => p.platformId), ['chatgpt', 'claude']);
  });

  it('not delivered, not billed: a result whose only non-error entries are carried', () => {
    const c = carry.composeCarriedEntry(answer('claude'), scanDoc({ at: new Date(), results: [] }));
    const onlyCarried = { promptId: oid(), platforms: [{ platformId: 'chatgpt', error: true }, c] };
    assert.equal(view.promptDelivered(onlyCarried), false);
    assert.equal(deliveredPromptCount([onlyCarried]), 0);
    assert.equal(view.promptDelivered({ platforms: [answer('chatgpt'), c] }), true);
  });

  it('carriedFields serves the markers (ISO) for a carried answer only', () => {
    const s = scanDoc({ at: new Date(Date.UTC(2026, 11, 14, 3)), results: [] });
    const c = carry.composeCarriedEntry(answer('claude'), s);
    assert.deepEqual(carriedFields(c), { carried: true, carriedFrom: { scanId: String(s._id), answeredAt: s.completedAt.toISOString() } });
    assert.deepEqual(carriedFields(answer('claude')), {});
  });
});

describe('readers: a carried day reads the same as a fresh day with the same answers', () => {
  const ownBrand = 'suparank';

  function worlds() {
    const w = twoWorlds();
    for (const s of [w.day1, w.fresh2, w.carried2]) view.normalizeScansInPlace([s], ownBrand);
    return w;
  }

  it('headline metrics (effective view + computeMetrics)', () => {
    const w = worlds();
    const active = new Set([String(w.promptId)]);
    const fresh = buildEffectiveScan([w.fresh2, w.day1], active, ownBrand, []);
    const carried = buildEffectiveScan([w.carried2, w.day1], active, ownBrand, []);
    assert.deepEqual(stripCarry(carried.competitorResults), stripCarry(fresh.competitorResults));
    assert.deepEqual(computeMetrics(carried, 1, null, DOMAIN), computeMetrics(fresh, 1, null, DOMAIN));
    // The effective view holds both engines on the carried day (weekly engine not dropped).
    assert.deepEqual(carried.results[0].platforms.map((p) => p.platformId).sort(), ['chatgpt', 'perplexity']);
  });

  it('prompt rows (formatTrackedPrompts): same platforms, scores and history; markers added', () => {
    const w = worlds();
    const fresh = formatTrackedPrompts([w.prompt], w.fresh2, w.day1, [w.fresh2, w.day1], DOMAIN);
    const carried = formatTrackedPrompts([w.prompt], w.carried2, w.day1, [w.carried2, w.day1], DOMAIN);
    assert.deepEqual(stripCarry(carried), stripCarry(fresh));
    const pplx = carried[0].platforms.find((p) => p.platformId === 'perplexity');
    assert.equal(pplx.carried, true);
    assert.equal(pplx.carriedFrom.scanId, String(w.day1._id));
    assert.equal(fresh[0].platforms.find((p) => p.platformId === 'perplexity').carried, undefined);
  });

  it('a day whose asked engines all failed reads like an outage day (carried answers alone are no delivery)', () => {
    const w = worlds();
    const t3 = new Date(w.carried2.completedAt.getTime() + DAY);
    const row = (platforms) => [{ promptId: w.promptId, prompt: w.prompt.prompt, platforms }];
    const failedCarried = scanDoc({ at: t3, results: row([{ platformId: 'chatgpt', error: true }, carry.composeCarriedEntry(w.carried2.results[0].platforms[1], w.carried2)]) });
    const failedOld = scanDoc({ at: t3, results: row([{ platformId: 'chatgpt', error: true }, { platformId: 'perplexity', error: true }]) });
    const a = formatTrackedPrompts([w.prompt], failedCarried, w.carried2, [failedCarried, w.carried2, w.day1], DOMAIN);
    const b = formatTrackedPrompts([w.prompt], failedOld, w.carried2, [failedOld, w.carried2, w.day1], DOMAIN);
    assert.deepEqual(a[0].trendHistory, b[0].trendHistory);
    assert.deepEqual(a[0].mentionRateHistory, b[0].mentionRateHistory);
    assert.deepEqual(stripCarry(a[0].platforms), stripCarry(b[0].platforms));
    const active = new Set([String(w.promptId)]);
    assert.deepEqual(
      stripCarry(buildEffectiveScan([failedCarried, w.carried2, w.day1], active, ownBrand, []).results),
      stripCarry(buildEffectiveScan([failedOld, w.carried2, w.day1], active, ownBrand, []).results),
    );
  });

  it('trend points (computeTrendData) and the report trend point', () => {
    const w = worlds();
    const active = new Set([String(w.promptId)]);
    const strip = (pts) => pts.map(({ changeCount, ...rest }) => rest);
    const fresh = computeTrendData([w.fresh2, w.day1], [w.fresh2, w.day1], active, [], DOMAIN);
    const carried = computeTrendData([w.carried2, w.day1], [w.carried2, w.day1], active, [], DOMAIN);
    assert.deepEqual(strip(carried), strip(fresh));
    const rf = reportService._scanTrendPoint(w.fresh2, { activeIds: active, carryDesc: [w.fresh2, w.day1] });
    const rc = reportService._scanTrendPoint(w.carried2, { activeIds: active, carryDesc: [w.carried2, w.day1] });
    assert.deepEqual(rc, rf);
  });

  it('changes: a carried answer is never a change; a re-asked engine is compared with its carried copy', () => {
    const w = worlds();
    const opts = { ownBrand, domain: DOMAIN };
    const freshChanges = computeChanges(w.fresh2, w.day1, [w.fresh2, w.day1], opts);
    const carriedChanges = computeChanges(w.carried2, w.day1, [w.carried2, w.day1], opts);
    assert.deepEqual(carriedChanges.filter((c) => c.platformId === 'perplexity'), []);
    assert.deepEqual(stripCarry(carriedChanges), stripCarry(freshChanges));
    // Day 3: Perplexity asked again and the brand dropped out of its answer.
    const t3 = new Date(w.carried2.completedAt.getTime() + DAY);
    const day3 = scanDoc({ at: t3, results: [{ promptId: w.promptId, prompt: w.prompt.prompt, platforms: [
      carry.composeCarriedEntry(w.carried2.results[0].platforms[0], w.carried2),
      answer('perplexity', { mentioned: false, cited: false }),
    ] }] });
    view.normalizeScansInPlace([day3], ownBrand);
    const day3Changes = computeChanges(day3, w.carried2, [day3, w.carried2, w.day1], opts);
    assert.ok(day3Changes.some((c) => c.platformId === 'perplexity' && c.type === 'lost'), 'lost mention on Perplexity');
    assert.equal(day3Changes.some((c) => c.platformId === 'chatgpt'), false, 'the carried ChatGPT answer is no change');
  });

  it('review fix: range changes: a carried end answer whose source is inside the range is compared (not skipped)', () => {
    // start: Perplexity mentioned (fresh). mid: Perplexity asked, not mentioned.
    // end: Perplexity carried from mid. The range start..end lost the mention.
    const promptId = oid();
    const P = 'best ai visibility tool';
    const t0 = new Date(Date.UTC(2026, 11, 1, 3, 0));
    const start = scanDoc({ at: t0, results: [{ promptId, prompt: P, platforms: [answer('chatgpt'), answer('perplexity')] }] });
    const mid = scanDoc({ at: new Date(t0.getTime() + 2 * DAY), results: [{ promptId, prompt: P, platforms: [answer('chatgpt'), answer('perplexity', { mentioned: false, cited: false })] }] });
    const end = scanDoc({ at: new Date(t0.getTime() + 4 * DAY), results: [{ promptId, prompt: P, platforms: [
      answer('chatgpt'), carry.composeCarriedEntry(mid.results[0].platforms[1], mid),
    ] }] });
    view.normalizeScansInPlace([start, mid, end], ownBrand);
    const history = [end, mid, start];
    const active = new Set([String(promptId)]);
    const startView = buildEffectiveScan(history, active, ownBrand, [], { atOrBefore: start.completedAt });
    const endView = buildEffectiveScan(history, active, ownBrand, []);
    const opts = { activeIds: active, ownBrand, domain: DOMAIN, totals: false };
    // As getRangeChanges calls it: views (no _id), the history as sources.
    const ranged = computeChanges(
      { results: endView.results, completedAt: end.completedAt },
      { results: startView.results, completedAt: start.completedAt },
      null, { ...opts, sourceScans: history },
    );
    assert.ok(ranged.some((c) => c.platformId === 'perplexity' && c.type === 'lost'), 'lost mention on Perplexity over the range');
    // Day to day (end vs mid): the same answer again, no change.
    const dayToDay = computeChanges(end, mid, history, opts);
    assert.deepEqual(dayToDay.filter((c) => c.platformId === 'perplexity'), []);
    // Unknown previous source (no sources given): no change, as before.
    const unknown = computeChanges(
      { results: endView.results, completedAt: end.completedAt },
      { results: startView.results, completedAt: start.completedAt },
      null, opts,
    );
    assert.deepEqual(unknown.filter((c) => c.platformId === 'perplexity'), []);
  });

  it('review fix: scan email rows leave carried answers out', () => {
    const w = worlds();
    const { withoutCarried } = aiTrackerController.__test;
    const r = withoutCarried(w.carried2.results[0]);
    assert.deepEqual(r.platforms.map((p) => p.platformId), ['chatgpt']);
    assert.equal(w.carried2.results[0].platforms.length, 2, 'the stored result is not changed');
  });

  it('a carried noAnswer stays "no AI answer" (not a measured answer)', () => {
    const s = scanDoc({ at: new Date(), results: [] });
    const c = carry.composeCarriedEntry({ platformId: 'ai_mode', noAnswer: true, error: false, mentioned: false, brandRanking: [] }, s);
    assert.equal(c.noAnswer, true);
    assert.equal(require('../../src/services/aiTrackerVisibility').isMeasured(c), false);
  });

  it('answersFresh counts this scan\'s own measured answers, carried left out', () => {
    const w = worlds();
    const active = new Set([String(w.promptId)]);
    const eff = buildEffectiveScan([w.carried2, w.day1], active, ownBrand, []);
    assert.equal(freshAnswerCount(eff.results, w.carried2), 1);
    const effFresh = buildEffectiveScan([w.fresh2, w.day1], active, ownBrand, []);
    assert.equal(freshAnswerCount(effFresh.results, w.fresh2), 2);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Part 2: executeScan end to end
// ═══════════════════════════════════════════════════════════════════════════

let wsCounter = 997300;

async function seedMonitor({ engines = ['chatgpt', 'perplexity'] } = {}) {
  const orgId = oid();
  await Subscription.create({ organizationId: orgId, planId: 'standard-monthly', status: 'active', stripeSubscriptionId: `sub_carry_${orgId}` });
  const ws = await Workspace.create({ workspaceNumber: wsCounter++, userId: oid(), organizationId: orgId, name: `Carry WS ${wsCounter}` });
  const tracker = await AiTracker.create({ workspaceId: ws._id, domain: DOMAIN, name: `Carry ${wsCounter}`, defaultModels: engines, scanStatus: 'ready' });
  await creditService.grantGeneralCredits(orgId.toString(), 500, 'carry seed');
  return { orgId: orgId.toString(), ws, tracker };
}

/** A ready scan holding Perplexity's (and ChatGPT's) earlier answers. */
async function seedSourceScan(trackerId, promptId, at, { perplexityText = 'Perplexity earlier answer: SupaRank and HubSpot.' } = {}) {
  return AiTrackerScan.create({
    trackerId, startedAt: new Date(at.getTime() - 60_000), completedAt: at, status: 'ready', trigger: 'cron',
    results: [{ promptId, prompt: 'carry prompt', platforms: [
      answer('chatgpt', { rank: 2 }),
      { ...answer('perplexity', { rank: 1 }), aiResponse: perplexityText },
    ] }],
  });
}

function vendors({ perplexity = false, chatgptFails = false } = {}) {
  vendorMock.script({
    chatgpt: chatgptFails
      ? [{ status: 401, text: 'invalid key', repeat: true }]
      : [{ ...vendorMock.jsonReply(chatgptFixture), repeat: true }],
    ...(perplexity ? { perplexity: [{ ...vendorMock.jsonReply(perplexityFixture), repeat: true }] } : {}),
    kimi: [{ ...vendorMock.jsonReply(kimiFixture), repeat: true }],
  });
}

const callsTo = (vendor) => vendorMock.calls.filter((c) => c.vendor === vendor).length;

/** A Daily prompt: ChatGPT due (last asked 25 h ago), Perplexity asked 3 days ago (not due). */
async function seedDailyPrompt(tracker, { pplxAnsweredDaysAgo = 3, withPointer = true } = {}) {
  const now = Date.now();
  const promptId = oid();
  const src = await seedSourceScan(tracker._id, promptId, new Date(now - pplxAnsweredDaysAgo * DAY));
  const chatAnchor = new Date(now - 25 * HOUR);
  const prompt = await AiTrackerPrompt.create({
    _id: promptId, trackerId: tracker._id, prompt: 'carry prompt', models: ['chatgpt', 'perplexity'], frequency: 'Daily', active: true,
    lastScannedAt: chatAnchor,
    engineState: {
      chatgpt: { lastScannedAt: chatAnchor, lastAnsweredAt: chatAnchor, lastScanId: src._id },
      perplexity: { lastScannedAt: new Date(now - 3 * DAY), lastAnsweredAt: src.completedAt, ...(withPointer ? { lastScanId: src._id } : {}) },
    },
  });
  return { prompt, src, chatAnchor };
}

before(async () => {
  await db.connect();
  await db.clear();
  vendorMock.install();
}, { timeout: 300_000 });

after(async () => {
  vendorMock.uninstall();
  await db.disconnect();
});

beforeEach(() => vendors());

describe('executeScan: scheduled scan asks only the due engines', () => {
  it('Perplexity (weekly, not due) is carried: no search, no analyzer call, pointer kept', { timeout: 60_000 }, async () => {
    const { tracker } = await seedMonitor();
    const { prompt, src, chatAnchor } = await seedDailyPrompt(tracker);
    vendors();
    await aiTrackerController.executeScan(tracker._id, null, { trigger: 'cron' });

    assert.equal(callsTo('perplexity'), 0, 'Perplexity not asked');
    assert.equal(callsTo('chatgpt') >= 1, true, 'ChatGPT asked');
    assert.equal(callsTo('kimi'), 1, 'one analyzer call: the fresh ChatGPT answer only');

    const scan = await AiTrackerScan.findOne({ trackerId: tracker._id, _id: { $ne: src._id } }).lean();
    assert.equal(scan.status, 'ready');
    const plats = scan.results[0].platforms;
    const pplx = plats.find((p) => p.platformId === 'perplexity');
    assert.equal(pplx.carried, true);
    assert.equal(String(pplx.carriedFrom.scanId), String(src._id));
    assert.equal(pplx.carriedFrom.answeredAt.getTime(), src.completedAt.getTime());
    assert.equal(pplx.aiResponse, '', 'text stays in the source scan');
    assert.equal(pplx.mentioned, true);
    assert.equal(pplx.rank, 1, 'measurement copied');
    assert.equal(plats.find((p) => p.platformId === 'chatgpt').carried, undefined);
    // The competitor table counts the carried answer.
    const own = scan.competitorResults.find((c) => c.isOwn);
    assert.ok(own.mentions >= 2, 'own mentions include the carried Perplexity answer');
    // Recorded: latest known answers (carried included) vs measured by this scan.
    assert.equal(scan.recorded.answersMeasured, 2);
    assert.equal(scan.recorded.answersFresh, 1);

    const p = await AiTrackerPrompt.findById(prompt._id).lean();
    assert.equal(String(p.engineState.chatgpt.lastScanId), String(scan._id));
    assert.equal(p.engineState.chatgpt.lastScannedAt.getTime(), chatAnchor.getTime() + DAY, 'fixed-rate advance');
    assert.equal(String(p.engineState.perplexity.lastScanId), String(src._id), 'carried: pointer unchanged');
    assert.equal(p.engineState.perplexity.lastScannedAt.getTime(), prompt.engineState.get('perplexity').lastScannedAt.getTime(), 'carried: anchor unchanged');

    const t = await AiTracker.findById(tracker._id).lean();
    assert.equal(t.nextScanAt.getTime(), chatAnchor.getTime() + 2 * DAY, 'next scan = earliest due (prompt, engine): ChatGPT tomorrow');
    assert.equal(t.scanStatus, 'ready');
  });

  it('every asked engine failed: not delivered (scan failed, not billed), the monitor stays ready (Perplexity carried); a 401 waits the interval', { timeout: 60_000 }, async () => {
    const { tracker } = await seedMonitor();
    const { prompt, src, chatAnchor } = await seedDailyPrompt(tracker);
    vendors({ chatgptFails: true });
    await aiTrackerController.executeScan(tracker._id, null, { trigger: 'cron' });
    const scan = await AiTrackerScan.findOne({ trackerId: tracker._id, _id: { $ne: src._id } }).lean();
    assert.equal(scan.status, 'failed', 'carried answers alone are no delivery (kept out of history)');
    const t = await AiTracker.findById(tracker._id).lean();
    // Review fix: the view is unchanged (every prompt still holds its carried
    // answers): no failure state and no banner.
    assert.equal(t.scanStatus, 'ready');
    assert.equal(t.scanError, null);
    const p = await AiTrackerPrompt.findById(prompt._id).lean();
    // 401 is a no-retry error (err.noRetry): stored on the entry, and the
    // engine waits its interval (one day for a Daily ChatGPT) instead of a retry.
    assert.equal(scan.results[0].platforms.find((x) => x.platformId === 'chatgpt').errorNoRetry, true);
    assert.equal(p.engineState.chatgpt.lastScannedAt.getTime(), chatAnchor.getTime() + DAY, 'no-retry: the full interval');
    assert.equal(p.engineState.chatgpt.failedAsks, 0);
    assert.equal(String(p.engineState.chatgpt.lastScanId), String(src._id), 'pointer kept');
    assert.equal(p.lastScannedAt.getTime(), prompt.lastScannedAt.getTime());
  });

  it('review fix: Weekly monitor, Perplexity failing three days in a row: monitor stays ready, ChatGPT carried, Perplexity retried twice then waits a week', { timeout: 120_000 }, async () => {
    const { tracker } = await seedMonitor();
    const now = Date.now();
    const promptId = oid();
    const src = await seedSourceScan(tracker._id, promptId, new Date(now - DAY));
    const pplxAnchor = new Date(now - 7 * DAY - HOUR); // due now
    const chatAnchor = new Date(now - DAY - HOUR); // asked yesterday: due in 6 days
    await AiTrackerPrompt.create({
      _id: promptId, trackerId: tracker._id, prompt: 'carry prompt', models: ['chatgpt', 'perplexity'], frequency: 'Weekly', active: true,
      lastScannedAt: chatAnchor,
      engineState: {
        chatgpt: { lastScannedAt: chatAnchor, lastAnsweredAt: src.completedAt, lastScanId: src._id },
        perplexity: { lastScannedAt: pplxAnchor, lastAnsweredAt: new Date(now - 8 * DAY), lastScanId: src._id },
      },
    });
    const pplxDown = () => vendorMock.script({
      chatgpt: [{ ...vendorMock.jsonReply(chatgptFixture), repeat: true }],
      perplexity: [{ status: 500, text: 'upstream down', repeat: true }],
      kimi: [{ ...vendorMock.jsonReply(kimiFixture), repeat: true }],
    });

    for (let day = 1; day <= 3; day++) {
      pplxDown();
      await aiTrackerController.executeScan(tracker._id, null, { trigger: 'cron' });
      assert.equal(callsTo('chatgpt'), 0, `day ${day}: ChatGPT not due, carried`);
      assert.ok(callsTo('perplexity') >= 1, `day ${day}: Perplexity asked`);
      const t = await AiTracker.findById(tracker._id).lean();
      assert.equal(t.scanStatus, 'ready', `day ${day}: monitor stays ready`);
      assert.equal(t.scanError, null, `day ${day}: no banner`);
      const p = await AiTrackerPrompt.findById(promptId).lean();
      assert.equal(String(p.engineState.perplexity.lastScanId), String(src._id), 'carry pointer kept');
      assert.equal(p.engineState.chatgpt.lastScannedAt.getTime(), chatAnchor.getTime() - (day - 1) * DAY, 'ChatGPT anchor untouched');
      if (day < 3) {
        assert.equal(p.engineState.perplexity.failedAsks, day);
        assert.ok(t.nextScanAt.getTime() <= Date.now(), `day ${day}: Perplexity retried at the next daily tick`);
      } else {
        assert.equal(p.engineState.perplexity.failedAsks, 0, 'third failure: count reset');
        const pplxDue = p.engineState.perplexity.lastScannedAt.getTime() + 7 * DAY;
        assert.ok(pplxDue > Date.now() + 3 * DAY, 'third failure: Perplexity waits its interval (no more daily asks)');
        assert.ok(t.nextScanAt.getTime() > Date.now(), 'nothing due now: nextScanAt in the future');
      }
      // "The next day": move every stored date one day back.
      await AiTrackerPrompt.updateOne({ _id: promptId }, { $set: {
        'engineState.perplexity.lastScannedAt': new Date(p.engineState.perplexity.lastScannedAt.getTime() - DAY),
        'engineState.chatgpt.lastScannedAt': new Date(p.engineState.chatgpt.lastScannedAt.getTime() - DAY),
      } });
      await AiTracker.updateOne({ _id: tracker._id }, { $set: { scanStatus: 'ready', currentScanId: null } });
    }
    const failed = await AiTrackerScan.countDocuments({ trackerId: tracker._id, status: 'failed' });
    assert.equal(failed, 3, 'every run kept out of history');
  });

  it('a carried answer older than 14 days is dropped', { timeout: 60_000 }, async () => {
    const { tracker } = await seedMonitor();
    const { src } = await seedDailyPrompt(tracker, { pplxAnsweredDaysAgo: 15 });
    vendors();
    await aiTrackerController.executeScan(tracker._id, null, { trigger: 'cron' });
    const scan = await AiTrackerScan.findOne({ trackerId: tracker._id, _id: { $ne: src._id } }).lean();
    assert.deepEqual(scan.results[0].platforms.map((p) => p.platformId), ['chatgpt']);
  });

  it('no pointer: the carry is read from the newest scan in the window', { timeout: 60_000 }, async () => {
    const { tracker } = await seedMonitor();
    const { prompt, src } = await seedDailyPrompt(tracker, { withPointer: false });
    vendors();
    await aiTrackerController.executeScan(tracker._id, null, { trigger: 'cron' });
    const scan = await AiTrackerScan.findOne({ trackerId: tracker._id, _id: { $ne: src._id } }).lean();
    const pplx = scan.results[0].platforms.find((p) => p.platformId === 'perplexity');
    assert.equal(String(pplx.carriedFrom.scanId), String(src._id));
    const p = await AiTrackerPrompt.findById(prompt._id).lean();
    assert.equal(String(p.engineState.perplexity.lastScanId), String(src._id), 'the pointer is written for next time');
  });
});

describe('executeScan: manual runs ask every engine', () => {
  it('refresh all: Perplexity asked too; only the due engine (ChatGPT) resets its timer', { timeout: 60_000 }, async () => {
    const { tracker } = await seedMonitor();
    const { prompt, src } = await seedDailyPrompt(tracker);
    vendors({ perplexity: true });
    await aiTrackerController.executeScan(tracker._id, null, { force: true, costAction: 'trackerRefreshAll', bill: true, trigger: 'refresh_all' });
    assert.equal(callsTo('perplexity'), 1);
    const scan = await AiTrackerScan.findOne({ trackerId: tracker._id, _id: { $ne: src._id } }).lean();
    assert.equal(scan.results[0].platforms.some((p) => p.carried), false, 'nothing carried');
    const p = await AiTrackerPrompt.findById(prompt._id).lean();
    assert.equal(String(p.engineState.perplexity.lastScanId), String(scan._id), 'fresh answer is the new carry source');
    assert.equal(p.engineState.perplexity.lastScannedAt.getTime(), prompt.engineState.get('perplexity').lastScannedAt.getTime(), 'not due: timer kept');
    assert.equal(p.engineState.chatgpt.lastScannedAt.getTime(), prompt.engineState.get('chatgpt').lastScannedAt.getTime() + DAY, 'due: advanced');
  });

  it('single refresh: every engine asked and reset to now', { timeout: 60_000 }, async () => {
    const { tracker } = await seedMonitor();
    const { prompt } = await seedDailyPrompt(tracker);
    vendors({ perplexity: true });
    const before = Date.now();
    await aiTrackerController.executeScan(tracker._id, null, { promptIds: [prompt._id], costAction: 'trackerRefreshSingle', bill: true, trigger: 'single' });
    assert.equal(callsTo('perplexity'), 1);
    const p = await AiTrackerPrompt.findById(prompt._id).lean();
    for (const e of ['chatgpt', 'perplexity']) {
      assert.ok(p.engineState[e].lastScannedAt.getTime() >= before, `${e} reset to now`);
    }
  });
});

describe('executeScan: prompts from before Tracker 2.0', () => {
  it('no engine state: anchors on lastScannedAt, the weekly engine staggered and carried from the window, then pinned', { timeout: 60_000 }, async () => {
    const { tracker } = await seedMonitor();
    // A prompt id whose Perplexity stagger is <= 5 days, so Perplexity is not due today.
    let promptId = oid();
    while (cadence.staggerDays(promptId, 'perplexity', 7) > 5) promptId = oid();
    const k = cadence.staggerDays(promptId, 'perplexity', 7);
    const last = new Date(Date.now() - 25 * HOUR);
    const src = await seedSourceScan(tracker._id, promptId, new Date(Date.now() - 2 * DAY));
    await AiTrackerPrompt.create({ _id: promptId, trackerId: tracker._id, prompt: 'carry prompt', models: ['chatgpt', 'perplexity'], frequency: 'Daily', active: true, lastScannedAt: last });
    vendors();
    await aiTrackerController.executeScan(tracker._id, null, { trigger: 'cron' });
    assert.equal(callsTo('perplexity'), 0);
    const scan = await AiTrackerScan.findOne({ trackerId: tracker._id, _id: { $ne: src._id } }).lean();
    assert.equal(String(scan.results[0].platforms.find((p) => p.platformId === 'perplexity').carriedFrom.scanId), String(src._id));
    const p = await AiTrackerPrompt.findById(promptId).lean();
    assert.equal(p.engineState.perplexity.lastScannedAt.getTime(), last.getTime() - k * DAY, 'legacy anchor pinned (staggered)');
    assert.equal(String(p.engineState.perplexity.lastScanId), String(src._id));
    assert.equal(p.engineState.chatgpt.lastScannedAt.getTime(), last.getTime() + DAY);
    assert.equal(p.lastScannedAt.getTime(), last.getTime() + DAY, 'the prompt anchor still advances');
  });
});

describe('carried answers in views and series', () => {
  it('patchAnswers reads a carried answer\'s text from its source scan', { timeout: 60_000 }, async () => {
    const { tracker } = await seedMonitor();
    const promptId = oid();
    const src = await seedSourceScan(tracker._id, promptId, new Date(Date.now() - 3 * DAY), { perplexityText: 'The weekly Perplexity answer.' });
    const srcLean = await AiTrackerScan.findById(src._id).lean();
    const c = carry.composeCarriedEntry(srcLean.results[0].platforms[1], srcLean);
    const day = await AiTrackerScan.create({
      trackerId: tracker._id, startedAt: new Date(), completedAt: new Date(), status: 'ready', trigger: 'cron',
      results: [{ promptId, prompt: 'carry prompt', platforms: [answer('chatgpt'), c] }],
    });
    const lean = await AiTrackerScan.findById(day._id).select({ 'results.platforms.aiResponse': 0 }).lean();
    await patchAnswers([lean], new Set([String(day._id)]));
    assert.equal(lean.results[0].platforms[1].carried, true);
    assert.equal(lean.results[0].platforms[1].aiResponse, 'The weekly Perplexity answer.');
    assert.ok(lean.results[0].platforms[0].aiResponse.includes('SupaRank'), 'fresh text patched as before');
  });

  it('review fix: patchCarriedAnswers reuses a loaded source scan and reads only the wanted pairs of the others', { timeout: 60_000 }, async () => {
    const { tracker } = await seedMonitor();
    const [pa, pb, pc] = [oid(), oid(), oid()];
    const mk = (at, rows) => AiTrackerScan.create({
      trackerId: tracker._id, startedAt: at, completedAt: at, status: 'ready', trigger: 'cron',
      results: rows.map(([promptId, text]) => ({ promptId, prompt: 'p', platforms: [answer('chatgpt'), { ...answer('perplexity'), aiResponse: text }] })),
    });
    const s1 = await mk(new Date(Date.now() - 3 * DAY), [[pa, 'A from s1'], [pb, 'B from s1'], [pc, 'C from s1']]);
    const s2 = await mk(new Date(Date.now() - 2 * DAY), [[pa, 'A from s2'], [pb, 'B from s2']]);
    const lean1 = await AiTrackerScan.findById(s1._id).lean();
    const lean2 = await AiTrackerScan.findById(s2._id).lean();
    const day = {
      _id: oid(),
      results: [
        { promptId: pa, platforms: [carry.composeCarriedEntry(lean1.results[0].platforms[1], lean1)] },
        { promptId: pb, platforms: [carry.composeCarriedEntry(lean2.results[1].platforms[1], lean2)] },
      ],
    };
    let aggregates = 0;
    const Scan = {
      aggregate: (pipeline) => { aggregates++; return AiTrackerScan.aggregate(pipeline); },
    };
    // s2 is loaded with its text: used as is; s1 is read for prompt A only.
    const n = await carry.patchCarriedAnswers([day], { Scan, sources: [lean2] });
    assert.equal(n, 2);
    assert.equal(day.results[0].platforms[0].aiResponse, 'A from s1');
    assert.equal(day.results[1].platforms[0].aiResponse, 'B from s2');
    assert.equal(aggregates, 1, 'one read for the sources not loaded');
    const rows = await AiTrackerScan.aggregate([
      { $match: { _id: s1._id } },
      { $project: { 'results.promptId': 1, 'results.platforms.platformId': 1, 'results.platforms.carried': 1, 'results.platforms.aiResponse': 1 } },
      { $unwind: '$results' },
      { $match: { $or: [{ _id: s1._id, 'results.promptId': { $in: [pa] } }] } },
    ]);
    assert.equal(rows.length, 1, 'the read keeps the wanted prompt only');
    // Everything loaded: no read at all.
    const again = { _id: oid(), results: [{ promptId: pb, platforms: [carry.composeCarriedEntry(lean2.results[1].platforms[1], lean2)] }] };
    aggregates = 0;
    await carry.patchCarriedAnswers([again], { Scan, sources: [lean2] });
    assert.equal(again.results[0].platforms[0].aiResponse, 'B from s2');
    assert.equal(aggregates, 0);
  });

  it('per-day series: a carried day reads like a fresh day; a day with only carried answers is a gap', { timeout: 60_000 }, async () => {
    const days = 2;
    const mk = async (variant) => {
      const { tracker } = await seedMonitor();
      const promptId = oid();
      const t1 = new Date(Date.now() - days * DAY);
      const t2 = new Date(Date.now() - (days - 1) * DAY);
      const t3 = new Date(Date.now() - 2 * HOUR);
      const s1 = await AiTrackerScan.create({ trackerId: tracker._id, startedAt: t1, completedAt: t1, status: 'ready', results: [{ promptId, prompt: 'series prompt', platforms: [answer('chatgpt', { mentioned: false, cited: false }), answer('perplexity')] }] });
      const s1l = await AiTrackerScan.findById(s1._id).lean();
      const pplx2 = variant === 'carried' ? carry.composeCarriedEntry(s1l.results[0].platforms[1], s1l) : answer('perplexity');
      await AiTrackerScan.create({ trackerId: tracker._id, startedAt: t2, completedAt: t2, status: 'ready', results: [{ promptId, prompt: 'series prompt', platforms: [answer('chatgpt', { mentioned: false, cited: false }), pplx2] }] });
      // Day 3: the asked engine failed; only the carried answer is there.
      const pplx3 = carry.composeCarriedEntry(s1l.results[0].platforms[1], s1l);
      await AiTrackerScan.create({ trackerId: tracker._id, startedAt: t3, completedAt: t3, status: 'ready', results: [{ promptId, prompt: 'series prompt', platforms: [{ platformId: 'chatgpt', error: true }, pplx3] }] });
      return trackerSeries.getScanSeriesForPrompts(tracker.workspaceId, ['series prompt'], 30, { trackerId: tracker._id });
    };
    const fresh = await mk('fresh');
    const carried = await mk('carried');
    assert.deepEqual(carried.series, fresh.series);
    assert.equal(carried.series.length, 2, 'the third day (only carried answers) is a gap');
    assert.ok(carried.series.every((d) => d.mentioned === true), 'mentioned does not flip on the carried day');
  });
});

describe('migration scripts/migrations/2026-12-tracker2-engine-state.js', () => {
  it('dry run by default; --apply seeds from history; a second run changes nothing', { timeout: 60_000 }, async () => {
    const { tracker } = await seedMonitor();
    const now = new Date();
    const last = new Date(now.getTime() - 20 * HOUR);
    const legacy = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'legacy prompt', models: ['chatgpt', 'perplexity'], frequency: 'Daily', active: true, lastScannedAt: last });
    const newer = await AiTrackerPrompt.create({ trackerId: tracker._id, prompt: 'has state', models: ['chatgpt'], frequency: 'Weekly', active: true, lastScannedAt: last, engineState: { chatgpt: { lastScannedAt: last } } });
    const older = await seedSourceScan(tracker._id, legacy._id, new Date(now.getTime() - 9 * DAY));
    // The newest scan: ChatGPT answered, Perplexity errored → its pointer is the older scan.
    const newest = await AiTrackerScan.create({
      trackerId: tracker._id, startedAt: last, completedAt: last, status: 'ready',
      results: [{ promptId: legacy._id, prompt: 'legacy prompt', platforms: [answer('chatgpt'), { platformId: 'perplexity', error: true }] }],
    });

    assert.deepEqual(migration.parseArgs([]), { apply: false, trackerId: null, json: false });
    assert.throws(() => migration.parseArgs(['--apply', '--dry-run']));
    assert.throws(() => migration.parseArgs(['--bogus']));

    const dry = await migration.migrate({ trackerId: tracker._id, now });
    assert.equal(dry.apply, false);
    assert.equal(dry.seeded, 1);
    assert.equal(dry.skipped, 1);
    assert.equal(dry.engineStates, 2);
    assert.equal((await AiTrackerPrompt.findById(legacy._id).lean()).engineState, undefined, 'dry run wrote nothing');

    const applied = await migration.migrate({ trackerId: tracker._id, now, apply: true });
    assert.equal(applied.writes, 1);
    const p = await AiTrackerPrompt.findById(legacy._id).lean();
    const k = cadence.staggerDays(legacy._id, 'perplexity', 7);
    assert.equal(p.engineState.chatgpt.lastScannedAt.getTime(), last.getTime(), 'daily engine: the prompt anchor');
    assert.equal(String(p.engineState.chatgpt.lastScanId), String(newest._id));
    assert.equal(p.engineState.perplexity.lastScannedAt.getTime(), last.getTime() - k * DAY, 'weekly engine: staggered anchor');
    assert.equal(String(p.engineState.perplexity.lastScanId), String(older._id), 'newest delivered answer, errors skipped');
    assert.equal(p.engineState.perplexity.lastAnsweredAt.getTime(), older.completedAt.getTime());
    const untouched = await AiTrackerPrompt.findById(newer._id).lean();
    assert.deepEqual(Object.keys(untouched.engineState), ['chatgpt']);

    const again = await migration.migrate({ trackerId: tracker._id, now, apply: true });
    assert.equal(again.seeded, 0);
    assert.equal(again.writes, 0);
    assert.equal(again.skipped, 2);
  });
});
