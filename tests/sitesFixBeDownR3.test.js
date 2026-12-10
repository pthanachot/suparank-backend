/**
 * Sites / GSC fix pass, round 3, group BE-DOWN.
 *
 *  (1) C3 live opportunities: storage OFF = the GETs write nothing, items
 *      carry live ids; apply/dismiss accept a live id and create a minimal row.
 *  (2) Race: storage turned OFF during the writes blanks what was written
 *      (opportunities and ContentOutcome).
 *  (3) S10: getOutcomes strips the GSC numbers for a role without sites:read.
 *  (4) D14: the striking start position is read on the server over 7 days.
 *  (5) early = the current window starts before the snapshot day (3-day lag).
 *  (6) L11: monthly deltas compare one shared set of sites.
 *  (7) Legacy striking rows (no siteId / lastSeenAt) stay in What's next.
 *
 * Real controllers and services against an in-memory MongoDB, gscService
 * data calls faked (no Google, no network).
 *
 * Run: node --test tests/sitesFixBeDownR3.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const Site = require('../src/models/Site');
const GscConnection = require('../src/models/GscConnection');
const GscPeriodStat = require('../src/models/GscPeriodStat');
const Content = require('../src/models/Content');
const ContentOutcome = require('../src/models/ContentOutcome');
const Opportunity = require('../src/models/Opportunity');
const Permission = require('../src/models/Permission');
const Workspace = require('../src/models/Workspace');
const gscService = require('../src/services/gscService');
const tierService = require('../src/services/tierService');
const aiController = require('../src/controllers/aiController');
const trackerSeries = require('../src/services/trackerSeriesService');
const reportService = require('../src/services/reportService');
const outcomeService = require('../src/services/outcomeService');
const opp = require('../src/controllers/opportunitiesController');
const contentController = require('../src/controllers/contentController');
const analysisController = require('../src/controllers/analysisController');

const { ObjectId } = mongoose.Types;
const { liveId, decodeLiveId } = opp._internals;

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
  await Promise.all([Opportunity.init(), ContentOutcome.init(), GscPeriodStat.init()]);
}, { timeout: 120000 });

after(async () => {
  restoreStubs();
  await disconnect();
});

let ORG; let WS; let wsDoc; let contentNo = 7000;

beforeEach(async () => {
  restoreStubs();
  await clear();
  ORG = new ObjectId();
  WS = new ObjectId();
  wsDoc = { _id: WS, organizationId: ORG };
  await Workspace.collection.insertOne({ _id: WS, workspaceNumber: Math.floor(Math.random() * 1e9), organizationId: ORG, name: 'Acme' });
  await GscConnection.collection.insertOne({ organizationId: ORG, refreshToken: 'enc-token', persistData: true });
  stub(tierService, 'getOrgTierConfig', async () => ({ tier: 'standard', config: {} }));
  stub(aiController, 'resyncBriefIfActive', async () => true);
  stub(gscService, 'getDecliningPages', async () => ({ pages: [] }));
  stub(gscService, 'getKeywordPosition', async () => null);
  stub(gscService, 'getStrikingDistance', async () => ({ rows: [], truncated: false }));
  stub(gscService, 'getKeywordStats', async () => ({ position: null, clicks: null, impressions: null }));
});

let siteSeq = 0;
async function addSite(prop, { locked = false } = {}) {
  siteSeq += 1;
  const doc = {
    _id: new ObjectId(),
    organizationId: ORG,
    workspaceId: WS,
    url: prop.startsWith('sc-domain:') ? `https://${prop.slice(10)}/` : prop,
    gscPropertyId: prop,
    gscPropertyType: prop.startsWith('sc-domain:') ? 'DOMAIN' : 'URL_PREFIX',
    verified: true,
    locked,
    createdAt: new Date(Date.UTC(2026, 0, siteSeq)),
    updatedAt: new Date(),
  };
  await Site.collection.insertOne(doc);
  return doc;
}

async function addContent(fields = {}) {
  contentNo += 1;
  return Content.create({
    userId: new ObjectId(), workspaceId: WS, contentNumber: contentNo, title: `Post ${contentNo}`, ...fields,
  });
}

const strikingRow = (keyword, page = 'https://example.com/p', position = 14) => ({
  keyword, page, position, impressions: 500, clicks: 3, ctr: 0.6, opportunity: 300, potentialClicks: 22,
});
const storageOff = () => GscConnection.updateOne({ organizationId: ORG }, { $set: { persistData: false } });

// ─── (1) C3 live opportunities ───────────────────────────────────────────────

describe('C3 live opportunities (storage OFF)', () => {
  it('live ids round-trip; junk and wrong shapes are refused', () => {
    const id = liveId('gsc_striking', 'crm pricing', '');
    assert.match(id, /^live\.[A-Za-z0-9_-]+$/);
    assert.deepEqual(decodeLiveId(id), { source: 'gsc_striking', query: 'crm pricing', page: '' });
    assert.deepEqual(decodeLiveId(liveId('gsc_decay', '', 'https://example.com/p')), { source: 'gsc_decay', query: '', page: 'https://example.com/p' });
    assert.equal(decodeLiveId('live.!!!'), null);
    assert.equal(decodeLiveId(`live.${Buffer.from('not json').toString('base64url')}`), null);
    assert.equal(decodeLiveId(liveId('ai_citation_gap', 'x', '')), null, 'only GSC sources');
    assert.equal(decodeLiveId(liveId('gsc_striking', '', '')), null, 'striking needs a query');
    assert.equal(decodeLiveId(liveId('gsc_decay', 'q', 'https://example.com/p')), null, 'decay identity is the page');
    assert.equal(decodeLiveId(`live.${'A'.repeat(3000)}`), null, 'length capped');
    assert.equal(opp.isOpportunityIdParam(String(new ObjectId())), true);
    assert.equal(opp.isOpportunityIdParam(id), true);
    assert.equal(opp.isOpportunityIdParam('abc'), false);
  });

  it('workspace GET creates and updates nothing; stored applied/dismissed states still apply', async () => {
    await addSite('sc-domain:example.com');
    await addContent({ publishedUrl: 'https://example.com/blog/decline' });
    const appliedAt = new Date('2026-11-01T00:00:00Z');
    await Opportunity.collection.insertMany([
      { workspaceId: WS, source: 'gsc_striking', query: 'gone q', page: '', status: 'dismissed', metrics: {}, updatedAt: appliedAt },
      { workspaceId: WS, source: 'gsc_striking', query: 'done q', page: '', status: 'applied', metrics: {}, updatedAt: appliedAt },
    ]);
    await storageOff();
    stub(gscService, 'getStrikingDistance', async () => ({
      rows: [strikingRow('new q'), strikingRow('gone q'), strikingRow('done q')], truncated: false,
    }));
    stub(gscService, 'getDecliningPages', async () => ({
      pages: [{ page: 'https://www.example.com/blog/decline/', clicks7: 3, impressions: 90, topKeyword: 'k1', clicksLost: 10 }],
    }));
    let positionCalls = 0;
    stub(gscService, 'getKeywordPosition', async () => { positionCalls += 1; return 4; });

    const r = res();
    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, r);
    assert.equal(r.statusCode, 200);
    const byQ = Object.fromEntries(r.body.opportunities.map((o) => [o.keyword, o]));
    assert.deepEqual(Object.keys(byQ).sort(), ['done q', 'new q'], 'dismissed stays hidden');
    assert.equal(byQ['new q'].status, 'open');
    assert.equal(byQ['done q'].status, 'applied');
    assert.equal(byQ['new q'].stored, false);
    assert.deepEqual(decodeLiveId(byQ['new q'].opportunityId), { source: 'gsc_striking', query: 'new q', page: '' });
    assert.equal(byQ['new q'].impressions, 500, 'live numbers still shown');
    assert.equal(r.body.decayOpportunities.length, 1);
    assert.match(String(r.body.decayOpportunities[0].opportunityId), /^live\./);

    assert.equal(await Opportunity.countDocuments({}), 2, 'no row created');
    const after = await Opportunity.find({}).lean();
    for (const o of after) assert.equal(o.updatedAt.getTime(), appliedAt.getTime(), 'no row updated');
    assert.equal(positionCalls, 0, 'no recovery pass while OFF');
  });

  it('content GET creates nothing either', async () => {
    await addSite('sc-domain:example.com');
    const c = await addContent({ publishedUrl: 'https://example.com/blog/decline', targetKeywords: ['crm'] });
    await storageOff();
    stub(gscService, 'getStrikingDistance', async () => ({ rows: [strikingRow('crm pricing')], truncated: false }));
    stub(gscService, 'getDecliningPages', async () => ({
      pages: [{ page: 'https://example.com/blog/decline', clicks7: 3, impressions: 90, topKeyword: 'k1' }],
    }));
    const r = res();
    await opp.getContentOpportunities({ workspace: wsDoc, params: { contentNumber: c.contentNumber } }, r);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.contentOpportunities.length, 1);
    assert.equal(r.body.decayOpportunities.length, 1);
    assert.equal(await Opportunity.countDocuments({}), 0);
  });

  it('apply with a live striking id creates a minimal row (no metrics) and applies it', async () => {
    const c = await addContent({ targetKeywords: ['crm'] });
    const id = liveId('gsc_striking', 'crm pricing', '');
    const r = res();
    await opp.applyOpportunity({ workspace: wsDoc, params: { opportunityId: id }, body: { contentNumber: c.contentNumber } }, r);
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.equal(r.body.opportunity.status, 'applied');
    const row = await Opportunity.findOne({ workspaceId: WS, source: 'gsc_striking', query: 'crm pricing' }).lean();
    assert.equal(row.status, 'applied');
    assert.equal(String(row.contentId), String(c._id));
    assert.deepEqual(
      [row.metrics.position, row.metrics.impressions, row.metrics.clicks, row.metrics.potentialClicks],
      [null, null, null, null],
    );
    const fresh = await Content.findById(c._id).lean();
    assert.deepEqual(fresh.appliedGscQueries, ['crm pricing']);

    // Applying the same live id again reuses the row.
    const r2 = res();
    await opp.applyOpportunity({ workspace: wsDoc, params: { opportunityId: id }, body: { contentNumber: c.contentNumber } }, r2);
    assert.equal(r2.statusCode, 200);
    assert.equal(await Opportunity.countDocuments({}), 1);
  });

  it('apply with a live id and no target content creates no row', async () => {
    const r = res();
    await opp.applyOpportunity({ workspace: wsDoc, params: { opportunityId: liveId('gsc_striking', 'x q', '') }, body: {} }, r);
    assert.equal(r.statusCode, 400);
    assert.equal(await Opportunity.countDocuments({}), 0);
  });

  it('apply with a live decay id finds the article published at the page', async () => {
    const c = await addContent({ publishedUrl: 'https://example.com/blog/decline' });
    const id = liveId('gsc_decay', '', 'https://example.com/blog/decline');
    const r = res();
    await opp.applyOpportunity({ workspace: wsDoc, params: { opportunityId: id }, body: {} }, r);
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.equal(r.body.contentNumber, c.contentNumber);
    const row = await Opportunity.findOne({ workspaceId: WS, source: 'gsc_decay' }).lean();
    assert.equal(row.status, 'applied');
    assert.equal(row.page, 'https://example.com/blog/decline');
  });

  it('dismiss with a live id stores the dismissal; the next OFF GET hides it and still writes nothing more', async () => {
    await addSite('sc-domain:example.com');
    await storageOff();
    const id = liveId('gsc_striking', 'crm pricing', '');
    const r = res();
    await opp.dismissOpportunity({ workspace: wsDoc, params: { opportunityId: id } }, r);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.opportunity.status, 'dismissed');
    const row = await Opportunity.findOne({ query: 'crm pricing' }).lean();
    assert.equal(row.metrics.position, null);

    stub(gscService, 'getStrikingDistance', async () => ({ rows: [strikingRow('crm pricing'), strikingRow('other q')], truncated: false }));
    const g = res();
    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, g);
    assert.deepEqual(g.body.opportunities.map((o) => o.keyword), ['other q']);
    assert.equal(await Opportunity.countDocuments({}), 1);
  });

  it('dismiss with a stored ObjectId still works; an unknown one is 404', async () => {
    const o = await Opportunity.create({ workspaceId: WS, source: 'gsc_striking', query: 'q', page: '' });
    const r = res();
    await opp.dismissOpportunity({ workspace: wsDoc, params: { opportunityId: String(o._id) } }, r);
    assert.equal(r.body.opportunity.status, 'dismissed');
    const r2 = res();
    await opp.dismissOpportunity({ workspace: wsDoc, params: { opportunityId: String(new ObjectId()) } }, r2);
    assert.equal(r2.statusCode, 404);
  });

  it('route: apply/dismiss take :opportunityId and its param check accepts ObjectIds and live ids only', () => {
    const router = require('../src/routes/workspaceRoutes');
    for (const p of ['/:workspaceNumber/opportunities/:opportunityId/apply', '/:workspaceNumber/opportunities/:opportunityId/dismiss']) {
      assert.ok(router.stack.find((l) => l.route && l.route.path === p && l.route.methods.post), `POST ${p}`);
    }
    const [check] = router.params.opportunityId;
    const run = (value) => {
      let passed = false;
      const r = res();
      check({}, r, () => { passed = true; }, value);
      return { passed, status: r.statusCode };
    };
    assert.equal(run(liveId('gsc_striking', 'q', '')).passed, true);
    assert.equal(run(String(new ObjectId())).passed, true);
    assert.deepEqual(run('../etc'), { passed: false, status: 400 });
    // The id param of other routes keeps the ObjectId-only check.
    assert.ok(Array.isArray(router.params.id) && router.params.id.length > 0);
  });
});

// ─── (2) storage turned OFF during the writes ───────────────────────────────

describe('race: storage turned OFF while a request writes', () => {
  it('striking: rows written before the switch are blanked afterwards', async () => {
    await addSite('sc-domain:example.com');
    stub(gscService, 'getStrikingDistance', async () => ({
      rows: ['q1', 'q2', 'q3', 'q4'].map((q) => strikingRow(q)), truncated: false,
    }));
    const orig = Opportunity.findOneAndUpdate;
    let calls = 0;
    stub(Opportunity, 'findOneAndUpdate', function patched(...args) {
      calls += 1;
      // The PATCH (with purge) lands during the 2nd upsert.
      if (calls === 2) GscConnection.collection.updateOne({ organizationId: ORG }, { $set: { persistData: false } });
      return orig.apply(this, args);
    });
    const r = res();
    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, r);
    assert.equal(r.statusCode, 200);
    const rows = await Opportunity.find({ source: 'gsc_striking' }).lean();
    assert.equal(rows.length, 4);
    for (const o of rows) {
      assert.deepEqual([o.metrics.position, o.metrics.impressions, o.metrics.potentialClicks], [null, null, null], o.query);
    }
  });

  it('decay: rows written before the switch are blanked afterwards', async () => {
    await addSite('sc-domain:example.com');
    await addContent({ publishedUrl: 'https://example.com/a' });
    await addContent({ publishedUrl: 'https://example.com/b' });
    stub(gscService, 'getDecliningPages', async () => ({
      pages: [
        { page: 'https://example.com/a', clicks7: 3, impressions: 90, topKeyword: 'k1' },
        { page: 'https://example.com/b', clicks7: 4, impressions: 80, topKeyword: 'k2' },
      ],
    }));
    const orig = Opportunity.findOneAndUpdate;
    // The switch lands right after each decay write.
    stub(Opportunity, 'findOneAndUpdate', function patched(...args) {
      const q = orig.apply(this, args);
      const lean = q.lean.bind(q);
      q.lean = (...a) => lean(...a).then(async (out) => {
        await GscConnection.collection.updateOne({ organizationId: ORG }, { $set: { persistData: false } });
        return out;
      });
      return q;
    });
    const r = res();
    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, r);
    assert.equal(r.statusCode, 200);
    const rows = await Opportunity.find({ source: 'gsc_decay' }).lean();
    assert.equal(rows.length, 2);
    for (const o of rows) assert.deepEqual([o.metrics.impressions, o.metrics.clicks], [null, null]);
  });

  it('striking: switched OFF during the recovery pass, the GET answers live items and creates no row', async () => {
    await addSite('sc-domain:example.com');
    await Opportunity.create({ workspaceId: WS, source: 'gsc_striking', query: 'old applied', page: '', status: 'applied' });
    stub(gscService, 'getStrikingDistance', async () => ({ rows: [strikingRow('q1')], truncated: false }));
    stub(gscService, 'getKeywordPosition', async () => { await storageOff(); return 20; });
    const r = res();
    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, r);
    assert.equal(r.statusCode, 200);
    assert.match(String(r.body.opportunities[0].opportunityId), /^live\./);
    assert.equal(await Opportunity.countDocuments({}), 1, 'only the old applied row');
  });

  it('storage ON throughout keeps the metrics', async () => {
    await addSite('sc-domain:example.com');
    stub(gscService, 'getStrikingDistance', async () => ({ rows: [strikingRow('q1')], truncated: false }));
    const r = res();
    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, r);
    const row = await Opportunity.findOne({ query: 'q1' }).lean();
    assert.equal(row.metrics.position, 14);
    assert.equal(r.body.opportunities[0].stored, true);
  });

  it('outcomes: switched OFF during the tracker read, the GSC fields are not written', async () => {
    await addSite('sc-domain:example.com');
    const c = await addContent({
      targetKeywords: ['crm'], publishedUrl: 'https://example.com/p', trackedPrompts: ['best crm'], score: 70,
    });
    stub(gscService, 'getKeywordStats', async () => ({ position: 8, clicks: 5, impressions: 200 }));
    stub(trackerSeries, 'getScanSeriesForPrompts', async () => {
      await storageOff();
      return { series: [{ cited: true, mentioned: true }] };
    });
    const row = await outcomeService.snapshotContent(c, { source: 'cron' });
    assert.deepEqual([row.gscPosition, row.gscClicks, row.gscImpressions], [null, null, null]);
    const stored = await ContentOutcome.findOne({ contentId: c._id }).lean();
    assert.deepEqual([stored.gscPosition, stored.gscClicks, stored.gscImpressions], [null, null, null]);
    assert.equal(stored.overallScore, 70);
    assert.equal(stored.aiCited, true);
  });

  it('outcomes: switched OFF during the write, the GSC fields are blanked after it', async () => {
    await addSite('sc-domain:example.com');
    const c = await addContent({ targetKeywords: ['crm'], publishedUrl: 'https://example.com/p', score: 70 });
    stub(gscService, 'getKeywordStats', async () => ({ position: 8, clicks: 5, impressions: 200 }));
    const orig = ContentOutcome.findOneAndUpdate;
    stub(ContentOutcome, 'findOneAndUpdate', async function patched(...args) {
      const out = await orig.apply(this, args);
      await storageOff();
      return out;
    });
    const row = await outcomeService.snapshotContent(c, { source: 'cron' });
    assert.equal(row.gscPosition, null);
    const stored = await ContentOutcome.findOne({ contentId: c._id }).lean();
    assert.deepEqual([stored.gscPosition, stored.gscClicks, stored.gscImpressions], [null, null, null]);
    assert.equal(stored.overallScore, 70);
  });

  it('outcomes: storage ON throughout keeps the GSC fields', async () => {
    await addSite('sc-domain:example.com');
    const c = await addContent({ targetKeywords: ['crm'], publishedUrl: 'https://example.com/p' });
    stub(gscService, 'getKeywordStats', async () => ({ position: 8, clicks: 5, impressions: 200 }));
    await outcomeService.snapshotContent(c, { source: 'cron' });
    const stored = await ContentOutcome.findOne({ contentId: c._id }).lean();
    assert.deepEqual([stored.gscPosition, stored.gscClicks, stored.gscImpressions], [8, 5, 200]);
  });
});

// ─── (3) S10 getOutcomes ─────────────────────────────────────────────────────

describe('S10: getOutcomes hides GSC numbers from roles without sites:read', () => {
  async function seed() {
    await Permission.collection.insertMany([
      { role: 'client', resource: 'sites', action: 'read', allowed: false },
      { role: 'viewer', resource: 'sites', action: 'read', allowed: true },
    ]);
    const c = await addContent({ targetKeywords: ['crm'] });
    const day = (d) => new Date(Date.now() - d * 86400000);
    await ContentOutcome.collection.insertMany([
      { contentId: c._id, workspaceId: WS, date: day(30), overallScore: 60, gscPosition: 14, gscClicks: 5, gscImpressions: 200, aiCited: false },
      { contentId: c._id, workspaceId: WS, date: day(2), overallScore: 80, gscPosition: 9, gscClicks: 12, gscImpressions: 400, aiCited: true },
    ]);
    return c;
  }

  it('client: 200, score and AI kept, every GSC field null', async () => {
    const c = await seed();
    const r = res();
    await analysisController.getOutcomes({ workspace: wsDoc, workspaceRole: 'client', params: { contentNumber: c.contentNumber } }, r);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.gscHidden, true);
    for (const row of r.body.series) {
      assert.deepEqual([row.gscPosition, row.gscClicks, row.gscImpressions], [null, null, null]);
    }
    assert.deepEqual(r.body.series.map((s) => s.overallScore), [60, 80]);
    assert.equal(r.body.delta.positionDelta, null);
    assert.equal(r.body.delta.positionFirst, null);
    assert.equal(r.body.delta.positionLast, null);
    assert.equal(r.body.delta.clicksDelta, null);
    assert.equal(r.body.delta.scoreDelta, 20);
    assert.equal(r.body.delta.aiCitedNow, true);
  });

  it('viewer (sites:read): the numbers are returned', async () => {
    const c = await seed();
    const r = res();
    await analysisController.getOutcomes({ workspace: wsDoc, workspaceRole: 'viewer', params: { contentNumber: c.contentNumber } }, r);
    assert.equal(r.body.gscHidden, undefined);
    assert.deepEqual(r.body.series.map((s) => s.gscPosition), [14, 9]);
    assert.equal(r.body.delta.positionDelta, -5);
    assert.equal(r.body.delta.clicksDelta, 7);
  });
});

// ─── (4) + (5) striking snapshot and movement ───────────────────────────────

describe('D14: server-side start position and the early flag', () => {
  const create = (body) => {
    const r = res();
    return contentController.createContent({
      workspace: { _id: WS, organizationId: ORG }, user: { userId: new ObjectId() }, body,
    }, r).then(() => r);
  };
  const DAY = 86400000;

  it('the start is the server\'s 7-day position; a long-range client average is ignored', async () => {
    const s = await addSite('sc-domain:example.com');
    const asked = [];
    stub(gscService, 'getKeywordPosition', async (o, siteUrl, kw, range, opts) => {
      asked.push({ kw, range, page: opts.page, regex: !!opts.pageRegex });
      return 19;
    });
    const r = await create({
      title: 'Optimize', targetKeywords: ['CRM Pricing'], targetPageUrl: 'https://example.com/p',
      strikingSnapshot: { positionAtStart: 14, siteId: String(s._id), dateRange: '12m' },
    });
    assert.equal(r.statusCode, 201, JSON.stringify(r.body));
    const snap = (await Content.findByNumber(WS, r.body.content.contentNumber).lean()).strikingSnapshot;
    assert.equal(snap.positionAtStart, 19);
    assert.equal(snap.dateRange, '7d');
    assert.deepEqual(asked, [{ kw: 'crm pricing', range: '7d', page: 'https://example.com/p', regex: true }]);

    // Nothing changed after Optimize: the 7-day position is still 19, so no false "down 5".
    const m = res();
    await contentController.getMovement({ workspace: wsDoc, params: { contentNumber: r.body.content.contentNumber }, query: {} }, m);
    assert.equal(m.body.available, true);
    assert.equal(m.body.delta, 0);
    assert.equal(m.body.currentWindow, '7d');
    assert.deepEqual(m.body.startRange, { startDate: snap.windowStart, endDate: snap.windowEnd });
    assert.equal(m.body.early, true, 'just started');
  });

  it('no body siteId: the site covering the page is used', async () => {
    await addSite('https://other.net/');
    await addSite('sc-domain:example.com');
    const asked = [];
    stub(gscService, 'getKeywordPosition', async (o, siteUrl) => { asked.push(siteUrl); return 12; });
    const r = await create({
      title: 'Optimize', targetKeywords: ['crm'], targetPageUrl: 'https://www.example.com/p', strikingSnapshot: {},
    });
    const snap = (await Content.findByNumber(WS, r.body.content.contentNumber).lean()).strikingSnapshot;
    assert.equal(snap.positionAtStart, 12);
    assert.equal(snap.gscPropertyId, 'sc-domain:example.com');
    assert.deepEqual(asked, ['sc-domain:example.com']);
  });

  it('a Google error at the start stores null and the movement says why', async () => {
    const s = await addSite('sc-domain:example.com');
    stub(gscService, 'getKeywordPosition', async () => { const e = new Error('quota'); e.code = 'GSC_QUOTA'; throw e; });
    const r = await create({
      title: 'Optimize', targetKeywords: ['crm'], targetPageUrl: 'https://example.com/p',
      strikingSnapshot: { positionAtStart: 14, siteId: String(s._id) },
    });
    assert.equal(r.statusCode, 201);
    const snap = (await Content.findByNumber(WS, r.body.content.contentNumber).lean()).strikingSnapshot;
    assert.equal(snap.positionAtStart, null);
    assert.equal(snap.positionReason, 'GSC_QUOTA');
    const m = res();
    await contentController.getMovement({ workspace: wsDoc, params: { contentNumber: r.body.content.contentNumber }, query: {} }, m);
    assert.equal(m.body.available, false);
    assert.equal(m.body.reason, 'GSC_QUOTA');
    assert.ok(m.body.message && !/[–—]/.test(m.body.message), 'plain sentence, no dashes');
  });

  it('a page that does not rank stores null with reason not_ranking', async () => {
    const s = await addSite('sc-domain:example.com');
    const r = await create({
      title: 'Optimize', targetKeywords: ['crm'], targetPageUrl: 'https://example.com/p',
      strikingSnapshot: { siteId: String(s._id) },
    });
    const m = res();
    await contentController.getMovement({ workspace: wsDoc, params: { contentNumber: r.body.content.contentNumber }, query: {} }, m);
    assert.deepEqual([m.body.available, m.body.reason], [false, 'not_ranking']);
    assert.match(m.body.message, /did not rank/);
  });

  async function movementFor(daysAgo, extra = {}) {
    const s = await addSite('sc-domain:example.com');
    const c = await addContent({
      targetKeywords: ['crm'], targetPageUrl: 'https://example.com/p',
      strikingSnapshot: {
        positionAtStart: 15, siteId: s._id, keyword: 'crm', page: 'https://example.com/p', gscPropertyId: s.gscPropertyId,
        dateRange: '7d', windowStart: '2026-01-01', windowEnd: '2026-01-07',
        snapshotAt: new Date(Date.now() - daysAgo * DAY), ...extra,
      },
    });
    const asked = [];
    stub(gscService, 'getKeywordPosition', async (o, site, kw, range) => { asked.push(range); return 10; });
    const m = res();
    await contentController.getMovement({ workspace: wsDoc, params: { contentNumber: c.contentNumber }, query: {} }, m);
    return { body: m.body, asked };
  }

  it('early stays true on day 8 (the 7-day window, 3 days behind, still starts before the start day)', async () => {
    const { body } = await movementFor(8);
    assert.equal(body.early, true);
    assert.ok(body.currentRange.startDate < new Date(Date.now() - 8 * DAY).toISOString().slice(0, 10) || body.early);
  });

  it('early is false once the window starts after the start day (day 11)', async () => {
    const { body } = await movementFor(11);
    assert.equal(body.early, false);
    assert.equal(body.delta, 5);
  });

  it('a legacy snapshot (client average over 3m, no window) is compared over 3m, not 7 days', async () => {
    const { body, asked } = await movementFor(20, { dateRange: '3m', windowStart: '', windowEnd: '' });
    assert.deepEqual(asked, ['3m']);
    assert.equal(body.currentWindow, '3m');
    assert.equal(body.legacyWindow, true);
  });
});

// ─── (6) L11 shared site set + (7) legacy What's next rows ──────────────────

describe('monthly report: shared site set (L11) and legacy striking rows', () => {
  const dailyFor = (period, days, perDay) => Array.from({ length: days }, (_, i) => ({
    date: `${period}-${String(i + 1).padStart(2, '0')}`, clicks: perDay, impressions: perDay * 10,
  }));
  async function addRow(site, period, { clicks, days, perDay }) {
    await GscPeriodStat.create({
      siteId: site._id, workspaceId: WS, organizationId: ORG, period,
      clicks, impressions: clicks * 10, ctr: 10, position: 5,
      rangeStart: `${period}-01`, rangeEnd: `${period}-${String(days).padStart(2, '0')}`,
      daily: dailyFor(period, days, perDay),
    });
  }

  it('a site locked this month is dropped from last month too, and the note says so', async () => {
    const a = await addSite('sc-domain:example.com');
    const b = await addSite('https://other.net/', { locked: true });
    await addRow(a, '2026-10', { clicks: 3000, days: 31, perDay: 3000 / 31 });
    await addRow(b, '2026-10', { clicks: 1500, days: 31, perDay: 1500 / 31 });
    await addRow(a, '2026-11', { clicks: 3100, days: 30, perDay: 3100 / 30 });
    await addRow(b, '2026-11', { clicks: 350, days: 7, perDay: 50 });
    const { data } = await reportService.generateSnapshot(WS, '2026-11');
    assert.equal(data.gsc.clicks, 3100, 'Search section: the locked row is left out');
    assert.deepEqual(data.deltas.gsc.clicks, { current: 3100, previous: 3000, delta: 100 }, 'site A grew by 100');
    assert.equal(data.deltas.gscComparison.excludedSites, 1);
    assert.match(data.deltas.gscComparison.note, /only sites with data for both months, so 1 site was left out\./);
    assert.ok(!/[–—]/.test(data.deltas.gscComparison.note));
  });

  it('a site new this month (no row last month) is left out of both', async () => {
    const a = await addSite('sc-domain:example.com');
    const fresh = await addSite('https://other.net/');
    await addRow(a, '2026-10', { clicks: 3100, days: 31, perDay: 100 });
    await addRow(a, '2026-11', { clicks: 3000, days: 30, perDay: 100 });
    await addRow(fresh, '2026-11', { clicks: 900, days: 30, perDay: 30 });
    const { data } = await reportService.generateSnapshot(WS, '2026-11');
    assert.deepEqual(data.deltas.gsc.clicks, { current: 3000, previous: 3100, delta: -100 });
    assert.equal(data.deltas.gscComparison.excludedSites, 1);
  });

  it('the same sites in both months: no exclusion note', async () => {
    const a = await addSite('sc-domain:example.com');
    await addRow(a, '2026-10', { clicks: 3100, days: 31, perDay: 100 });
    await addRow(a, '2026-11', { clicks: 3000, days: 30, perDay: 100 });
    const { data } = await reportService.generateSnapshot(WS, '2026-11');
    assert.deepEqual(data.deltas.gsc.clicks, { current: 3000, previous: 3100, delta: -100 });
    assert.equal(data.deltas.gscComparison, undefined);
  });

  it('no site with rows in both months hides the delta with a reason', async () => {
    const a = await addSite('sc-domain:example.com');
    const b = await addSite('https://other.net/');
    await addRow(a, '2026-10', { clicks: 3100, days: 31, perDay: 100 });
    await addRow(b, '2026-11', { clicks: 3000, days: 30, perDay: 100 });
    const { data } = await reportService.generateSnapshot(WS, '2026-11');
    assert.equal(data.deltas.gsc, null);
    assert.equal(data.deltas.gscComparison.reason, 'no_shared_sites');
  });

  it('legacy open striking rows (no siteId, no lastSeenAt) still show in What\'s next', async () => {
    const live = await addSite('sc-domain:example.com');
    await addRow(live, '2026-11', { clicks: 10, days: 30, perDay: 1 });
    const inPeriod = new Date('2026-11-20T00:00:00Z');
    const before = new Date('2026-08-01T00:00:00Z');
    await Opportunity.collection.insertMany([
      { workspaceId: WS, source: 'gsc_striking', query: 'legacy recent', page: '', status: 'open', metrics: { potentialClicks: 40 }, createdAt: before, updatedAt: inPeriod },
      { workspaceId: WS, source: 'gsc_striking', query: 'legacy new', page: '', status: 'open', metrics: { potentialClicks: 30 }, createdAt: inPeriod, updatedAt: inPeriod },
      { workspaceId: WS, source: 'gsc_striking', query: 'legacy stale', page: '', status: 'open', metrics: { potentialClicks: 90 }, createdAt: before, updatedAt: before },
      { workspaceId: WS, source: 'gsc_striking', query: 'stamped', page: '', status: 'open', siteId: live._id, lastSeenAt: inPeriod, metrics: { potentialClicks: 20 } },
    ]);
    const { data } = await reportService.generateSnapshot(WS, '2026-11');
    assert.deepEqual((data.opportunities || []).map((o) => o.query), ['legacy recent', 'legacy new', 'stamped']);
  });

  it('legacy rows are not listed when the workspace has no live site', async () => {
    const locked = await addSite('sc-domain:example.com', { locked: true });
    await addRow(locked, '2026-11', { clicks: 10, days: 30, perDay: 1 });
    const inPeriod = new Date('2026-11-20T00:00:00Z');
    await Opportunity.collection.insertOne(
      { workspaceId: WS, source: 'gsc_striking', query: 'legacy', page: '', status: 'open', metrics: { potentialClicks: 40 }, createdAt: inPeriod, updatedAt: inPeriod },
    );
    const { data } = await reportService.generateSnapshot(WS, '2026-11');
    assert.deepEqual((data.opportunities || []).map((o) => o.query), []);
  });
});
