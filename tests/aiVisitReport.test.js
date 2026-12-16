/**
 * AI Visits in the monthly client report (aiv/SPEC.md D15, lane E):
 * services/aiVisitReportService over a real (in-memory) MongoDB, seeded the
 * way the ingest aggregator writes (raw day and page rollups), then through
 * reportService.generateSnapshot and the public share payload.
 *
 * Pins the honesty rules: no site -> key absent; sites without coverage ->
 * null + reason; partial months labelled by dataFrom/dataThrough; an input
 * never measured reads null, never 0; rows past their TTL never read as
 * zeros; month-over-month only when both months are fully covered.
 *
 * The bot catalog is injected (lane A's module may change), and `now` is
 * fixed, so nothing here depends on the day the suite runs. Indexes are not
 * built (autoIndex off): no TTL monitor can drop the seeded rows.
 *
 * Run: node --test tests/aiVisitReport.test.js
 */
const { describe, it, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

mongoose.set('autoIndex', false);

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const AiVisitSite = require('../src/models/AiVisitSite');
const AiVisitDay = require('../src/models/AiVisitDay');
const AiVisitPage = require('../src/models/AiVisitPage');
const Workspace = require('../src/models/Workspace');
const brandService = require('../src/services/brandService');
const aiVisitReport = require('../src/services/aiVisitReportService');
const reportService = require('../src/services/reportService');

const { ObjectId } = mongoose.Types;

const NOW = new Date('2026-12-16T09:00:00Z');
const ORG = new ObjectId();

const CATALOG = {
  BOTS: [
    { id: 'gptbot', company: 'openai', purpose: 'training' },
    { id: 'oai-searchbot', company: 'openai', purpose: 'search' },
    { id: 'chatgpt-user', company: 'openai', purpose: 'user' },
    { id: 'chatgpt-agent', company: 'openai', purpose: 'agent' },
    { id: 'claudebot', company: 'anthropic', purpose: 'training' },
    { id: 'claude-user', company: 'anthropic', purpose: 'user' },
    { id: 'perplexitybot', company: 'perplexity', purpose: 'search' },
  ],
  COMPANIES: [
    { id: 'openai', label: 'OpenAI' },
    { id: 'anthropic', label: 'Anthropic' },
    { id: 'perplexity', label: 'Perplexity' },
    { id: 'other', label: 'Other' },
  ],
};

const bounds = (period) => reportService.periodBounds(period);
const aggregate = (ws, period, opts = {}) =>
  aiVisitReport.aggregateForReport(ws, period, bounds(period), { now: NOW, catalog: CATALOG, ...opts });

// ─── Seeding (the aggregator's raw rollups) ─────────────────────────

let seq = 0;
const dates = (map) => Object.fromEntries(Object.entries(map).map(([k, v]) => [k, new Date(v)]));

/**
 * sources: lastBySource; firstBy: firstBySource (the aggregator sets it once
 * per source). By default each listed source started at `first` (or at its
 * own last stamp when there is no first event).
 */
async function addSite(workspaceId, host, { first = null, last = null, sources = {}, firstBy = null, lastTestAt = null, pluginAt = null } = {}) {
  seq += 1;
  const firstBySource = firstBy || Object.fromEntries(Object.entries(sources).map(([k, v]) => [k, first || v]));
  return AiVisitSite.create({
    organizationId: ORG,
    workspaceId,
    host,
    publicKey: `aiv_pk_test${seq}`,
    secretHash: `hash${seq}`,
    secretSealed: 'sealed',
    firstEventAt: first ? new Date(first) : null,
    lastEventAt: last ? new Date(last) : null,
    lastBySource: dates(sources),
    firstBySource: dates(firstBySource),
    lastTestAt: lastTestAt ? new Date(lastTestAt) : null,
    ...(pluginAt ? { plugin: { version: '1.0.0', at: new Date(pluginAt) } } : {}),
  });
}

async function addDay(site, day, { bots = {}, refs = 0, capped = 0 } = {}) {
  const hits = Object.values(bots).reduce((s, b) => s + b.n, 0);
  await AiVisitDay.collection.insertOne({
    siteId: site._id,
    workspaceId: site.workspaceId,
    day,
    date: new Date(`${day}T00:00:00Z`),
    hits,
    refs,
    capped,
    bots,
    assistants: refs > 0 ? { chatgpt: refs } : {},
    updatedAt: NOW,
  });
}

/** One day row per day from `from` to `through` (both included). */
async function fillDays(site, from, through, { bots = {}, refs = 0, skip = [] } = {}) {
  const docs = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${through}T00:00:00Z`); t += 24 * 60 * 60 * 1000) {
    const day = new Date(t).toISOString().slice(0, 10);
    if (skip.includes(day)) continue;
    const dayBots = Object.fromEntries(Object.entries(bots).map(([id, n]) => [id, { n }]));
    docs.push({
      siteId: site._id,
      workspaceId: site.workspaceId,
      day,
      date: new Date(`${day}T00:00:00Z`),
      hits: Object.values(bots).reduce((s, n) => s + n, 0),
      refs,
      capped: 0,
      bots: dayBots,
      assistants: refs > 0 ? { chatgpt: refs } : {},
      updatedAt: NOW,
    });
  }
  if (docs.length) await AiVisitDay.collection.insertMany(docs);
}

async function addPage(site, day, path, { b = {}, rn = 0, kind = 'page', e4 = 0, e5 = 0, e0 = 0 } = {}) {
  await AiVisitPage.collection.insertOne({
    siteId: site._id,
    workspaceId: site.workspaceId,
    day,
    date: new Date(`${day}T00:00:00Z`),
    path,
    kind,
    n: Object.values(b).reduce((s, v) => s + v, 0),
    b,
    rn,
    r: rn > 0 ? { chatgpt: rn } : {},
    e4,
    e5,
    e0,
    last: NOW,
  });
}

const SERVER_AND_TAG = { wordpress: '2026-12-02T08:00:00Z', tag: '2026-12-01T10:00:00Z' };

let ownMongod = null;
before(async () => {
  if (!process.env.MONGO_TEST_URI) {
    const { MongoMemoryServer } = require('mongodb-memory-server');
    ownMongod = await MongoMemoryServer.create({ instance: { args: ['--setParameter', 'indexBuildMinAvailableDiskSpaceMB=0'] } });
    process.env.MONGO_TEST_URI = ownMongod.getUri();
  }
  await connect();
}, { timeout: 120000 });

beforeEach(async () => {
  await clear();
});

after(async () => {
  await disconnect();
  if (ownMongod) await ownMongod.stop();
});

// ─── aggregateForReport ─────────────────────────────────────────────

describe('aggregateForReport', () => {
  it('no tracked site: undefined (the snapshot key stays absent)', async () => {
    const other = await addSite(new ObjectId(), 'other.com', { first: '2026-10-01T00:00:00Z', last: '2026-12-01T00:00:00Z' });
    await addDay(other, '2026-11-05', { bots: { gptbot: { n: 9 } } });
    assert.equal(await aggregate(new ObjectId(), '2026-11'), undefined);
  });

  it('a tracked month: the exact bounded section, silent stretches listed as gaps', async () => {
    const ws = new ObjectId();
    const site = await addSite(ws, 'acme.com', { first: '2026-10-10T12:00:00Z', last: '2026-12-02T08:00:00Z', sources: SERVER_AND_TAG });
    await addDay(site, '2026-10-31', { bots: { gptbot: { n: 100 } }, refs: 50 }); // October: out
    await addDay(site, '2026-11-03', { bots: { gptbot: { n: 10 }, 'chatgpt-user': { n: 4, v: 4 }, claudebot: { n: 6 } }, refs: 2 });
    await addDay(site, '2026-11-20', {
      bots: { 'oai-searchbot': { n: 5 }, 'claude-user': { n: 1 }, perplexitybot: { n: 3 }, 'retired-bot': { n: 2 } },
      refs: 3,
    });
    await addDay(site, '2026-12-01', { bots: { gptbot: { n: 100 } } }); // December: out
    // Another workspace's site on the same days never leaks in.
    const foreign = await addSite(new ObjectId(), 'foreign.com', { first: '2026-10-01T00:00:00Z', last: '2026-12-01T00:00:00Z' });
    await addDay(foreign, '2026-11-03', { bots: { gptbot: { n: 500 } }, refs: 40 });
    await addPage(foreign, '2026-11-03', '/foreign', { b: { gptbot: 500 } });

    await addPage(site, '2026-11-03', '/pricing', { b: { gptbot: 3, 'chatgpt-user': 2 }, rn: 1 });
    await addPage(site, '2026-11-20', '/pricing', { b: { 'claude-user': 1 }, rn: 2 });
    await addPage(site, '2026-11-03', '/blog/a', { b: { gptbot: 7, 'chatgpt-user': 2, claudebot: 6 } });
    await addPage(site, '2026-11-20', '/landing', { rn: 2 }); // referrals only
    await addPage(site, '2026-11-03', '/robots.txt', { b: { gptbot: 50 }, kind: 'robots' }); // a file: out
    await addPage(site, '2026-11-20', '(other)', { b: { gptbot: 80 }, kind: 'other' }); // overflow bucket: out
    await addPage(site, '2026-10-31', '/old', { b: { gptbot: 90 } }); // October: out

    const section = await aggregate(ws, '2026-11');

    assert.deepEqual(section, {
      sites: 1,
      hosts: ['acme.com'],
      dataFrom: '2026-11-01',
      dataThrough: '2026-11-30',
      coverage: {
        bots: { from: '2026-11-01', through: '2026-11-30' },
        refs: { from: '2026-11-01', through: '2026-11-30' },
      },
      // No event at all on these days (Nov 1 and 2 are only two in a row).
      gaps: [
        { from: '2026-11-04', through: '2026-11-19', all: true },
        { from: '2026-11-21', through: '2026-11-30', all: true },
      ],
      lowerBound: true,
      cappedEvents: 0,
      crawlerHits: 31,
      answerFetches: 5,
      referralVisits: 5,
      byCompany: [
        { id: 'openai', label: 'OpenAI', hits: 19, answerFetches: 4 },
        { id: 'anthropic', label: 'Anthropic', hits: 7, answerFetches: 1 },
        { id: 'perplexity', label: 'Perplexity', hits: 3, answerFetches: 0 },
        { id: 'other', label: 'Other', hits: 2, answerFetches: 0 },
      ],
      byPurpose: [
        { purpose: 'user', hits: 5 },
        { purpose: 'search', hits: 8 },
        { purpose: 'agent', hits: 0 },
        { purpose: 'training', hits: 16 },
      ],
      topPages: [
        { path: '/blog/a', hits: 15, answerFetches: 2, referrals: 0 },
        { path: '/pricing', hits: 6, answerFetches: 3, referrals: 3 },
        { path: '/landing', hits: 0, answerFetches: 0, referrals: 2 },
      ],
    });
    // Display safe: no ids, keys, IPs or user agents in the section.
    const text = JSON.stringify(section);
    assert.ok(!text.includes(String(site._id)));
    assert.ok(!text.includes('aiv_pk_'));
    // Covered every day: the gaps only stop the AI bot comparison (V3a-1),
    // which the comparePreviousMonth tests pin.
    assert.equal(aiVisitReport.isFullMonth(section, '2026-11'), true);
  });

  it('a partial month is labelled by the days tracking covered', async () => {
    const ws = new ObjectId();
    const site = await addSite(ws, 'acme.com', { first: '2026-11-12T05:00:00Z', last: '2026-11-25T23:59:00Z', sources: { cloudflare: '2026-11-25T23:59:00Z' } });
    await addDay(site, '2026-11-12', { bots: { gptbot: { n: 4 } } });
    const section = await aggregate(ws, '2026-11');
    assert.equal(section.dataFrom, '2026-11-12');
    assert.equal(section.dataThrough, '2026-11-25');
    assert.equal(section.crawlerHits, 4);
    assert.equal(aiVisitReport.isFullMonth(section, '2026-11'), false);

    // The month in progress counts through the last event day.
    await AiVisitSite.updateOne({ _id: site._id }, { $set: { lastEventAt: new Date('2026-12-16T08:00:00Z') } });
    await addDay(site, '2026-12-16', { bots: { gptbot: { n: 2 } } });
    const december = await aggregate(ws, '2026-12');
    assert.equal(december.dataFrom, '2026-12-01');
    assert.equal(december.dataThrough, '2026-12-16');
    assert.equal(december.crawlerHits, 2);
  });

  it('several sites: coverage runs from the earliest start to the latest end, hosts by visits (5 at most)', async () => {
    const ws = new ObjectId();
    const early = await addSite(ws, 'early.com', { first: '2026-10-01T00:00:00Z', last: '2026-11-10T00:00:00Z', sources: { node: '2026-11-10T00:00:00Z' } });
    const late = await addSite(ws, 'late.com', { first: '2026-11-20T00:00:00Z', last: '2026-12-01T00:00:00Z', sources: { php: '2026-12-01T00:00:00Z' } });
    await addSite(ws, 'gone.com', { first: '2026-08-01T00:00:00Z', last: '2026-09-15T00:00:00Z', sources: { api: '2026-09-15T00:00:00Z' } });
    await addDay(early, '2026-11-02', { bots: { gptbot: { n: 3 } } });
    await addDay(late, '2026-11-21', { bots: { gptbot: { n: 8 } } });
    for (const host of ['a.com', 'b.com', 'c.com', 'd.com']) {
      await addSite(ws, host, { first: '2026-11-15T00:00:00Z', last: '2026-11-16T00:00:00Z', sources: { api: '2026-11-16T00:00:00Z' } });
    }
    const section = await aggregate(ws, '2026-11');
    assert.equal(section.dataFrom, '2026-11-01');
    assert.equal(section.dataThrough, '2026-11-30');
    assert.equal(section.sites, 6); // gone.com stopped before November
    assert.deepEqual(section.hosts, ['late.com', 'early.com', 'a.com', 'b.com', 'c.com']);
    assert.equal(section.crawlerHits, 11);
  });

  it('an input never measured reads null, never 0 (D5: tag vs server trackers)', async () => {
    const ws = new ObjectId();
    // Server tracker only: referrals were not measured.
    const server = await addSite(ws, 'server.com', { first: '2026-10-01T00:00:00Z', last: '2026-12-01T00:00:00Z', sources: { cloudflare: '2026-12-01T00:00:00Z' } });
    await addDay(server, '2026-11-04', { bots: { gptbot: { n: 7 } } });
    let section = await aggregate(ws, '2026-11');
    assert.equal(section.crawlerHits, 7);
    assert.equal(section.referralVisits, null);

    // Visitor tag only (a site builder with no server code): bot counts were
    // not measured, the referral count is real (0 here).
    const ws2 = new ObjectId();
    await addSite(ws2, 'builder.com', { first: '2026-10-01T00:00:00Z', last: '2026-12-01T00:00:00Z', sources: { tag: '2026-12-01T00:00:00Z' } });
    section = await aggregate(ws2, '2026-11');
    assert.equal(section.crawlerHits, null);
    assert.equal(section.answerFetches, null);
    assert.deepEqual(section.byCompany, []);
    assert.deepEqual(section.byPurpose, []);
    assert.equal(section.referralVisits, 0);

    // Referrals in the month are measured even when the source stamp is missing.
    const ws3 = new ObjectId();
    const stampless = await addSite(ws3, 'stampless.com', { first: '2026-10-01T00:00:00Z', last: '2026-12-01T00:00:00Z' });
    await addDay(stampless, '2026-11-09', { refs: 4 });
    section = await aggregate(ws3, '2026-11');
    assert.equal(section.referralVisits, 4);
    assert.equal(section.crawlerHits, null);
  });

  it('sites without coverage of the month: null, and the reason says why', async () => {
    const notInstalled = new ObjectId();
    await addSite(notInstalled, 'new.com');
    assert.equal(await aggregate(notInstalled, '2026-11'), null);
    assert.equal(await aiVisitReport.aiVisitsReason(notInstalled, '2026-11', bounds('2026-11')), 'not_installed');

    const stopped = new ObjectId();
    await addSite(stopped, 'stopped.com', { first: '2026-09-01T00:00:00Z', last: '2026-10-20T00:00:00Z' });
    assert.equal(await aggregate(stopped, '2026-11'), null);
    assert.equal(await aiVisitReport.aiVisitsReason(stopped, '2026-11', bounds('2026-11')), 'not_receiving');

    const later = new ObjectId();
    await addSite(later, 'later.com', { first: '2026-12-05T00:00:00Z', last: '2026-12-10T00:00:00Z' });
    assert.equal(await aggregate(later, '2026-11'), null);
    assert.equal(await aiVisitReport.aiVisitsReason(later, '2026-11', bounds('2026-11')), 'no_data');

    // The install check stamps the source, never lastEventAt: a tracker that
    // passed it is measured from that day (0 seen, not n/a), the other
    // input stays n/a.
    const checked = new ObjectId();
    await addSite(checked, 'checked.com', { sources: { wordpress: '2026-11-28T10:00:00Z' } });
    const checkedSection = await aggregate(checked, '2026-11');
    assert.equal(checkedSection.dataFrom, '2026-11-28');
    assert.equal(checkedSection.dataThrough, '2026-11-28');
    assert.equal(checkedSection.crawlerHits, 0);
    assert.equal(checkedSection.referralVisits, null);
    assert.equal(await aggregate(checked, '2026-10'), null);
    assert.equal(await aiVisitReport.aiVisitsReason(checked, '2026-10', bounds('2026-10')), 'no_data');
    // ...and a check long before the month, with nothing since, has stopped.
    assert.equal(await aggregate(checked, '2027-01'), null);
    assert.equal(await aiVisitReport.aiVisitsReason(checked, '2027-01', bounds('2027-01')), 'not_receiving');
  });

  it('a tracker that only sends tests or heartbeats is installed: no_data, never not_installed (C53)', async () => {
    const tested = new ObjectId();
    await addSite(tested, 'cached.com', { lastTestAt: '2026-11-20T10:00:00Z' });
    assert.equal(await aggregate(tested, '2026-11'), null);
    assert.equal(await aiVisitReport.aiVisitsReason(tested, '2026-11', bounds('2026-11')), 'no_data');
    assert.equal(await aiVisitReport.aiVisitsReason(tested, '2027-01', bounds('2027-01')), 'not_receiving');

    const heartbeat = new ObjectId();
    await addSite(heartbeat, 'plugin.com', { pluginAt: '2026-11-29T03:00:00Z' });
    assert.equal(await aiVisitReport.aiVisitsReason(heartbeat, '2026-11', bounds('2026-11')), 'no_data');
    assert.equal(aiVisitReport._missingReason([{ host: 'x.com' }], '2026-11-01'), 'not_installed');
  });

  it('each input has its own coverage: a server tracker added late is not counted as 0 before it (C3)', async () => {
    const ws = new ObjectId();
    // The visitor tag runs since Sep 3; the WordPress plugin arrives Nov 20.
    const site = await addSite(ws, 'acme.com', {
      first: '2026-09-03T00:00:00Z',
      last: '2026-12-02T00:00:00Z',
      sources: { tag: '2026-12-02T00:00:00Z', wordpress: '2026-12-02T00:00:00Z' },
      firstBy: { tag: '2026-09-03T00:00:00Z', wordpress: '2026-11-20T09:00:00Z' },
    });
    await fillDays(site, '2026-10-01', '2026-11-19', { refs: 1 });
    await fillDays(site, '2026-11-20', '2026-11-30', { bots: { gptbot: 100 }, refs: 1 });

    const november = await aggregate(ws, '2026-11');
    assert.equal(november.dataFrom, '2026-11-01');
    assert.equal(november.dataThrough, '2026-11-30');
    assert.deepEqual(november.coverage, {
      bots: { from: '2026-11-20', through: '2026-11-30' },
      refs: { from: '2026-11-01', through: '2026-11-30' },
    });
    assert.equal(november.crawlerHits, 1100);
    assert.equal(november.referralVisits, 30);
    const october = await aggregate(ws, '2026-10');
    assert.equal(october.crawlerHits, null, 'no server tracker in October: n/a, never 0');
    assert.equal(october.referralVisits, 31);

    // Only the referrals compare: the bot counts have no October.
    assert.deepEqual(await aiVisitReport.comparePreviousMonth(ws, november, '2026-11', { now: NOW, catalog: CATALOG }), {
      crawlerHits: null,
      answerFetches: null,
      referralVisits: { current: 30, previous: 31, delta: -1 },
    });
  });

  it('a server tracker removed before the month reads n/a, not 0, while the tag keeps running (C3)', async () => {
    const ws = new ObjectId();
    const site = await addSite(ws, 'acme.com', {
      first: '2026-09-01T00:00:00Z',
      last: '2026-12-02T00:00:00Z',
      sources: { tag: '2026-12-02T00:00:00Z', cloudflare: '2026-10-15T18:00:00Z' },
    });
    await fillDays(site, '2026-10-01', '2026-10-15', { bots: { gptbot: 50 }, refs: 2 });
    await fillDays(site, '2026-10-16', '2026-11-30', { refs: 2 });

    const november = await aggregate(ws, '2026-11');
    assert.equal(november.crawlerHits, null);
    assert.equal(november.answerFetches, null);
    assert.equal(november.coverage.bots, null);
    assert.equal(november.referralVisits, 60);
    const deltas = await aiVisitReport.comparePreviousMonth(ws, november, '2026-11', { now: NOW, catalog: CATALOG });
    assert.equal(deltas.crawlerHits, null, 'no "-750" against October');
    assert.deepEqual(deltas.referralVisits, { current: 60, previous: 62, delta: -2 });
  });

  it('events over the daily cap are reported, and either capped month blocks the comparison (C27)', async () => {
    const ws = new ObjectId();
    const site = await addSite(ws, 'acme.com', { first: '2026-09-20T00:00:00Z', last: '2026-12-02T00:00:00Z', sources: SERVER_AND_TAG });
    await fillDays(site, '2026-10-01', '2026-10-31', { bots: { gptbot: 2 }, refs: 1 });
    await fillDays(site, '2026-11-01', '2026-11-30', { bots: { gptbot: 3 }, refs: 1 });
    await AiVisitDay.collection.updateOne({ siteId: site._id, day: '2026-11-12' }, { $set: { capped: 500 } });
    const november = await aggregate(ws, '2026-11');
    assert.equal(november.cappedEvents, 500);
    assert.equal(await aiVisitReport.comparePreviousMonth(ws, november, '2026-11', { now: NOW, catalog: CATALOG }), null);

    // A cap hit in the previous month blocks it too.
    await AiVisitDay.collection.updateOne({ siteId: site._id, day: '2026-11-12' }, { $set: { capped: 0 } });
    await AiVisitDay.collection.updateOne({ siteId: site._id, day: '2026-10-03' }, { $set: { capped: 40 } });
    const clean = await aggregate(ws, '2026-11');
    assert.equal(clean.cappedEvents, 0);
    assert.equal(await aiVisitReport.comparePreviousMonth(ws, clean, '2026-11', { now: NOW, catalog: CATALOG }), null);
    assert.equal((await aggregate(ws, '2026-10')).cappedEvents, 40);
  });

  it('top pages: error-only paths never reach the report; a row counts the visits AI was served (C30, V3a-3)', async () => {
    const ws = new ObjectId();
    const site = await addSite(ws, 'acme.com', { first: '2026-10-01T00:00:00Z', last: '2026-12-01T00:00:00Z', sources: { wordpress: '2026-12-01T00:00:00Z' } });
    await addDay(site, '2026-11-02', { bots: { gptbot: { n: 95 } } });
    await addPage(site, '2026-11-02', '/Your-agency-is-scamming-you', { b: { gptbot: 50 }, e4: 50 });
    await addPage(site, '2026-11-02', '/gone', { b: { gptbot: 20 }, e4: 15, e5: 5 });
    await addPage(site, '2026-11-02', '/mixed', { b: { gptbot: 12 }, e4: 4 });
    await addPage(site, '2026-11-02', '/next', { b: { gptbot: 3 }, e0: 3 }); // status unknown: served
    await addPage(site, '2026-11-03', '/landing', { rn: 2 }); // people from AI: kept
    const section = await aggregate(ws, '2026-11');
    assert.deepEqual(section.topPages, [
      { path: '/mixed', hits: 8, answerFetches: 0, referrals: 0 },
      { path: '/next', hits: 3, answerFetches: 0, referrals: 0 },
      { path: '/landing', hits: 0, answerFetches: 0, referrals: 2 },
    ]);
  });

  it('top pages: a row never shows more live answers than visits (C30)', async () => {
    const ws = new ObjectId();
    const site = await addSite(ws, 'acme.com', { first: '2026-10-01T00:00:00Z', last: '2026-12-01T00:00:00Z', sources: { wordpress: '2026-12-01T00:00:00Z' } });
    await fillDays(site, '2026-11-02', '2026-11-03', { bots: { gptbot: 5, 'chatgpt-user': 10 } });
    // /pricing answered 404 to ChatGPT-User on Nov 2 (removed), then 200 to GPTBot on Nov 3.
    await addPage(site, '2026-11-02', '/pricing', { b: { 'chatgpt-user': 10 }, e4: 10 });
    await addPage(site, '2026-11-03', '/pricing', { b: { gptbot: 5 } });
    const section = await aggregate(ws, '2026-11');
    // Served visits: 5 (the 10 ChatGPT-User fetches got a 404); live answers are capped there.
    assert.deepEqual(section.topPages, [{ path: '/pricing', hits: 5, answerFetches: 5, referrals: 0 }]);
  });

  it('top pages: a removed URL that bots keep requesting never leads the list (V3a-3)', async () => {
    const ws = new ObjectId();
    const site = await addSite(ws, 'acme.com', { first: '2026-10-01T00:00:00Z', last: '2026-12-01T00:00:00Z', sources: { wordpress: '2026-12-01T00:00:00Z' } });
    await addDay(site, '2026-11-02', { bots: { gptbot: { n: 563 } } });
    // Served 3 times on Nov 1, then removed: 400 more requests got a 404.
    await addPage(site, '2026-11-02', '/spring-sale', { b: { gptbot: 403 }, e4: 400 });
    await addPage(site, '2026-11-02', '/pricing', { b: { gptbot: 100 } });
    await addPage(site, '2026-11-02', '/blog/guide', { b: { gptbot: 60 } });
    const section = await aggregate(ws, '2026-11');
    assert.deepEqual(section.topPages.map((p) => [p.path, p.hits]), [['/pricing', 100], ['/blog/guide', 60], ['/spring-sale', 3]]);
  });

  it('top pages: the same path on two tracked hosts is two rows, each with its host (C29)', async () => {
    const ws = new ObjectId();
    const a = await addSite(ws, 'acme.com', { first: '2026-10-01T00:00:00Z', last: '2026-12-01T00:00:00Z', sources: { wordpress: '2026-12-01T00:00:00Z' } });
    const b = await addSite(ws, 'shop.acme.com', { first: '2026-10-01T00:00:00Z', last: '2026-12-01T00:00:00Z', sources: { cloudflare: '2026-12-01T00:00:00Z' } });
    await addDay(a, '2026-11-02', { bots: { gptbot: { n: 600 } } });
    await addDay(b, '2026-11-02', { bots: { gptbot: { n: 650 } } });
    await addPage(a, '2026-11-02', '/', { b: { gptbot: 600 } });
    await addPage(b, '2026-11-02', '/', { b: { gptbot: 550 } });
    await addPage(b, '2026-11-02', '/pricing', { b: { gptbot: 100 } });
    const section = await aggregate(ws, '2026-11');
    assert.deepEqual(section.topPages, [
      { path: '/', hits: 600, answerFetches: 0, referrals: 0, host: 'acme.com' },
      { path: '/', hits: 550, answerFetches: 0, referrals: 0, host: 'shop.acme.com' },
      { path: '/pricing', hits: 100, answerFetches: 0, referrals: 0, host: 'shop.acme.com' },
    ]);
  });

  it('rows past their TTL never read as zeros: the window starts at the first kept day, top pages drop out', async () => {
    const ws = new ObjectId();
    const site = await addSite(ws, 'acme.com', { first: '2026-01-01T00:00:00Z', last: '2027-12-01T00:00:00Z', sources: { wordpress: '2027-12-01T00:00:00Z' } });
    await addDay(site, '2026-11-03', { bots: { gptbot: { n: 5 } } }); // older than 400 days on Dec 10, 2027
    await addDay(site, '2026-11-20', { bots: { gptbot: { n: 2 } } });
    await addPage(site, '2026-11-20', '/a', { b: { gptbot: 2 } });

    // Day rows kept from Nov 5, 2026 (400 days before Dec 10, 2027): the
    // window starts there.
    const late = await aggregate(ws, '2026-11', { now: new Date('2027-12-10T00:00:00Z') });
    assert.equal(late.dataFrom, '2026-11-05');
    assert.equal(late.crawlerHits, 2);
    assert.deepEqual(late.topPages, []);

    // Page rows kept from Nov 15, 2026 (120 days): a list from part of the
    // month would undercount every page, so none is shown.
    const pagesGone = await aggregate(ws, '2026-11', { now: new Date('2027-03-15T00:00:00Z') });
    assert.equal(pagesGone.dataFrom, '2026-11-01');
    assert.equal(pagesGone.crawlerHits, 7);
    assert.deepEqual(pagesGone.topPages, []);

    // A month wholly past the day TTL: null, never a month of zeros.
    assert.equal(await aggregate(ws, '2026-11', { now: new Date('2028-06-01T00:00:00Z') }), null);
  });

  it('caps the lists: 8 companies, 10 pages, paths display safe and at most 200 chars', async () => {
    const ws = new ObjectId();
    const site = await addSite(ws, 'acme.com', { first: '2026-10-01T00:00:00Z', last: '2026-12-01T00:00:00Z', sources: { wordpress: '2026-12-01T00:00:00Z' } });
    const companies = Array.from({ length: 10 }, (_, i) => `co${i}`);
    const catalog = {
      BOTS: companies.map((c, i) => ({ id: `bot${i}`, company: c, purpose: 'search' })),
      COMPANIES: Object.fromEntries(companies.map((c) => [c, { label: c.toUpperCase() }])), // a map works too
    };
    await addDay(site, '2026-11-02', { bots: Object.fromEntries(companies.map((c, i) => [`bot${i}`, { n: i + 1 }])) });
    for (let i = 0; i < 12; i += 1) await addPage(site, '2026-11-02', `/p${i}`, { b: { bot0: i + 1 } });
    await addPage(site, '2026-11-02', `/${'x'.repeat(300)}?token=secret#frag`, { b: { bot0: 99 } });

    const section = await aggregate(ws, '2026-11', { catalog });
    assert.equal(section.byCompany.length, 8);
    assert.deepEqual(section.byCompany[0], { id: 'co9', label: 'CO9', hits: 10, answerFetches: 0 });
    assert.equal(section.topPages.length, 10);
    const long = section.topPages[0];
    assert.equal(long.hits, 99);
    assert.equal(long.path.length, 200);
    assert.ok(long.path.endsWith('…'));
    assert.ok(!section.topPages.some((p) => /[?#]|secret/.test(p.path)));
  });

  it('without the catalog module every bot reads as its own company, labelled by its id', async () => {
    const ws = new ObjectId();
    const site = await addSite(ws, 'acme.com', { first: '2026-10-01T00:00:00Z', last: '2026-12-01T00:00:00Z', sources: { wordpress: '2026-12-01T00:00:00Z' } });
    await addDay(site, '2026-11-02', { bots: { gptbot: { n: 3 } } });
    const section = await aggregate(ws, '2026-11', { catalog: null, pages: false });
    assert.deepEqual(section.byCompany, [{ id: 'gptbot', label: 'gptbot', hits: 3, answerFetches: 0 }]);
    assert.equal(section.answerFetches, 0);
    assert.deepEqual(section.topPages, []);
  });
});

// ─── comparePreviousMonth ───────────────────────────────────────────

describe('comparePreviousMonth', () => {
  const compare = (ws, section, period) => aiVisitReport.comparePreviousMonth(ws, section, period, { now: NOW, catalog: CATALOG });

  /**
   * Both inputs on every day of October and November: October 31 x (2 + 1)
   * bot hits and 31 referrals, November 30 x (3 + 1) and 60.
   */
  async function twoMonths(ws, host, { first = '2026-09-20T00:00:00Z', octFrom = '2026-10-01', skip = [] } = {}) {
    const site = await addSite(ws, host, { first, last: '2026-12-02T00:00:00Z', sources: SERVER_AND_TAG });
    await fillDays(site, octFrom, '2026-10-31', { bots: { gptbot: 2, 'chatgpt-user': 1 }, refs: 1, skip });
    await fillDays(site, '2026-11-01', '2026-11-30', { bots: { gptbot: 3, 'chatgpt-user': 1 }, refs: 2, skip });
    return site;
  }

  it('the same sites over two whole months: the three counts compare', async () => {
    const ws = new ObjectId();
    await twoMonths(ws, 'acme.com');
    const section = await aggregate(ws, '2026-11');
    assert.deepEqual(await compare(ws, section, '2026-11'), {
      crawlerHits: { current: 120, previous: 93, delta: 27 },
      answerFetches: { current: 30, previous: 31, delta: -1 },
      referralVisits: { current: 60, previous: 31, delta: 29 },
    });
  });

  it('3 or more days in a row with no bot hit are a gap: the bot numbers never compare; with no visitors either, nothing does (C28, V3a-1)', async () => {
    // Paused Nov 10 to 12 (no bot hit and no visitor): the section names the days.
    const ws = new ObjectId();
    await twoMonths(ws, 'acme.com', { skip: ['2026-11-10', '2026-11-11', '2026-11-12'] });
    const section = await aggregate(ws, '2026-11');
    assert.deepEqual(section.gaps, [{ from: '2026-11-10', through: '2026-11-12', all: true }]);
    assert.equal(aiVisitReport.isFullMonth(section, '2026-11'), true, 'the days are covered; the gap stops the comparison');
    assert.equal(section.dataFrom, '2026-11-01', 'the window itself is unchanged');
    assert.equal(await compare(ws, section, '2026-11'), null);

    // Paused Nov 5 to 25 (21 days): the same, however many days are left.
    const paused = new ObjectId();
    const p = await addSite(paused, 'paused.com', { first: '2026-09-01T00:00:00Z', last: '2026-12-02T08:00:00Z', sources: { wordpress: '2026-12-02T08:00:00Z' } });
    await fillDays(p, '2026-10-01', '2026-11-04', { bots: { gptbot: 1000 } });
    await fillDays(p, '2026-11-26', '2026-11-30', { bots: { gptbot: 1000 } });
    const pausedSection = await aggregate(paused, '2026-11');
    assert.deepEqual(pausedSection.gaps, [{ from: '2026-11-05', through: '2026-11-25' }]);
    assert.equal(aiVisitReport.isFullMonth(pausedSection, '2026-11'), true);
    assert.equal(await compare(paused, pausedSection, '2026-11'), null);

    // A gap in the previous month blocks the pair too.
    const ws2 = new ObjectId();
    await twoMonths(ws2, 'acme.com', { skip: ['2026-10-14', '2026-10-15', '2026-10-16'] });
    const clean = await aggregate(ws2, '2026-11');
    assert.deepEqual(clean.gaps, []);
    assert.equal(aiVisitReport.isFullMonth(clean, '2026-11'), true);
    assert.deepEqual((await aggregate(ws2, '2026-10')).gaps, [{ from: '2026-10-14', through: '2026-10-16', all: true }]);
    assert.equal(await compare(ws2, clean, '2026-11'), null);

    // Two sites with a gap between them (one stopped Nov 10, one began Nov 20).
    const ws3 = new ObjectId();
    const early = await addSite(ws3, 'early.com', { first: '2026-09-01T00:00:00Z', last: '2026-11-10T00:00:00Z', sources: { node: '2026-11-10T00:00:00Z' } });
    const late = await addSite(ws3, 'late.com', { first: '2026-11-20T00:00:00Z', last: '2026-12-02T00:00:00Z', sources: { php: '2026-12-02T00:00:00Z' } });
    await fillDays(early, '2026-10-01', '2026-11-10', { bots: { gptbot: 1 } });
    await fillDays(late, '2026-11-20', '2026-11-30', { bots: { gptbot: 1 } });
    const union = await aggregate(ws3, '2026-11');
    assert.equal(aiVisitReport.isFullMonth(union, '2026-11'), true);
    assert.deepEqual(union.gaps, [], 'days outside a site\'s own span are not its gaps');
    assert.equal(await compare(ws3, union, '2026-11'), null);
  });

  it('a gap names its site when the workspace tracks several', async () => {
    const ws = new ObjectId();
    await twoMonths(ws, 'acme.com');
    const shop = await addSite(ws, 'shop.acme.com', { first: '2026-09-20T00:00:00Z', last: '2026-12-02T00:00:00Z', sources: SERVER_AND_TAG });
    await fillDays(shop, '2026-10-01', '2026-11-30', { bots: { gptbot: 1 }, skip: ['2026-11-07', '2026-11-08', '2026-11-09', '2026-11-10'] });
    const section = await aggregate(ws, '2026-11');
    assert.deepEqual(section.gaps, [{ from: '2026-11-07', through: '2026-11-10', host: 'shop.acme.com', all: true }]);
    assert.equal(await compare(ws, section, '2026-11'), null);
  });

  it('a quiet day is a real zero: one day, or two in a row, without an event still compare (C28)', async () => {
    // Referrals on every day but Oct 20 (bots every day): all three compare.
    const ws = new ObjectId();
    const site = await addSite(ws, 'acme.com', { first: '2026-09-20T00:00:00Z', last: '2026-12-02T00:00:00Z', sources: SERVER_AND_TAG });
    await fillDays(site, '2026-10-01', '2026-11-30', { bots: { gptbot: 5, 'chatgpt-user': 1 }, refs: 2, skip: ['2026-10-20'] });
    await addDay(site, '2026-10-20', { bots: { gptbot: { n: 5 }, 'chatgpt-user': { n: 1 } } });
    const deltas = await compare(ws, await aggregate(ws, '2026-11'), '2026-11');
    assert.deepEqual(deltas, {
      crawlerHits: { current: 180, previous: 186, delta: -6 },
      answerFetches: { current: 30, previous: 31, delta: -1 },
      referralVisits: { current: 60, previous: 60, delta: 0 },
    });

    // A small site: AI referrals on every other day only.
    const small = new ObjectId();
    const s = await addSite(small, 'small.com', { first: '2026-09-20T00:00:00Z', last: '2026-12-02T00:00:00Z', sources: SERVER_AND_TAG });
    await fillDays(s, '2026-10-01', '2026-11-30', { bots: { gptbot: 30 } });
    await AiVisitDay.collection.updateMany(
      { siteId: s._id, day: { $in: ['2026-10-02', '2026-10-04', '2026-11-02', '2026-11-04', '2026-11-30'] } },
      { $set: { refs: 1, assistants: { chatgpt: 1 } } }
    );
    const smallDeltas = await compare(small, await aggregate(small, '2026-11'), '2026-11');
    assert.deepEqual(smallDeltas.referralVisits, { current: 3, previous: 2, delta: 1 });

    // A server tracker only, two days in a row with no bot hit (Nov 7 and 8).
    const tiny = new ObjectId();
    const t = await addSite(tiny, 'tiny.com', { first: '2026-09-20T00:00:00Z', last: '2026-12-02T08:00:00Z', sources: { wordpress: '2026-12-02T08:00:00Z' } });
    await fillDays(t, '2026-10-01', '2026-11-30', { bots: { gptbot: 3 }, skip: ['2026-11-07', '2026-11-08'] });
    const tinySection = await aggregate(tiny, '2026-11');
    assert.deepEqual(tinySection.gaps, []);
    assert.equal(aiVisitReport.isFullMonth(tinySection, '2026-11'), true);
    assert.deepEqual((await compare(tiny, tinySection, '2026-11')).crawlerHits, { current: 84, previous: 93, delta: -9 });

    // Referrals but no bot hit for 3 days in a row (Oct 20 to 22): the server
    // tracker was out, so the AI bot numbers do not compare; the visitor
    // numbers still do, the tag kept reporting (V3a-1).
    const refsOnly = new ObjectId();
    const r = await addSite(refsOnly, 'acme.com', { first: '2026-09-20T00:00:00Z', last: '2026-12-02T00:00:00Z', sources: SERVER_AND_TAG });
    await fillDays(r, '2026-10-01', '2026-11-30', { bots: { gptbot: 2 }, refs: 1, skip: ['2026-10-20', '2026-10-21', '2026-10-22'] });
    await fillDays(r, '2026-10-20', '2026-10-22', { refs: 1 });
    const refsDeltas = await compare(refsOnly, await aggregate(refsOnly, '2026-11'), '2026-11');
    assert.equal(refsDeltas.crawlerHits, null);
    assert.equal(refsDeltas.answerFetches, null);
    assert.deepEqual(refsDeltas.referralVisits, { current: 30, previous: 31, delta: -1 });

    // The visitor tag alone: a small site gets an AI referral every 4th day.
    // Quiet days are normal for the tag, so they are never gaps (V3a-2).
    const tagOnly = new ObjectId();
    const tg = await addSite(tagOnly, 'builder.com', { first: '2026-09-20T00:00:00Z', last: '2026-12-02T00:00:00Z', sources: { tag: '2026-12-01T10:00:00Z' } });
    const every4th = { oct: 0, nov: 0 };
    for (let i = 0, t = Date.parse('2026-10-01T00:00:00Z'); t <= Date.parse('2026-11-30T00:00:00Z'); i += 1, t += 24 * 60 * 60 * 1000) {
      if (i % 4 !== 0) continue;
      const day = new Date(t).toISOString().slice(0, 10);
      await addDay(tg, day, { refs: 1 });
      every4th[day.startsWith('2026-10') ? 'oct' : 'nov'] += 1;
    }
    const tagSection = await aggregate(tagOnly, '2026-11');
    assert.deepEqual(tagSection.gaps, []);
    assert.deepEqual((await compare(tagOnly, tagSection, '2026-11')).referralVisits, {
      current: every4th.nov, previous: every4th.oct, delta: every4th.nov - every4th.oct,
    });

    // A healthy server tracker next to that quiet tag-only site: the quiet
    // tag never blocks the bot numbers of the other site (V3a-1).
    const mixed = new ObjectId();
    await twoMonths(mixed, 'acme.com');
    const quiet = await addSite(mixed, 'blog.acme.com', { first: '2026-09-20T00:00:00Z', last: '2026-12-02T00:00:00Z', sources: { tag: '2026-12-01T10:00:00Z' } });
    await addDay(quiet, '2026-10-01', { refs: 1 });
    await addDay(quiet, '2026-11-01', { refs: 1 });
    const mixedSection = await aggregate(mixed, '2026-11');
    assert.deepEqual(mixedSection.gaps, []);
    const mixedDeltas = await compare(mixed, mixedSection, '2026-11');
    assert.deepEqual(mixedDeltas.crawlerHits, { current: 120, previous: 93, delta: 27 });
    assert.ok(mixedDeltas.referralVisits, 'the visitor numbers compare too');
  });

  it('a site added during the month blocks it, though the month reads full (a fake rise)', async () => {
    const ws = new ObjectId();
    await twoMonths(ws, 'acme.com');
    const added = await addSite(ws, 'shop.acme.com', { first: '2026-11-14T00:00:00Z', last: '2026-12-02T00:00:00Z', sources: SERVER_AND_TAG });
    await fillDays(added, '2026-11-14', '2026-11-30', { bots: { gptbot: 400 }, refs: 1 });
    const section = await aggregate(ws, '2026-11');
    assert.equal(aiVisitReport.isFullMonth(section, '2026-11'), true);
    assert.equal(await compare(ws, section, '2026-11'), null);
  });

  it('a site that started on the 1st, or stopped before the month, blocks it too', async () => {
    const ws = new ObjectId();
    await twoMonths(ws, 'acme.com');
    const fresh = await addSite(ws, 'new.acme.com', { first: '2026-11-01T00:00:00Z', last: '2026-12-02T00:00:00Z', sources: SERVER_AND_TAG });
    await fillDays(fresh, '2026-11-01', '2026-11-30', { bots: { gptbot: 1 }, refs: 1 });
    const november = await aggregate(ws, '2026-11');
    assert.equal(aiVisitReport.isFullMonth(november, '2026-11'), true);
    assert.equal(await compare(ws, november, '2026-11'), null);

    const ws2 = new ObjectId();
    await twoMonths(ws2, 'acme.com');
    const stopped = { wordpress: '2026-10-31T23:00:00Z', tag: '2026-10-31T23:00:00Z' };
    const old = await addSite(ws2, 'old.acme.com', { first: '2026-08-01T00:00:00Z', last: '2026-10-31T23:00:00Z', sources: stopped });
    await fillDays(old, '2026-10-01', '2026-10-31', { bots: { gptbot: 1 }, refs: 1 });
    const november2 = await aggregate(ws2, '2026-11');
    assert.equal(aiVisitReport.isFullMonth(november2, '2026-11'), true);
    assert.equal(aiVisitReport.isFullMonth(await aggregate(ws2, '2026-10'), '2026-10'), true);
    assert.equal(await compare(ws2, november2, '2026-11'), null);
  });

  it('a partial previous month, or a partial report month, never compares', async () => {
    const ws = new ObjectId();
    await twoMonths(ws, 'acme.com', { first: '2026-10-05T00:00:00Z', octFrom: '2026-10-05' });
    const section = await aggregate(ws, '2026-11');
    assert.equal(aiVisitReport.isFullMonth(section, '2026-11'), true);
    assert.equal(await compare(ws, section, '2026-11'), null);
    assert.equal(await compare(ws, { ...section, dataThrough: '2026-11-20' }, '2026-11'), null);
    assert.equal(await compare(ws, null, '2026-11'), null);
  });
});

// ─── Pure helpers ───────────────────────────────────────────────────

describe('month over month helpers', () => {
  const full = (period, over = {}) => ({
    dataFrom: `${period}-01`,
    dataThrough: period === '2026-11' ? '2026-11-30' : '2026-10-31',
    crawlerHits: 10,
    answerFetches: 2,
    referralVisits: 1,
    ...over,
  });

  it('isFullMonth needs every day of the month', () => {
    assert.equal(aiVisitReport.isFullMonth(full('2026-11'), '2026-11'), true);
    assert.equal(aiVisitReport.isFullMonth(full('2026-11', { dataFrom: '2026-11-02' }), '2026-11'), false);
    assert.equal(aiVisitReport.isFullMonth(full('2026-11', { dataThrough: '2026-11-29' }), '2026-11'), false);
    // Gaps stop comparisons per input (compareMonths), not the covered month.
    assert.equal(aiVisitReport.isFullMonth(full('2026-11', { gaps: [{ from: '2026-11-03', through: '2026-11-05' }] }), '2026-11'), true);
    assert.equal(aiVisitReport.isFullMonth(full('2026-11', { gaps: [] }), '2026-11'), true);
    assert.equal(aiVisitReport.isFullMonth(null, '2026-11'), false);
    assert.equal(aiVisitReport.isFullMonth(undefined, '2026-11'), false);
  });

  it('compareMonths: full months only; an unmeasured count is null; nothing comparable is null', () => {
    assert.deepEqual(aiVisitReport.compareMonths(full('2026-11', { crawlerHits: 15 }), '2026-11', full('2026-10'), '2026-10'), {
      crawlerHits: { current: 15, previous: 10, delta: 5 },
      answerFetches: { current: 2, previous: 2, delta: 0 },
      referralVisits: { current: 1, previous: 1, delta: 0 },
    });
    assert.equal(aiVisitReport.compareMonths(full('2026-11'), '2026-11', full('2026-10', { dataFrom: '2026-10-04' }), '2026-10'), null);
    assert.equal(aiVisitReport.compareMonths(full('2026-11'), '2026-11', undefined, '2026-10'), null);
    assert.equal(aiVisitReport.compareMonths(full('2026-11', { referralVisits: null }), '2026-11', full('2026-10'), '2026-10').referralVisits, null);
    const none = { crawlerHits: null, answerFetches: null, referralVisits: null };
    assert.equal(aiVisitReport.compareMonths(full('2026-11', none), '2026-11', full('2026-10'), '2026-10'), null);
  });

  it('compareMonths: never across a capped month (C27); each input needs its own full coverage (C3)', () => {
    assert.equal(aiVisitReport.compareMonths(full('2026-11', { cappedEvents: 3 }), '2026-11', full('2026-10'), '2026-10'), null);
    assert.equal(aiVisitReport.compareMonths(full('2026-11'), '2026-11', full('2026-10', { cappedEvents: 1 }), '2026-10'), null);
    const coverage = {
      bots: { from: '2026-11-20', through: '2026-11-30' },
      refs: { from: '2026-11-01', through: '2026-11-30' },
    };
    const out = aiVisitReport.compareMonths(full('2026-11', { coverage }), '2026-11', full('2026-10'), '2026-10');
    assert.equal(out.crawlerHits, null);
    assert.equal(out.answerFetches, null);
    assert.deepEqual(out.referralVisits, { current: 1, previous: 1, delta: 0 });
  });

  it('compareMonths: a bot gap stops only the bot numbers; a whole-site gap stops everything (V3a-1)', () => {
    const botGap = { gaps: [{ from: '2026-11-03', through: '2026-11-05' }] };
    const out = aiVisitReport.compareMonths(full('2026-11', botGap), '2026-11', full('2026-10'), '2026-10');
    assert.equal(out.crawlerHits, null);
    assert.equal(out.answerFetches, null);
    assert.deepEqual(out.referralVisits, { current: 1, previous: 1, delta: 0 });
    // The same in the previous month.
    const prevOut = aiVisitReport.compareMonths(full('2026-11'), '2026-11', full('2026-10', botGap), '2026-10');
    assert.equal(prevOut.crawlerHits, null);
    assert.deepEqual(prevOut.referralVisits, { current: 1, previous: 1, delta: 0 });
    const wholeGap = { gaps: [{ from: '2026-11-03', through: '2026-11-05', all: true }] };
    assert.equal(aiVisitReport.compareMonths(full('2026-11', wholeGap), '2026-11', full('2026-10'), '2026-10'), null);
  });

  it('_retainedFrom is the first whole day a TTL keeps', () => {
    assert.equal(aiVisitReport._retainedFrom(new Date('2027-03-15T00:00:00Z'), 120), '2026-11-15');
    assert.equal(aiVisitReport._retainedFrom(new Date('2027-03-15T06:00:00Z'), 120), '2026-11-16');
  });

  it('_displayPath strips query, fragment and control characters', () => {
    assert.equal(aiVisitReport._displayPath('/a/b?email=x@y.com#top'), '/a/b');
    assert.equal(aiVisitReport._displayPath('/a\u0000b\nc'), '/abc');
    assert.equal(aiVisitReport._displayPath(''), '/');
  });
});

// ─── Through generateSnapshot and the public payload ────────────────

describe('generateSnapshot with AI Visits (real Mongo reads)', () => {
  const realAggregate = aiVisitReport.aggregateForReport;
  const realCompare = aiVisitReport.comparePreviousMonth;
  const realBrand = brandService.getBrandForOrg;
  let wsNumber = 880000;

  beforeEach(() => {
    // Fixed clock and catalog for the service's own reads.
    const fixed = { now: NOW, catalog: CATALOG };
    aiVisitReport.aggregateForReport = (ws, period, b, opts = {}) => realAggregate(ws, period, b, { ...fixed, ...opts });
    aiVisitReport.comparePreviousMonth = (ws, cur, period, opts = {}) => realCompare(ws, cur, period, { ...fixed, ...opts });
    brandService.getBrandForOrg = async () => ({ brand: { productName: 'Acme Insights', isCustom: true } });
  });
  after(() => {
    aiVisitReport.aggregateForReport = realAggregate;
    aiVisitReport.comparePreviousMonth = realCompare;
    brandService.getBrandForOrg = realBrand;
  });

  async function workspace() {
    wsNumber += 1;
    return Workspace.create({ workspaceNumber: wsNumber, userId: new ObjectId(), name: 'Acme', organizationId: null });
  }

  it('no tracked site: no aiVisits key, no AI Visits delta', async () => {
    const ws = await workspace();
    const { data } = await reportService.generateSnapshot(ws._id, '2026-11');
    assert.equal('aiVisits' in data, false);
    assert.equal('aiVisitsReason' in data, false);
    assert.equal(data.sourceErrors, undefined);
  });

  it('two fully covered months: section baked, deltas compared, public payload keeps both', async () => {
    const ws = await workspace();
    const site = await addSite(ws._id, 'acme.com', { first: '2026-09-20T00:00:00Z', last: '2026-12-02T00:00:00Z', sources: SERVER_AND_TAG });
    await fillDays(site, '2026-10-01', '2026-10-31', { bots: { gptbot: 2, 'chatgpt-user': 1 }, refs: 1 });
    await fillDays(site, '2026-11-01', '2026-11-30', { bots: { gptbot: 3, 'chatgpt-user': 1 }, refs: 2 });
    await addPage(site, '2026-11-08', '/pricing', { b: { gptbot: 30, 'chatgpt-user': 2 }, rn: 4 });

    const snapshot = await reportService.generateSnapshot(ws._id, '2026-11');
    const { data } = snapshot;
    assert.equal(data.aiVisits.crawlerHits, 120);
    assert.deepEqual(data.aiVisits.topPages, [{ path: '/pricing', hits: 32, answerFetches: 2, referrals: 4 }]);
    assert.deepEqual(data.deltas.aiVisits, {
      crawlerHits: { current: 120, previous: 93, delta: 27 },
      answerFetches: { current: 30, previous: 31, delta: -1 },
      referralVisits: { current: 60, previous: 31, delta: 29 },
    });
    assert.equal(data.sourceErrors, undefined);

    const { rawToken } = await reportService.createShare(snapshot._id, { ttlDays: 1, internal: true });
    const resolved = await reportService.resolvePublicReport(rawToken);
    assert.deepEqual(resolved.report.aiVisits, data.aiVisits);
    assert.deepEqual(resolved.report.deltas.aiVisits, data.deltas.aiVisits);
  });

  it('a partial previous month: no AI Visits delta (the other deltas stay)', async () => {
    const ws = await workspace();
    const site = await addSite(ws._id, 'acme.com', { first: '2026-10-05T00:00:00Z', last: '2026-12-02T00:00:00Z', sources: SERVER_AND_TAG });
    await fillDays(site, '2026-10-05', '2026-11-30', { bots: { gptbot: 1 } });
    const { data } = await reportService.generateSnapshot(ws._id, '2026-11');
    assert.equal(data.aiVisits.crawlerHits, 30);
    assert.deepEqual(data.aiVisits.gaps, []);
    assert.equal(aiVisitReport.isFullMonth(data.aiVisits, '2026-11'), true);
    assert.equal('aiVisits' in data.deltas, false);
    assert.ok(data.deltas.content, 'the content delta is still baked');
  });

  it('a site never installed: null with the reason, on the public payload too', async () => {
    const ws = await workspace();
    await addSite(ws._id, 'acme.com');
    const snapshot = await reportService.generateSnapshot(ws._id, '2026-11');
    assert.equal(snapshot.data.aiVisits, null);
    assert.equal(snapshot.data.aiVisitsReason, 'not_installed');
    const { rawToken } = await reportService.createShare(snapshot._id, { ttlDays: 1, internal: true });
    const resolved = await reportService.resolvePublicReport(rawToken);
    assert.equal(resolved.report.aiVisits, null);
    assert.equal(resolved.report.aiVisitsReason, 'not_installed');
  });
});
