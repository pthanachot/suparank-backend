/**
 * Sites / GSC fix pass, round 4, group BE-DOWN.
 *
 *  R4-8: the opportunities GET re-checks recovered rows only when they
 *  recovered in the last 28 days, at most 10 per request (newest first),
 *  2 Google calls at a time. Older recovered rows keep their status until
 *  the fresh striking list shows them on page 2 again (then applied, with
 *  no Google call). A row Google answered this GET is never overridden.
 *
 * Real controller against an in-memory MongoDB, gscService data calls faked
 * (no Google, no network).
 *
 * Run: node --test tests/sitesFixBeDownR4.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const Site = require('../src/models/Site');
const GscConnection = require('../src/models/GscConnection');
const Opportunity = require('../src/models/Opportunity');
const Workspace = require('../src/models/Workspace');
const gscService = require('../src/services/gscService');
const tierService = require('../src/services/tierService');
const aiController = require('../src/controllers/aiController');
const opp = require('../src/controllers/opportunitiesController');

const { ObjectId } = mongoose.Types;
const {
  runLimited, RECOVERED_RECHECK_DAYS, RECOVERED_RECHECK_CAP, RECHECK_CONCURRENCY,
} = opp._internals;

const DAY = 24 * 60 * 60 * 1000;

function res() {
  return {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

const saved = [];
function stub(obj, key, fn) {
  saved.push([obj, key, obj[key]]);
  obj[key] = fn;
}
function restoreStubs() {
  while (saved.length) {
    const [obj, key, orig] = saved.pop();
    obj[key] = orig;
  }
}

before(async () => {
  await connect();
  await Opportunity.init();
}, { timeout: 120000 });

after(async () => {
  restoreStubs();
  await disconnect();
});

let ORG; let WS; let wsDoc;

beforeEach(async () => {
  restoreStubs();
  await clear();
  ORG = new ObjectId();
  WS = new ObjectId();
  wsDoc = { _id: WS, organizationId: ORG };
  await Workspace.collection.insertOne({ _id: WS, workspaceNumber: Math.floor(Math.random() * 1e9), organizationId: ORG, name: 'Acme' });
  await GscConnection.collection.insertOne({ organizationId: ORG, refreshToken: 'enc-token', persistData: true });
  await Site.collection.insertOne({
    _id: new ObjectId(),
    organizationId: ORG,
    workspaceId: WS,
    url: 'https://example.com/',
    gscPropertyId: 'sc-domain:example.com',
    gscPropertyType: 'DOMAIN',
    verified: true,
    locked: false,
    createdAt: new Date(Date.UTC(2026, 0, 1)),
    updatedAt: new Date(),
  });
  stub(tierService, 'getOrgTierConfig', async () => ({ tier: 'standard', config: {} }));
  stub(aiController, 'resyncBriefIfActive', async () => true);
  stub(gscService, 'getDecliningPages', async () => ({ pages: [] }));
  stub(gscService, 'getKeywordPosition', async () => null);
  stub(gscService, 'getStrikingDistance', async () => ({ rows: [], truncated: false }));
  stub(gscService, 'getKeywordStats', async () => ({ position: null, clicks: null, impressions: null }));
});

const strikingRow = (keyword, position = 14) => ({
  keyword, page: 'https://example.com/p', position, impressions: 500, clicks: 3, ctr: 0.6, opportunity: 300, potentialClicks: 22,
});

function row(query, status, recoveredAt = null) {
  return {
    workspaceId: WS, source: 'gsc_striking', query, page: '', status, recoveredAt, metrics: {},
  };
}

describe('R4-8 bounded recovery re-check', () => {
  it('constants match the item: 28 days, 10 per GET, 2 at a time', () => {
    assert.equal(RECOVERED_RECHECK_DAYS, 28);
    assert.equal(RECOVERED_RECHECK_CAP, 10);
    assert.equal(RECHECK_CONCURRENCY, 2);
  });

  it('runLimited runs every item with at most `limit` in flight', async () => {
    let inFlight = 0; let peak = 0; const done = [];
    await runLimited([1, 2, 3, 4, 5], 2, async (n) => {
      inFlight += 1; peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      done.push(n);
      inFlight -= 1;
    });
    assert.deepEqual(done.sort(), [1, 2, 3, 4, 5]);
    assert.equal(peak, 2);
    await runLimited([], 2, async () => { throw new Error('never'); });
  });

  it('asks Google only for applied rows and the 10 newest rows recovered in 28 days, 2 at a time', async () => {
    const now = Date.now();
    const docs = [row('applied a', 'applied'), row('applied b', 'applied')];
    for (let i = 0; i < 14; i += 1) docs.push(row(`recent ${i}`, 'recovered', new Date(now - (i + 1) * DAY)));
    docs.push(row('old 1', 'recovered', new Date(now - 40 * DAY)));
    docs.push(row('old 2', 'recovered', new Date(now - 29 * DAY)));
    docs.push(row('legacy', 'recovered', null));
    await Opportunity.collection.insertMany(docs);

    const asked = [];
    let inFlight = 0; let peak = 0;
    stub(gscService, 'getKeywordPosition', async (o, siteUrl, kw, range, opts) => {
      assert.ok(!opts || !opts.fresh, 'the gscService cache is reused (no fresh flag)');
      inFlight += 1; peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      asked.push(kw);
      inFlight -= 1;
      return kw.startsWith('applied') ? 15 : 6; // nothing changes status
    });

    const r = res();
    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, r);
    assert.equal(r.statusCode, 200);

    const expected = ['applied a', 'applied b'];
    for (let i = 0; i < 10; i += 1) expected.push(`recent ${i}`);
    assert.deepEqual(asked.slice().sort(), expected.sort(), 'newest 10 recent + applied, no old or legacy rows');
    assert.ok(peak <= 2, `at most 2 Google calls at once (saw ${peak})`);
    assert.equal(peak, 2, 'checks overlap (not one after another)');

    // Nothing in the striking list: old rows keep their status.
    for (const q of ['old 1', 'old 2', 'legacy', 'recent 12']) {
      assert.equal((await Opportunity.findOne({ query: q }).lean()).status, 'recovered', q);
    }
  });

  it('an old recovered row the fresh striking list shows on page 2 goes back to applied with no Google call', async () => {
    const now = Date.now();
    await Opportunity.collection.insertMany([
      row('old back', 'recovered', new Date(now - 60 * DAY)),
      row('old stays', 'recovered', new Date(now - 60 * DAY)),
    ]);
    let calls = 0;
    stub(gscService, 'getKeywordPosition', async () => { calls += 1; return 5; });
    stub(gscService, 'getStrikingDistance', async () => ({ rows: [strikingRow('old back', 13.4)], truncated: false }));

    const r = res();
    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, r);
    assert.equal(calls, 0, 'old recovered rows are not re-checked against Google');
    const item = r.body.opportunities.find((o) => o.keyword === 'old back');
    assert.equal(item.status, 'applied', 'never "Recovered" next to a page-2 position');

    const back = await Opportunity.findOne({ query: 'old back' }).lean();
    assert.equal(back.status, 'applied');
    assert.equal(back.recoveredAt, null);
    assert.ok(back.regressedAt instanceof Date);
    assert.equal((await Opportunity.findOne({ query: 'old stays' }).lean()).status, 'recovered');
  });

  it('a recovered row past the cap is also handled by the striking list', async () => {
    const now = Date.now();
    const docs = [];
    for (let i = 0; i < 11; i += 1) docs.push(row(`r${i}`, 'recovered', new Date(now - (i + 1) * DAY)));
    await Opportunity.collection.insertMany(docs);
    const asked = [];
    stub(gscService, 'getKeywordPosition', async (o, s, kw) => { asked.push(kw); return 4; });
    // r10 is the 11th newest: not re-checked, but back on page 2 in the list.
    stub(gscService, 'getStrikingDistance', async () => ({ rows: [strikingRow('r10', 12)], truncated: false }));

    const r = res();
    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, r);
    assert.equal(asked.length, 10);
    assert.ok(!asked.includes('r10'));
    assert.equal((await Opportunity.findOne({ query: 'r10' }).lean()).status, 'applied');
    assert.equal((await Opportunity.findOne({ query: 'r0' }).lean()).status, 'recovered');
  });

  it('a row Google answered this GET keeps the re-check result over the striking list', async () => {
    await Opportunity.collection.insertOne(row('fresh', 'recovered', new Date(Date.now() - 2 * DAY)));
    // Query-level position is page 1; one other page ranks 14 for it.
    stub(gscService, 'getKeywordPosition', async () => 7);
    stub(gscService, 'getStrikingDistance', async () => ({ rows: [strikingRow('fresh', 14)], truncated: false }));

    const r = res();
    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, r);
    assert.equal((await Opportunity.findOne({ query: 'fresh' }).lean()).status, 'recovered');
    assert.equal(r.body.opportunities.find((o) => o.keyword === 'fresh').status, 'recovered');
  });

  it('a re-check that comes back empty lets the striking list decide', async () => {
    await Opportunity.collection.insertOne(row('quiet', 'recovered', new Date(Date.now() - 2 * DAY)));
    stub(gscService, 'getKeywordPosition', async () => null);
    stub(gscService, 'getStrikingDistance', async () => ({ rows: [strikingRow('quiet', 16)], truncated: false }));

    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, res());
    assert.equal((await Opportunity.findOne({ query: 'quiet' }).lean()).status, 'applied');
  });

  it('applied rows still flip to recovered at position 10 or better', async () => {
    await Opportunity.collection.insertOne(row('climb', 'applied'));
    stub(gscService, 'getKeywordPosition', async () => 9.6);
    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, res());
    const doc = await Opportunity.findOne({ query: 'climb' }).lean();
    assert.equal(doc.status, 'recovered');
    assert.ok(doc.recoveredAt instanceof Date);
  });

  it('storage OFF: a stored recovered row on page 2 displays as applied and nothing is written', async () => {
    const stamp = new Date('2026-11-01T00:00:00Z');
    await Opportunity.collection.insertOne({ ...row('off q', 'recovered', stamp), updatedAt: stamp });
    await GscConnection.updateOne({ organizationId: ORG }, { $set: { persistData: false } });
    let calls = 0;
    stub(gscService, 'getKeywordPosition', async () => { calls += 1; return 14; });
    stub(gscService, 'getStrikingDistance', async () => ({ rows: [strikingRow('off q', 14)], truncated: false }));

    const r = res();
    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, r);
    assert.equal(r.body.opportunities[0].status, 'applied');
    assert.equal(r.body.opportunities[0].stored, false);
    assert.equal(calls, 0);
    const doc = await Opportunity.findOne({ query: 'off q' }).lean();
    assert.equal(doc.status, 'recovered', 'no write while OFF');
    assert.equal(doc.updatedAt.getTime(), stamp.getTime());
  });
});
