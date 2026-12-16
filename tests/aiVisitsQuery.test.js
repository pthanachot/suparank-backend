/**
 * AI Visits read side (aiv/SPEC.md section 6): range math at month and year
 * edges, and exact overview / pages / CSV / referrals numbers from seeded
 * day and page rows (raw inserts shaped like the aggregator's upserts).
 *
 * In-memory MongoDB, the real catalog (lane A).
 *   node --test tests/aiVisitsQuery.test.js
 */
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const { connect, disconnect } = require('./helpers/memoryMongo');
const AiVisitSite = require('../src/models/AiVisitSite');
const AiVisitDay = require('../src/models/AiVisitDay');
const AiVisitPage = require('../src/models/AiVisitPage');
const query = require('../src/services/aiVisits/query');

const { ObjectId } = mongoose.Types;
const NOW = new Date('2026-03-02T10:00:00.000Z'); // 7d = 2026-02-24..2026-03-02, crosses February
const at = (iso) => new Date(iso);

// ─── range math (no database) ─────────────────────────────────────────────

describe('ranges', () => {
  test('7d ending today, today included; previous range of the same length', () => {
    const r = query.rangeInfo('7d', NOW);
    assert.deepEqual(r, {
      range: '7d',
      start: '2026-02-24',
      end: '2026-03-02',
      days: ['2026-02-24', '2026-02-25', '2026-02-26', '2026-02-27', '2026-02-28', '2026-03-01', '2026-03-02'],
      prevStart: '2026-02-17',
      prevEnd: '2026-02-23',
    });
  });

  test('28d across February (2026, not a leap year) and 90d across the year end', () => {
    const r28 = query.rangeInfo('28d', at('2026-03-01T00:00:00Z'));
    assert.equal(r28.start, '2026-02-02');
    assert.equal(r28.end, '2026-03-01');
    assert.equal(r28.prevEnd, '2026-02-01');
    assert.equal(r28.prevStart, '2026-01-05');
    assert.equal(r28.days.length, 28);
    assert.ok(r28.days.includes('2026-02-28') && !r28.days.includes('2026-02-29'));

    const r90 = query.rangeInfo('90d', at('2026-01-15T23:59:59Z'));
    assert.equal(r90.start, '2025-10-18');
    assert.equal(r90.end, '2026-01-15');
    assert.equal(r90.prevEnd, '2025-10-17');
    assert.equal(r90.prevStart, '2025-07-20');
    assert.equal(r90.days.length, 90);
    assert.equal(new Set(r90.days).size, 90);
  });

  test('leap day 2028 and UTC days (a late evening west of UTC is already tomorrow)', () => {
    const leap = query.rangeInfo('7d', at('2028-03-01T12:00:00Z'));
    assert.equal(leap.start, '2028-02-24');
    assert.ok(leap.days.includes('2028-02-29'));
    const west = query.rangeInfo('7d', at('2026-03-01T23:30:00-05:00'));
    assert.equal(west.end, '2026-03-02');
  });

  test('parseRange: default 28d; anything else is 400 AIV_BAD_RANGE', () => {
    assert.equal(query.parseRange(undefined), '28d');
    assert.equal(query.parseRange(''), '28d');
    for (const ok of ['7d', '28d', '90d']) assert.equal(query.parseRange(ok), ok);
    for (const bad of ['30d', '7D', ['7d'], { $gt: '' }, 'toString', '__proto__']) {
      assert.throws(() => query.parseRange(bad), (err) => err.status === 400 && err.code === 'AIV_BAD_RANGE', String(bad));
    }
  });

  test('CSV field escaping neutralizes formulas and keeps plain numbers', () => {
    assert.equal(query.escapeCsvField('=1+1'), "'=1+1");
    assert.equal(query.escapeCsvField('@SUM(A1)'), "'@SUM(A1)");
    assert.equal(query.escapeCsvField('-x'), "'-x");
    assert.equal(query.escapeCsvField('-90'), '-90');
    assert.equal(query.escapeCsvField('+1.5'), '+1.5');
    assert.equal(query.escapeCsvField('a,b'), '"a,b"');
    assert.equal(query.escapeCsvField('a"b'), '"a""b"');
    assert.equal(query.escapeCsvField(null), '');
    assert.equal(query.escapeCsvField(12), '12');
  });
});

// ─── seeded data ──────────────────────────────────────────────────────────

let ownMongod = null;
let site;
let bare;
let nextSite;
let mixSite;

async function seed() {
  const org = new ObjectId();
  const ws = new ObjectId();
  site = (await AiVisitSite.create({
    organizationId: org,
    workspaceId: ws,
    host: 'example.com',
    publicKey: `aiv_pk_${'a'.repeat(24)}`,
    secretHash: 'h'.repeat(64),
    secretSealed: 'sealed',
    firstEventAt: at('2026-02-01T00:00:00Z'),
    lastEventAt: at('2026-03-02T09:00:00Z'),
    lastBySource: { tag: at('2026-03-02T08:00:00Z'), wordpress: at('2026-03-02T09:00:00Z') },
    recent: [
      { at: at('2026-03-02T07:00:00Z'), kind: 'bot', id: 'gptbot', path: '/', status: 200, verified: 'verified', source: 'wordpress' },
      { at: at('2026-03-02T09:00:00Z'), kind: 'ref', id: 'chatgpt', path: '/blog/a', source: 'tag' },
      { at: at('2026-03-02T08:00:00Z'), kind: 'check', id: 'check', path: '/', source: 'wordpress' },
    ],
  })).toObject();
  const day = (d, extra) => ({ siteId: site._id, workspaceId: ws, day: d, date: at(`${d}T00:00:00Z`), hits: 0, refs: 0, capped: 0, bots: {}, assistants: {}, ...extra });
  await AiVisitDay.collection.insertMany([
    day('2026-03-02', {
      hits: 19, refs: 3, capped: 2,
      bots: { gptbot: { n: 10, v: 8, u: 1, s2: 9, s4: 1 }, 'chatgpt-user': { n: 5, v: 5, s2: 5 }, claudebot: { n: 4, u: 4, s2: 2, s5: 2 } },
      assistants: { chatgpt: 2, perplexity: 1 },
    }),
    day('2026-02-26', {
      hits: 7, refs: 1,
      bots: { perplexitybot: { n: 6, v: 6, s2: 6 }, 'retired-bot': { n: 1, s0: 1 } },
      assistants: { chatgpt: 1 },
    }),
    // Previous range.
    day('2026-02-20', {
      hits: 12, refs: 4,
      bots: { gptbot: { n: 7, s2: 7 }, 'chatgpt-user': { n: 2, s2: 2 }, bytespider: { n: 3, s2: 3 } },
      assistants: { chatgpt: 4 },
    }),
    // Outside both ranges.
    day('2026-02-10', { hits: 100, bots: { gptbot: { n: 100, s2: 100 } } }),
  ]);
  const page = (d, path, kind, extra) => ({ siteId: site._id, workspaceId: ws, day: d, date: at(`${d}T00:00:00Z`), path, kind, n: 0, b: {}, rn: 0, r: {}, e4: 0, e5: 0, last: null, ...extra });
  await AiVisitPage.collection.insertMany([
    page('2026-03-02', '/', 'page', { n: 8, b: { gptbot: 5, 'chatgpt-user': 3 }, rn: 2, r: { chatgpt: 2 }, last: at('2026-03-02T09:00:00Z') }),
    page('2026-03-02', '/blog/a', 'page', { n: 7, b: { gptbot: 5, claudebot: 2 }, rn: 1, r: { perplexity: 1 }, e4: 1, e5: 2, last: at('2026-03-02T08:00:00Z') }),
    page('2026-02-26', '/blog/a', 'page', { n: 6, b: { perplexitybot: 6 }, rn: 1, r: { chatgpt: 1 }, last: at('2026-02-26T12:00:00Z') }),
    page('2026-03-02', '/llms.txt', 'llms', { n: 2, b: { claudebot: 2 }, last: at('2026-03-02T06:00:00Z') }),
    page('2026-03-02', '/robots.txt', 'robots', { n: 2, b: { 'chatgpt-user': 2 }, last: at('2026-03-02T05:00:00Z') }),
    page('2026-02-20', '/old', 'page', { n: 5, b: { gptbot: 5 }, last: at('2026-02-20T05:00:00Z') }),
  ]);

  // A site without the visitor tag, whose robots.txt blocks GPTBot (cached audit).
  bare = (await AiVisitSite.create({
    organizationId: org,
    workspaceId: ws,
    host: 'bare.example',
    publicKey: `aiv_pk_${'b'.repeat(24)}`,
    secretHash: 'i'.repeat(64),
    secretSealed: 'sealed',
    firstEventAt: at('2026-03-01T00:00:00Z'),
    lastEventAt: at('2026-03-02T00:00:00Z'),
    lastBySource: { cloudflare: at('2026-03-02T00:00:00Z') },
    access: { v: 1, verdicts: { gptbot: { verdict: 'blocked', rule: 'specific' } } },
  })).toObject();
  await AiVisitDay.collection.insertOne({
    siteId: bare._id, workspaceId: ws, day: '2026-03-02', date: at('2026-03-02T00:00:00Z'), hits: 40, refs: 0, capped: 0,
    bots: { gptbot: { n: 30, v: 5, u: 25, s2: 30 }, 'retired-bot': { n: 0 }, 'oai-searchbot': { n: 10, s2: 10 } }, assistants: {},
  });

  // A Next.js site (its proxy never sees status codes), tracked since
  // 2026-02-20: inside the 7d previous range (2026-02-17..23), so the
  // previous range is only partly tracked.
  const siteRow = (host, letter, extra) => AiVisitSite.create({
    organizationId: org,
    workspaceId: ws,
    host,
    publicKey: `aiv_pk_${letter.repeat(24)}`,
    secretHash: letter.repeat(64),
    secretSealed: 'sealed',
    ...extra,
  });
  nextSite = (await siteRow('next.example', 'n', {
    firstEventAt: at('2026-02-20T00:00:00Z'),
    lastEventAt: at('2026-03-01T10:00:00Z'),
    lastBySource: { nextjs: at('2026-03-01T10:00:00Z') },
  })).toObject();
  const nday = (d, extra) => ({ siteId: nextSite._id, workspaceId: ws, day: d, date: at(`${d}T00:00:00Z`), hits: 0, refs: 0, capped: 0, bots: {}, assistants: {}, ...extra });
  await AiVisitDay.collection.insertMany([
    nday('2026-02-20', { hits: 2, bots: { 'chatgpt-user': { n: 2, s0: 2 } } }),
    nday('2026-03-01', { hits: 9, bots: { 'chatgpt-user': { n: 5, s0: 5 }, perplexitybot: { n: 4, s0: 4 } } }),
  ]);
  const npage = (d, path, kind, extra) => ({ siteId: nextSite._id, workspaceId: ws, day: d, date: at(`${d}T00:00:00Z`), path, kind, n: 0, b: {}, rn: 0, r: {}, e4: 0, e5: 0, e0: 0, last: null, ...extra });
  await AiVisitPage.collection.insertMany([
    npage('2026-03-01', '/next', 'page', { n: 5, b: { 'chatgpt-user': 5 }, e0: 5, last: at('2026-03-01T10:00:00Z') }),
    npage('2026-03-01', '/docs', 'page', { n: 4, b: { perplexitybot: 4 }, e0: 4, last: at('2026-03-01T09:00:00Z') }),
  ]);

  // A server tracker site with status codes: robots.txt and llms.txt 404s,
  // page errors, a page with unknown statuses and the "(other)" bucket.
  mixSite = (await siteRow('mix.example', 'm', {
    firstEventAt: at('2026-01-01T00:00:00Z'),
    lastEventAt: at('2026-03-02T10:00:00Z'),
    lastBySource: { cloudflare: at('2026-03-02T10:00:00Z') },
  })).toObject();
  await AiVisitDay.collection.insertOne({
    siteId: mixSite._id, workspaceId: ws, day: '2026-03-02', date: at('2026-03-02T00:00:00Z'), hits: 72, refs: 0, capped: 0,
    bots: { gptbot: { n: 72, s0: 10, s2: 17, s4: 45 } }, assistants: {},
  });
  const mpage = (path, kind, extra) => ({ siteId: mixSite._id, workspaceId: ws, day: '2026-03-02', date: at('2026-03-02T00:00:00Z'), path, kind, n: 0, b: {}, rn: 0, r: {}, e4: 0, e5: 0, e0: 0, last: at('2026-03-02T05:00:00Z'), ...extra });
  await AiVisitPage.collection.insertMany([
    mpage('/robots.txt', 'robots', { n: 30, b: { gptbot: 30 }, e4: 30 }),
    mpage('/a', 'page', { n: 20, b: { gptbot: 20 }, e4: 10 }),
    mpage('/b', 'page', { n: 10, b: { gptbot: 10 }, e0: 10 }),
    mpage('/llms.txt', 'llms', { n: 5, b: { gptbot: 5 }, e4: 5 }),
    mpage('(other)', 'other', { n: 7, b: { gptbot: 7 } }),
  ]);
}

before(async () => {
  if (!process.env.MONGO_TEST_URI) {
    const { MongoMemoryServer } = require('mongodb-memory-server');
    ownMongod = await MongoMemoryServer.create({ instance: { args: ['--setParameter', 'indexBuildMinAvailableDiskSpaceMB=0'] } });
    process.env.MONGO_TEST_URI = ownMongod.getUri();
  }
  await connect();
  await Promise.all([AiVisitSite.init(), AiVisitDay.init(), AiVisitPage.init()]);
  await mongoose.connection.db.dropDatabase();
  await Promise.all([AiVisitSite.init(), AiVisitDay.init(), AiVisitPage.init()]);
  await seed();
}, { timeout: 120000 });

after(async () => {
  await disconnect();
  if (ownMongod) await ownMongod.stop();
});

describe('overview', () => {
  test('totals, statuses, purpose and referral series', async () => {
    const o = await query.overview(site, { range: '7d', now: NOW, canManage: true });
    assert.deepEqual(o.site, { id: String(site._id), host: 'example.com' });
    assert.equal(o.range.start, '2026-02-24');
    assert.deepEqual(o.totals, {
      hits: 26, prevHits: 12, live: 5, prevLive: 2, referrals: 4, prevReferrals: 4,
      pages: 2, verified: 19, unverified: 5, errors: 3, capped: 2, prevComparable: true, prevComparableRefs: true,
    });
    assert.deepEqual(o.statuses, { s0: 1, s2: 22, s3: 0, s4: 1, s5: 2 });
    assert.deepEqual(o.series.days, o.range.days);
    assert.deepEqual(o.series.byPurpose, {
      user: [0, 0, 0, 0, 0, 0, 5],
      search: [0, 0, 6, 0, 0, 0, 0],
      agent: [0, 0, 0, 0, 0, 0, 0],
      training: [0, 0, 0, 0, 0, 0, 14],
    });
    assert.deepEqual(o.series.referrals, [0, 0, 1, 0, 0, 0, 3]);
  });

  test('byCompany: top companies plus "other" (unknown bot ids land in other)', async () => {
    const o = await query.overview(site, { range: '7d', now: NOW });
    assert.deepEqual(o.series.byCompany, [
      { id: 'openai', label: 'OpenAI', values: [0, 0, 0, 0, 0, 0, 15] },
      { id: 'perplexity', label: 'Perplexity', values: [0, 0, 6, 0, 0, 0, 0] },
      { id: 'anthropic', label: 'Anthropic', values: [0, 0, 0, 0, 0, 0, 4] },
      { id: 'other', label: 'Other', values: [0, 0, 1, 0, 0, 0, 0] },
    ]);
  });

  test('companies: hits, previous hits, purposes, referrals via the assistant, ratio, bots', async () => {
    const o = await query.overview(site, { range: '7d', now: NOW });
    assert.deepEqual(o.companies.map((c) => c.id), ['openai', 'perplexity', 'anthropic', 'other', 'bytedance']);
    const openai = o.companies[0];
    assert.deepEqual(openai, {
      id: 'openai',
      label: 'OpenAI',
      hits: 15,
      prevHits: 9,
      byPurpose: { user: 5, search: 0, agent: 0, training: 10 },
      referrals: 3,
      ratio: 5,
      verified: 13,
      unverified: 1,
      lastSeen: '2026-03-02',
      bots: [
        { id: 'gptbot', name: 'GPTBot', purpose: 'training', hits: 10, verified: 8, unverified: 1 },
        { id: 'chatgpt-user', name: 'ChatGPT-User', purpose: 'user', hits: 5, verified: 5, unverified: 0 },
      ],
    });
    const perplexity = o.companies[1];
    assert.equal(perplexity.referrals, 1);
    assert.equal(perplexity.ratio, 6);
    const anthropic = o.companies[2];
    assert.equal(anthropic.referrals, 0, 'Claude refers nothing yet: 0, not null');
    assert.equal(anthropic.ratio, null);
    assert.equal(o.companies[3].referrals, null, 'no assistant');
    const bytedance = o.companies[4];
    assert.equal(bytedance.hits, 0);
    assert.equal(bytedance.prevHits, 3);
    assert.equal(bytedance.lastSeen, '2026-02-20');
    assert.equal(bytedance.referrals, null);
    assert.ok(!('_lastWeek' in openai), 'internal fields stripped');
  });

  test('insights: ranked warn > good > info, at most 4, plain copy', async () => {
    const o = await query.overview(site, { range: '7d', now: NOW });
    assert.deepEqual(o.insights.map((i) => [i.id, i.tone]), [
      ['silent-company', 'warn'],
      ['new-company', 'good'],
      ['live-answers', 'good'],
      ['llms-read', 'info'],
    ]);
    assert.match(o.insights[0].title, /ByteDance stopped visiting/);
    assert.match(o.insights[1].title, /Perplexity and Anthropic started visiting/);
    assert.match(o.insights[2].body, /5 times/);
    assert.match(o.insights[2].body, /up from 2/);
    assert.match(o.insights[3].body, /2 times/);
    for (const i of o.insights) {
      assert.ok(!/[–—]/.test(`${i.title} ${i.body}`), 'no en or em dashes');
      assert.ok(!/suparank/i.test(`${i.title} ${i.body}`));
    }
  });

  test('recent events newest first with labels; tracking flags', async () => {
    const o = await query.overview(site, { range: '7d', now: NOW });
    assert.deepEqual(o.recent.map((e) => [e.kind, e.id, e.label]), [
      ['ref', 'chatgpt', 'ChatGPT'],
      ['check', 'check', 'Install check'],
      ['bot', 'gptbot', 'GPTBot'],
    ]);
    const bot = o.recent[2];
    assert.equal(bot.company, 'openai');
    assert.equal(bot.purpose, 'training');
    assert.equal(bot.verified, 'verified');
    assert.equal(bot.status, 200);
    assert.equal(o.recent[0].company, 'openai');
    assert.equal(o.recent[0].status, null);
    assert.deepEqual(o.tracking, {
      firstEventAt: '2026-02-01T00:00:00.000Z',
      lastEventAt: '2026-03-02T09:00:00.000Z',
      tagSeen: true,
      serverSeen: true,
    });
  });

  test('no visitor tag: company referrals null, tag and blocked insights, unverified warning', async () => {
    const manager = await query.overview(bare, { range: '7d', now: NOW, canManage: true });
    assert.equal(manager.totals.referrals, 0);
    assert.ok(manager.companies.every((c) => c.referrals === null && c.ratio === null));
    const ids = manager.insights.map((i) => i.id);
    assert.ok(ids.includes('blocked-visiting'), ids.join());
    assert.ok(ids.includes('possible-fakes'), ids.join());
    assert.ok(ids.includes('no-tag'), ids.join());
    const managerTag = manager.insights.find((i) => i.id === 'no-tag');
    assert.equal(managerTag.tab, 'setup');
    // No beacon yet is no proof the tag is missing (C13, C21).
    assert.equal(managerTag.title, 'No visitors from AI recorded yet');
    assert.match(managerTag.body, /no visitor from AI was recorded yet/);
    assert.match(managerTag.body, /Test the tag in Setup/);
    assert.doesNotMatch(managerTag.body, /Add the visitor tag|not installed/);
    assert.match(manager.insights.find((i) => i.id === 'blocked-visiting').title, /GPTBot is blocked but still visits/);
    const reader = await query.overview(bare, { range: '7d', now: NOW, canManage: false });
    const noTag = reader.insights.find((i) => i.id === 'no-tag');
    assert.equal(noTag.tab, undefined, 'readers have no Setup tab');
    assert.match(noTag.body, /no visitor from AI was recorded yet/);
    assert.doesNotMatch(noTag.body, /Ask an owner or admin|add the visitor tag|Setup/i);
    for (const i of [managerTag, noTag]) assert.ok(!/[–—]/.test(`${i.title} ${i.body}`));
    assert.equal(reader.tracking.tagSeen, false);
    assert.equal(reader.tracking.serverSeen, true);
  });

  test('prevComparable: false when tracking started inside the previous range; no comparisons then (C24)', async () => {
    const o = await query.overview(nextSite, { range: '7d', now: NOW });
    assert.equal(o.totals.prevComparable, false, 'first event 2026-02-20 is after prevStart 2026-02-17');
    assert.equal(o.totals.prevLive, 2, 'the previous numbers are still returned');
    const live = o.insights.find((i) => i.id === 'live-answers');
    assert.ok(live, o.insights.map((i) => i.id).join());
    assert.doesNotMatch(live.body, /up from|down from/);
    assert.equal(o.insights.find((i) => i.id === 'new-company'), undefined, 'Perplexity is not "new": the previous range is partly tracked');
    // The bare site started on 2026-03-01; a site tracked since February 1
    // covers the 7d previous range but not the 28d one.
    assert.equal((await query.overview(bare, { range: '7d', now: NOW })).totals.prevComparable, false);
    assert.equal((await query.overview(site, { range: '28d', now: NOW })).totals.prevComparable, false, '28d prevStart is 2026-01-06');
    assert.equal((await query.overview(mixSite, { range: '7d', now: NOW })).totals.prevComparable, true);
  });

  test('errors: n/a when no bot hit came with a status code (C14)', async () => {
    const o = await query.overview(nextSite, { range: '7d', now: NOW });
    assert.equal(o.totals.hits, 9);
    assert.equal(o.statuses.s0, 9);
    assert.equal(o.totals.errors, null);
    assert.equal(o.insights.find((i) => i.id === 'bot-errors'), undefined);
  });

  test('errors count pages only; the rate uses hits with a known status; a missing llms.txt is not "read" (C14, C25)', async () => {
    const o = await query.overview(mixSite, { range: '7d', now: NOW });
    assert.equal(o.statuses.s4, 45, 'day statuses keep every 4xx');
    assert.equal(o.totals.errors, 10, 'robots.txt and llms.txt 404s are left out');
    const errors = o.insights.find((i) => i.id === 'bot-errors');
    assert.ok(errors, o.insights.map((i) => i.id).join());
    // 10 errors of the 27 hits with a known status on "/a" (20) and
    // "(other)" (7), which list with the pages ("/b" has no status).
    assert.match(errors.body, /^37% of AI bot visits to your pages \(10\) got an error page\./);
    assert.equal(o.insights.find((i) => i.id === 'llms-read'), undefined, 'every llms.txt hit was a 404');
  });

  test('a range with no data is all zeros', async () => {
    const o = await query.overview(site, { range: '7d', now: at('2027-06-01T00:00:00Z') });
    assert.equal(o.totals.hits, 0);
    assert.deepEqual(o.series.byCompany, []);
    assert.deepEqual(o.companies, []);
    assert.equal(o.series.referrals.length, 7);
  });
});

describe('pages', () => {
  const run = (q) => query.pages(site, { range: '7d', ...q }, { now: NOW });

  test('default: every kind, sorted by hits, with per-row bots, companies and purposes', async () => {
    const p = await run({});
    assert.equal(p.total, 4);
    assert.equal(p.truncated, false);
    assert.deepEqual(p.rows.map((r) => r.path), ['/blog/a', '/', '/llms.txt', '/robots.txt']);
    assert.deepEqual(p.rows[0], {
      path: '/blog/a',
      kind: 'page',
      hits: 13,
      byPurpose: { user: 0, search: 6, agent: 0, training: 7 },
      companies: [{ id: 'perplexity', hits: 6 }, { id: 'openai', hits: 5 }, { id: 'anthropic', hits: 2 }],
      bots: [{ id: 'perplexitybot', hits: 6 }, { id: 'gptbot', hits: 5 }, { id: 'claudebot', hits: 2 }],
      referrals: 2,
      errors4xx: 1,
      errors5xx: 2,
      lastAt: '2026-03-02T08:00:00.000Z',
    });
    assert.equal(p.rows[2].kind, 'llms');
    assert.equal(p.rows[3].kind, 'robots');
  });

  test('paging: limit and offset page through total; truncated stays false (C23, C37)', async () => {
    const first = await run({ limit: '2' });
    assert.deepEqual(first.rows.map((r) => r.path), ['/blog/a', '/']);
    assert.equal(first.total, 4);
    assert.equal(first.truncated, false, 'more rows to load is not a cut list');
    const second = await run({ limit: '2', offset: '2' });
    assert.deepEqual(second.rows.map((r) => r.path), ['/llms.txt', '/robots.txt']);
    assert.equal(second.truncated, false);
    assert.deepEqual((await run({ offset: '4' })).rows, []);
  });

  test('truncated is true only when the scan stops at its cap; total is then a floor', async () => {
    const saved = query._limits.pathScanMax;
    query._resetPathCache();
    query._limits.pathScanMax = 2;
    try {
      const p = await run({});
      assert.equal(p.truncated, true);
      assert.equal(p.total, 2);
      assert.deepEqual(p.rows.map((r) => r.path), ['/blog/a', '/'], 'the busiest paths are kept');
      const csv = (await query.pagesCsv(site, { range: '7d' }, { now: NOW })).csv;
      assert.match(csv, /Note,Only the 2 busiest paths of this range were read\. Pick a shorter range to see the others\./);
    } finally {
      query._limits.pathScanMax = saved;
      query._resetPathCache();
    }
    assert.equal((await run({})).truncated, false);
  });

  test('errors are n/a while a purpose or company filter is on; Last visit stays any visit (C8, C12)', async () => {
    const anthropic = await run({ company: 'anthropic' });
    const blog = anthropic.rows.find((r) => r.path === '/blog/a');
    assert.equal(blog.hits, 2);
    assert.equal(blog.errors4xx, null, "GPTBot's 404 is not Anthropic's");
    assert.equal(blog.errors5xx, null);
    assert.equal(blog.lastAt, '2026-03-02T08:00:00.000Z');
    const live = await run({ purpose: 'user' });
    assert.ok(live.rows.every((r) => r.errors4xx === null && r.errors5xx === null));
    // sort=errors under a filter orders like hits.
    assert.deepEqual((await run({ purpose: 'user', sort: 'errors' })).rows.map((r) => r.path), live.rows.map((r) => r.path));
    // Without a filter the page totals stay.
    const all = await run({});
    assert.equal(all.rows.find((r) => r.path === '/blog/a').errors4xx, 1);
    const { csv } = await query.pagesCsv(site, { range: '7d', company: 'anthropic' }, { now: NOW });
    const lines = csv.split('\r\n');
    assert.ok(lines.includes('Note,"With a filter on, errors read n/a and Last visit counts every AI visit."'), csv);
    assert.ok(lines.includes('/blog/a,Page,2,0,0,0,2,0,n/a,n/a,2026-03-02T08:00:00.000Z'), csv);
  });

  test('errors are n/a on a page whose hits all came without a status code (C14)', async () => {
    const p = await query.pages(nextSite, { range: '7d' }, { now: NOW });
    assert.deepEqual(p.rows.map((r) => [r.path, r.errors4xx, r.errors5xx]), [['/next', null, null], ['/docs', null, null]]);
    const m = await query.pages(mixSite, { range: '7d', kind: 'pages' }, { now: NOW });
    assert.deepEqual(m.rows.map((r) => [r.path, r.errors4xx]), [['/a', 10], ['/b', null], ['(other)', 0]]);
    const { csv } = await query.pagesCsv(nextSite, { range: '7d' }, { now: NOW });
    assert.ok(csv.split('\r\n').includes('/next,Page,5,5,0,0,0,0,n/a,n/a,2026-03-01T10:00:00.000Z'), csv);
  });

  test('"(other)" lists with the pages, not with the files (C35)', async () => {
    const pagesOnly = await query.pages(mixSite, { range: '7d', kind: 'pages' }, { now: NOW });
    assert.ok(pagesOnly.rows.some((r) => r.path === '(other)' && r.kind === 'other' && r.hits === 7));
    const files = await query.pages(mixSite, { range: '7d', kind: 'files' }, { now: NOW });
    assert.deepEqual(files.rows.map((r) => r.path), ['/robots.txt', '/llms.txt']);
    const { csv } = await query.pagesCsv(mixSite, { range: '7d', kind: 'pages' }, { now: NOW });
    assert.ok(csv.split('\r\n').includes('(other),Other pages,7,0,0,0,7,0,0,0,2026-03-02T05:00:00.000Z'), csv);
  });

  test('filters: kind, purpose, company, q', async () => {
    assert.deepEqual((await run({ kind: 'pages' })).rows.map((r) => r.path), ['/blog/a', '/']);
    assert.deepEqual((await run({ kind: 'files' })).rows.map((r) => r.path), ['/llms.txt', '/robots.txt']);
    const live = await run({ purpose: 'user' });
    assert.deepEqual(live.rows.map((r) => [r.path, r.hits]), [['/', 3], ['/robots.txt', 2]]);
    assert.deepEqual(live.rows[0].bots, [{ id: 'chatgpt-user', hits: 3 }]);
    assert.deepEqual(live.rows[0].byPurpose, { user: 3, search: 0, agent: 0, training: 0 });
    const anthropic = await run({ company: 'anthropic' });
    assert.deepEqual(anthropic.rows.map((r) => [r.path, r.hits, r.referrals]), [['/blog/a', 2, 0], ['/llms.txt', 2, 0]]);
    const blog = await run({ q: 'BLOG' });
    assert.deepEqual(blog.rows.map((r) => r.path), ['/blog/a']);
    assert.equal((await run({ q: '.*(' })).total, 0, 'regex characters are literals');
  });

  test('sorts: live, referrals, errors, last', async () => {
    assert.deepEqual((await run({ sort: 'live' })).rows.map((r) => r.path), ['/', '/robots.txt', '/blog/a', '/llms.txt']);
    assert.deepEqual((await run({ sort: 'referrals' })).rows.map((r) => r.path), ['/blog/a', '/', '/llms.txt', '/robots.txt']);
    assert.equal((await run({ sort: 'errors' })).rows[0].path, '/blog/a');
    assert.deepEqual((await run({ sort: 'last' })).rows.map((r) => r.path), ['/', '/blog/a', '/llms.txt', '/robots.txt']);
  });

  test('whitelisted query values: anything else is 400', async () => {
    for (const q of [
      { purpose: 'bots' }, { company: 'nope' }, { kind: 'images' }, { sort: 'name' }, { limit: '0' }, { limit: '201' },
      { limit: 'ten' }, { offset: '-1' }, { q: 'x'.repeat(201) }, { purpose: ['user', 'search'] }, { sort: { $ne: 1 } },
      { sort: 'toString' }, { sort: '__proto__' }, { sort: 'constructor' },
    ]) {
      await assert.rejects(run(q), (err) => err.status === 400 && err.code === 'AIV_BAD_QUERY', JSON.stringify(q));
    }
    await assert.rejects(run({ range: '1y' }), (err) => err.code === 'AIV_BAD_RANGE');
    const max = await run({ limit: '200' });
    assert.equal(max.rows.length, 4);
  });

  test('CSV: header block, columns, one row per path, formula-safe', async () => {
    const { filename, csv } = await query.pagesCsv(site, { range: '7d', kind: 'pages' }, { now: NOW });
    assert.equal(filename, 'ai-visits-pages-example.com-7d-2026-03-02.csv');
    const lines = csv.split('\r\n');
    assert.equal(lines[0], 'Website,example.com');
    assert.equal(lines[1], 'Date range (UTC),2026-02-24 to 2026-03-02');
    assert.equal(lines[2], 'Filters,Pages only');
    assert.equal(lines[3], '');
    assert.equal(lines[4], 'Path,Type,AI bot hits,Live answers,AI search,AI agents,Training,Referred visits,4xx errors,5xx errors,Last visit (UTC)');
    assert.equal(lines[5], '/blog/a,Page,13,0,6,0,7,2,1,2,2026-03-02T08:00:00.000Z');
    assert.equal(lines[6], '/,Page,8,3,0,0,5,2,0,0,2026-03-02T09:00:00.000Z');
    assert.equal(lines[7], '');
    assert.equal(lines.length, 8);
    const q = await query.pagesCsv(site, { range: '7d', q: '=HYPERLINK("x")' }, { now: NOW });
    assert.match(q.csv, /Filters,"Path contains ""=HYPERLINK\(""x""\)"""/);
    assert.ok(!/[–—]/.test(csv));
  });
});

describe('referrals', () => {
  test('totals, assistants with their top page, pages, series', async () => {
    const r = await query.referrals(site, { range: '7d', now: NOW });
    assert.deepEqual(r.totals, { visits: 4, prevVisits: 4 });
    assert.deepEqual(r.assistants, [
      { id: 'chatgpt', label: 'ChatGPT', visits: 3, prevVisits: 4, topPage: '/' },
      { id: 'perplexity', label: 'Perplexity', visits: 1, prevVisits: 0, topPage: '/blog/a' },
    ]);
    assert.deepEqual(r.pages, [
      { path: '/', visits: 2, assistants: [{ id: 'chatgpt', visits: 2 }] },
      { path: '/blog/a', visits: 2, assistants: [{ id: 'chatgpt', visits: 1 }, { id: 'perplexity', visits: 1 }] },
    ]);
    assert.deepEqual(r.series.days, r.range.days);
    assert.deepEqual(r.series.byAssistant, [
      { id: 'chatgpt', label: 'ChatGPT', values: [0, 0, 1, 0, 0, 0, 2] },
      { id: 'perplexity', label: 'Perplexity', values: [0, 0, 0, 0, 0, 0, 1] },
    ]);
    assert.equal(r.tagSeen, true);
    assert.equal(r.prevComparable, true, 'no source stamp: the first event (Feb 1) covers the previous range');
    const none = await query.referrals(bare, { range: '7d', now: NOW });
    assert.deepEqual(none.totals, { visits: 0, prevVisits: 0 });
    assert.deepEqual(none.assistants, []);
    assert.equal(none.tagSeen, false);
    assert.equal(none.prevComparable, false);
  });

  test('botHits28d sums every bot over the last 28 days', async () => {
    const hits = await query.botHits28d(site, { now: NOW });
    assert.equal(hits.get('gptbot'), 17 + 100, '2026-02-10 is inside 28 days of 2026-03-02');
    assert.equal(hits.get('bytespider'), 3);
  });
});

// C31: Load more, sort and filter changes and the CSV reuse one scan.
describe('pages scan cache', () => {
  const realAggregate = AiVisitPage.aggregate;
  let scans = 0;
  const saved = { ...query._limits };

  before(() => {
    AiVisitPage.aggregate = function spy(...args) {
      scans += 1;
      return realAggregate.apply(this, args);
    };
  });
  after(() => {
    AiVisitPage.aggregate = realAggregate;
    Object.assign(query._limits, saved);
    query._resetPathCache();
  });

  test('one scan per site and range for paging, sorts, filters and the CSV; shared while in flight', async () => {
    query._resetPathCache();
    scans = 0;
    const run = (q) => query.pages(mixSite, { range: '7d', ...q }, { now: NOW });
    const [a, b] = await Promise.all([run({}), run({ sort: 'last' })]);
    assert.equal(scans, 1, 'concurrent requests share the scan');
    assert.equal(a.total, b.total);
    await run({ limit: '1', offset: '1' });
    await run({ kind: 'files', sort: 'errors' });
    await run({ company: 'openai', q: 'a' });
    await query.pagesCsv(mixSite, { range: '7d' }, { now: NOW });
    assert.equal(scans, 1);
    // Another range or site is another scan.
    await query.pages(mixSite, { range: '28d' }, { now: NOW });
    await query.pages(nextSite, { range: '7d' }, { now: NOW });
    assert.equal(scans, 3);
    assert.deepEqual(query._pathCacheStats(), { entries: 3, rows: 5 + 5 + 2 });
  });

  test('rows written within the 60 s are not seen until the entry expires', async () => {
    query._resetPathCache();
    scans = 0;
    const run = () => query.pages(mixSite, { range: '7d' }, { now: NOW });
    assert.equal((await run()).total, 5);
    const extra = { siteId: mixSite._id, workspaceId: mixSite.workspaceId, day: '2026-03-02', date: at('2026-03-02T00:00:00Z'), path: '/fresh', kind: 'page', n: 3, b: { gptbot: 3 }, rn: 0, r: {}, e4: 0, e5: 0, e0: 0, last: at('2026-03-02T06:00:00Z') };
    await AiVisitPage.collection.insertOne(extra);
    try {
      assert.equal((await run()).total, 5, 'served from the cache');
      query._limits.cacheTtlMs = 0;
      assert.equal((await run()).total, 6, 'an expired entry is scanned again');
      assert.equal(scans, 2);
    } finally {
      query._limits.cacheTtlMs = saved.cacheTtlMs;
      await AiVisitPage.collection.deleteOne({ siteId: mixSite._id, path: '/fresh' });
      query._resetPathCache();
    }
  });

  test('bounded: at most cacheMax entries and cacheRowBudget rows (oldest use dropped first)', async () => {
    query._resetPathCache();
    query._limits.cacheMax = 2;
    try {
      await query.pages(site, { range: '7d' }, { now: NOW });
      await query.pages(nextSite, { range: '7d' }, { now: NOW });
      await query.pages(site, { range: '7d' }, { now: NOW }); // site is now the most recent use
      await query.pages(mixSite, { range: '7d' }, { now: NOW });
      assert.equal(query._pathCacheStats().entries, 2);
      scans = 0;
      await query.pages(site, { range: '7d' }, { now: NOW });
      assert.equal(scans, 0, 'the most recently used entry was kept');
      await query.pages(nextSite, { range: '7d' }, { now: NOW });
      assert.equal(scans, 1, 'the least recently used entry was dropped');
      query._limits.cacheMax = saved.cacheMax;
      query._resetPathCache();
      query._limits.cacheRowBudget = 4;
      await query.pages(mixSite, { range: '7d' }, { now: NOW }); // 5 rows: over the budget alone
      await query.pages(nextSite, { range: '7d' }, { now: NOW }); // 2 rows
      assert.deepEqual(query._pathCacheStats(), { entries: 1, rows: 2 });
    } finally {
      Object.assign(query._limits, saved);
      query._resetPathCache();
    }
  });

  test('a failed scan is not cached', async () => {
    query._resetPathCache();
    AiVisitPage.aggregate = () => { throw Object.assign(new Error('operation exceeded time limit'), { code: 50, codeName: 'MaxTimeMSExpired' }); };
    try {
      await assert.rejects(query.pages(mixSite, { range: '7d' }, { now: NOW }), (err) => err.status === 503 && err.code === 'AIV_BUSY');
      assert.equal(query._pathCacheStats().entries, 0);
    } finally {
      AiVisitPage.aggregate = function spy(...args) {
        scans += 1;
        return realAggregate.apply(this, args);
      };
    }
    assert.equal((await query.pages(mixSite, { range: '7d' }, { now: NOW })).total, 5);
  });
});

// ─── verify2 fixes: per-input comparability, the error count, time limits ──

describe('per input comparisons, the error count and the time limits (C24, C25, C31)', () => {
  // 7d at NOW: Feb 24..Mar 2; the previous range is Feb 17..Feb 23.
  let ws;
  let tagFirst;
  let serverFirst;
  let overflow;
  let letter = 0;

  const mk = async (host, extra) => {
    letter += 1;
    const l = String.fromCharCode(111 + letter); // p, q, r...
    return (await AiVisitSite.create({
      organizationId: new ObjectId(),
      workspaceId: ws,
      host,
      publicKey: `aiv_pk_${l.repeat(24)}`,
      secretHash: l.repeat(64),
      secretSealed: 'sealed',
      ...extra,
    })).toObject();
  };
  const fillDays = async (s, from, through, fn) => {
    const docs = [];
    for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${through}T00:00:00Z`); t += 86400000) {
      const d = new Date(t).toISOString().slice(0, 10);
      const { bots = {}, refs = 0 } = fn(d);
      docs.push({
        siteId: s._id, workspaceId: ws, day: d, date: at(`${d}T00:00:00Z`), capped: 0,
        hits: Object.values(bots).reduce((n, b) => n + b.n, 0), refs, bots, assistants: refs ? { chatgpt: refs } : {},
      });
    }
    await AiVisitDay.collection.insertMany(docs);
  };

  before(async () => {
    ws = new ObjectId();
    // The visitor tag since January; a WordPress plugin only from Feb 25,
    // inside the current range: no server tracker ran in the previous one.
    tagFirst = await mk('tagfirst.example', {
      firstEventAt: at('2026-01-05T00:00:00Z'), lastEventAt: at('2026-03-02T09:00:00Z'),
      lastBySource: { tag: at('2026-03-02T09:00:00Z'), wordpress: at('2026-03-02T09:00:00Z') },
      firstBySource: { tag: at('2026-01-05T00:00:00Z'), wordpress: at('2026-02-25T08:00:00Z') },
    });
    await fillDays(tagFirst, '2026-02-17', '2026-03-02', (d) => ({
      refs: 2,
      bots: d >= '2026-02-25' ? { gptbot: { n: 50, s2: 50 }, claudebot: { n: 20, s2: 20 } } : {},
    }));
    // A Cloudflare Worker since January; the visitor tag only from Feb 20,
    // inside the previous range: 4 tagged days of 7.
    serverFirst = await mk('serverfirst.example', {
      firstEventAt: at('2026-01-05T00:00:00Z'), lastEventAt: at('2026-03-02T09:00:00Z'),
      lastBySource: { tag: at('2026-03-02T09:00:00Z'), cloudflare: at('2026-03-02T09:00:00Z') },
      firstBySource: { tag: at('2026-02-20T08:00:00Z'), cloudflare: at('2026-01-05T00:00:00Z') },
    });
    await fillDays(serverFirst, '2026-02-17', '2026-03-02', (d) => ({
      refs: d >= '2026-02-20' ? 10 : 0,
      bots: { gptbot: { n: 40, s2: 40 } },
    }));
    // Past the daily path cap: "(other)" holds 4xx errors too.
    overflow = await mk('overflow.example', {
      firstEventAt: at('2026-01-01T00:00:00Z'), lastEventAt: at('2026-03-02T10:00:00Z'),
      lastBySource: { cloudflare: at('2026-03-02T10:00:00Z') }, firstBySource: { cloudflare: at('2026-01-01T00:00:00Z') },
    });
    await fillDays(overflow, '2026-03-02', '2026-03-02', () => ({ bots: { gptbot: { n: 92, s2: 32, s4: 60 } } }));
    const opage = (path, kind, extra) => ({
      siteId: overflow._id, workspaceId: ws, day: '2026-03-02', date: at('2026-03-02T00:00:00Z'), path, kind,
      n: 0, b: {}, rn: 0, r: {}, e4: 0, e5: 0, e0: 0, last: at('2026-03-02T05:00:00Z'), ...extra,
    });
    await AiVisitPage.collection.insertMany([
      opage('/robots.txt', 'robots', { n: 30, b: { gptbot: 30 }, e4: 30 }),
      opage('/a', 'page', { n: 20, b: { gptbot: 20 }, e4: 10 }),
      opage('/llms.txt', 'llms', { n: 5, b: { gptbot: 5 }, e4: 5 }),
      opage('/b', 'page', { n: 22, b: { gptbot: 22 } }),
      opage('(other)', 'other', { n: 15, b: { gptbot: 15 }, e4: 15 }),
    ]);
  });

  test('a server tracker added after the visitor tag: its bots are not "new" and their change is not compared', async () => {
    const o = await query.overview(tagFirst, { range: '7d', now: NOW, canManage: true });
    assert.equal(o.totals.prevHits, 0);
    assert.equal(o.totals.prevComparable, false, 'no server tracker ran in the previous range');
    assert.equal(o.totals.prevComparableRefs, true, 'the tag did');
    assert.equal(o.insights.find((i) => i.id === 'new-company'), undefined, 'never "started visiting"');
  });

  test('a visitor tag added after the server tracker: Visitors from AI is not compared (overview and Referrals)', async () => {
    const o = await query.overview(serverFirst, { range: '7d', now: NOW });
    assert.equal(o.totals.referrals, 70);
    assert.equal(o.totals.prevReferrals, 40, 'the numbers are still returned');
    assert.equal(o.totals.prevComparable, true, 'the Worker covered the previous range');
    assert.equal(o.totals.prevComparableRefs, false, 'the tag began inside it');
    const r = await query.referrals(serverFirst, { range: '7d', now: NOW });
    assert.deepEqual(r.totals, { visits: 70, prevVisits: 40 });
    assert.equal(r.prevComparable, false);
    assert.equal((await query.referrals(tagFirst, { range: '7d', now: NOW })).prevComparable, true);
  });

  test('comparability: stamps per input, an install check counts, the first event only without stamps', () => {
    const r = query.rangeInfo('7d', NOW);
    const c = (s) => query.comparability(s, r);
    const none = { wordpress: null, cloudflare: null, nextjs: null, node: null, php: null, api: null, tag: null };
    assert.deepEqual(c({ firstEventAt: at('2026-02-17T23:00:00Z'), firstBySource: none }), { bots: true, refs: true }, 'UTC day on prevStart');
    assert.deepEqual(c({ firstEventAt: at('2026-02-18T00:00:00Z') }), { bots: false, refs: false });
    assert.deepEqual(
      c({ firstEventAt: at('2026-02-21T00:00:00Z'), firstBySource: { ...none, php: at('2026-02-10T00:00:00Z') } }),
      { bots: true, refs: false },
      'a passed install check stamps the server source; the tag never reported'
    );
    assert.deepEqual(c({ firstEventAt: at('2026-01-01T00:00:00Z'), firstBySource: { tag: at('2026-01-01T00:00:00Z') } }), { bots: true, refs: true });
    assert.deepEqual(
      c({ firstEventAt: at('2026-01-01T00:00:00Z'), firstBySource: { cloudflare: at('2026-02-20T00:00:00Z'), node: at('2026-01-10T00:00:00Z'), tag: at('2026-02-18T00:00:00Z') } }),
      { bots: true, refs: false },
      'the earliest server source decides'
    );
    assert.deepEqual(c(null), { bots: false, refs: false });
  });

  test('GET referrals loads the source stamps the flag needs (controller select)', async () => {
    const controller = require('../src/controllers/aiVisitsController');
    const call = async (s) => {
      const res = {
        statusCode: 200, body: null,
        set() { return this; },
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
      };
      await controller.getReferrals({ query: { range: '7d' }, params: { siteId: String(s._id) }, workspace: { _id: ws } }, res);
      return res;
    };
    // The real clock: the tag stamp (Jan 5, 2026) is before any previous range from today on.
    const res = await call(tagFirst);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.prevComparable, true);
  });

  test('the error count is what the default Pages view sorted by errors lists: pages and "(other)" (C25, C35)', async () => {
    query._resetPathCache();
    const o = await query.overview(overflow, { range: '7d', now: NOW });
    const p = await query.pages(overflow, { range: '7d', kind: 'pages', sort: 'errors' }, { now: NOW });
    const listed = p.rows.reduce((n, row) => n + (row.errors4xx || 0) + (row.errors5xx || 0), 0);
    assert.deepEqual(p.rows.map((row) => [row.path, row.errors4xx]), [['(other)', 15], ['/a', 10], ['/b', 0]]);
    assert.equal(o.totals.errors, 25, 'robots.txt and llms.txt 404s stay out; "(other)" counts');
    assert.equal(listed, o.totals.errors);
    assert.equal(o.totals.pages, 2, 'distinct pages stay kind page');
    // 25 errors of the 57 hits with a known status on "/a", "/b" and "(other)".
    assert.match(o.insights.find((i) => i.id === 'bot-errors').body, /^44% of AI bot visits to your pages \(25\) got an error page\./);
  });

  test('the overview facts and the referrals run under the time limit; a timeout answers 503 AIV_BUSY (C31)', async () => {
    const real = AiVisitPage.aggregate;
    const seen = [];
    AiVisitPage.aggregate = function spy(...args) {
      const agg = real.apply(this, args);
      seen.push(agg);
      return agg;
    };
    try {
      query._resetPathCache();
      await query.overview(overflow, { range: '7d', now: NOW });
      await query.referrals(overflow, { range: '7d', now: NOW });
      await query.pages(overflow, { range: '7d' }, { now: NOW });
    } finally {
      AiVisitPage.aggregate = real;
      query._resetPathCache();
    }
    assert.deepEqual(seen.map((agg) => agg.options && agg.options.maxTimeMS), [15000, 15000, 15000]);

    AiVisitPage.aggregate = () => { throw Object.assign(new Error('operation exceeded time limit'), { code: 50, codeName: 'MaxTimeMSExpired' }); };
    let busy = null;
    try {
      for (const run of [() => query.overview(overflow, { range: '7d', now: NOW }), () => query.referrals(overflow, { range: '7d', now: NOW })]) {
        await assert.rejects(run(), (err) => {
          busy = err;
          return err.status === 503 && err.code === 'AIV_BUSY' && /took too long/.test(err.message) && !/[–—]/.test(err.message);
        });
      }
    } finally {
      AiVisitPage.aggregate = real;
    }
    // The controller answers it as is: 503 with the code (never a 500).
    const controller = require('../src/controllers/aiVisitsController');
    const res = {
      statusCode: 200, body: null, headers: {},
      set(k, v) { this.headers[k] = v; return this; },
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
    controller._sendError(res, busy, 'referrals');
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.code, 'AIV_BUSY');
    assert.match(res.body.error, /Try again in a minute/);
  });
});
