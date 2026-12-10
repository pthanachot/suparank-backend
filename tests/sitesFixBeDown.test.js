/**
 * Sites / GSC fix pass, group BE-DOWN (the consumers of GSC data).
 *
 * Pure helpers (matchKey, gscSiteResolver, the D4 month comparison) plus the
 * real controllers and services against an in-memory MongoDB, with the
 * gscService data calls faked (no Google, no network).
 *
 * Issues: C3, D4, D10, D14, L10, L11, W1, W3, W4, W5, W6, W7, W8, W9, W10,
 * W11, W12.
 *
 * Run: node --test tests/sitesFixBeDown.test.js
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
const Workspace = require('../src/models/Workspace');
const gscService = require('../src/services/gscService');
const tierService = require('../src/services/tierService');
const aiController = require('../src/controllers/aiController');
const { matchKey } = require('../src/services/urlNormalize');
const resolver = require('../src/services/gscSiteResolver');
const reportService = require('../src/services/reportService');
const outcomeService = require('../src/services/outcomeService');
const opp = require('../src/controllers/opportunitiesController');
const contentController = require('../src/controllers/contentController');

const { ObjectId } = mongoose.Types;

function res() {
  return {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

// ─── Pure helpers ────────────────────────────────────────────────────────────

describe('W3 matchKey', () => {
  it('treats www, http/https, a trailing slash and host case as the same page', () => {
    const key = matchKey('https://www.Example.com/blog/post/');
    assert.equal(key, 'example.com/blog/post');
    assert.equal(matchKey('example.com/blog/post'), key);
    assert.equal(matchKey('http://example.com/blog/post'), key);
    assert.equal(matchKey('https://example.com/blog/post?utm_source=x'), key);
  });
  it('keeps different pages apart and rejects junk', () => {
    assert.notEqual(matchKey('https://example.com/blog/post-2'), matchKey('https://example.com/blog/post'));
    assert.equal(matchKey('https://example.com/'), 'example.com');
    assert.equal(matchKey(''), '');
    assert.equal(matchKey('not a url'), '');
  });
});

describe('decision 20 site picking (W1)', () => {
  const A = { _id: 'a', gscPropertyId: 'https://old.example.org/', gscPropertyType: 'URL_PREFIX', locked: false };
  const B = { _id: 'b', gscPropertyId: 'sc-domain:example.com', gscPropertyType: 'DOMAIN', locked: false };
  const C = { _id: 'c', gscPropertyId: 'https://www.example.com/blog/', gscPropertyType: 'URL_PREFIX', locked: false };

  it('never picks a locked site', () => {
    assert.equal(resolver.pickSite([{ ...A, locked: true }, B], ''), B);
    assert.equal(resolver.pickSite([{ ...A, locked: true }], ''), null);
  });
  it('picks the site whose property covers the article, most specific first', () => {
    assert.equal(resolver.pickSite([A, B], 'https://shop.example.com/x'), B, 'domain covers a subdomain');
    assert.equal(resolver.pickSite([A, B, C], 'example.com/blog/post'), C, 'URL-prefix beats domain, www ignored');
    assert.equal(resolver.pickSite([A, B], 'https://other.net/x'), A, 'no cover: oldest unlocked');
  });
  it('detects overlapping properties (W7)', () => {
    assert.equal(resolver.propertyCovers(B, { gscPropertyId: 'https://www.example.com/' }), true);
    assert.equal(resolver.propertyCovers({ gscPropertyId: 'https://example.com/' }, { gscPropertyId: 'http://example.com/' }), false);
    assert.equal(resolver.propertyCovers({ gscPropertyId: 'https://example.com/' }, { gscPropertyId: 'https://example.com/blog/' }), true);
    assert.deepEqual([...resolver.coveredSiteIds([B, C, A])], ['c']);
  });
  it('builds a page regex that matches the usual URL variants (W8)', () => {
    const re = new RegExp(resolver.pageRegexForUrl('example.com/blog/post'));
    assert.ok(re.test('https://www.example.com/blog/post/'));
    assert.ok(re.test('http://example.com/blog/post'));
    assert.ok(!re.test('https://example.com/blog/post-2'));
  });
  it('D10: sends the keyword in GSC query form', () => {
    assert.equal(resolver.gscQueryForm('  Best  CRM for Startups '), 'best crm for startups');
  });
  it('maps coded Google errors per decision 8, leaves DB errors alone', () => {
    assert.equal(resolver.gscErrorResponse({ code: 'GSC_PROPERTY_FORBIDDEN' }).status, 409);
    assert.equal(resolver.gscErrorResponse({ code: 'GSC_QUOTA' }).body.code, 'GSC_QUOTA');
    assert.equal(resolver.gscErrorResponse(Object.assign(new Error('dup'), { code: 11000 })), null);
  });
});

describe('D4 like-for-like month comparison', () => {
  const dailyFor = (period, days, perDay = 100) => Array.from({ length: days }, (_, i) => ({
    date: `${period}-${String(i + 1).padStart(2, '0')}`, clicks: perDay, impressions: perDay * 10,
  }));
  const row = (period, days, { withDaily = true } = {}) => ({
    period,
    clicks: 100 * days,
    impressions: 1000 * days,
    rangeEnd: `${period}-${String(days).padStart(2, '0')}`,
    ...(withDaily ? { daily: dailyFor(period, days) } : {}),
  });

  it('a flat site no longer shows a drop when November ends on the 28th (daily sync)', () => {
    const out = reportService._gscMonthComparison([row('2026-11', 28)], '2026-11', [row('2026-10', 31)], '2026-10');
    assert.deepEqual(out.gsc.clicks, { current: 2800, previous: 2800, delta: 0 });
    assert.equal(out.comparison.mode, 'like_for_like');
    assert.equal(out.comparison.days, 28);
    assert.doesNotMatch(out.comparison.note, /[–—]/, 'no em or en dashes in copy');
  });
  it('weekly sync (November through the 22nd) compares days 1 to 22', () => {
    const out = reportService._gscMonthComparison([row('2026-11', 22)], '2026-11', [row('2026-10', 31)], '2026-10');
    assert.equal(out.gsc.clicks.delta, 0);
    assert.equal(out.comparison.days, 22);
  });
  it('hides the delta with a reason when a partial row has no daily data (legacy)', () => {
    const out = reportService._gscMonthComparison(
      [row('2026-11', 28, { withDaily: false })], '2026-11', [row('2026-10', 31)], '2026-10',
    );
    assert.equal(out.gsc, null);
    assert.equal(out.comparison.mode, 'hidden');
    assert.equal(out.comparison.reason, 'partial_month_no_daily');
    assert.ok(out.comparison.note.length > 0);
  });
  it('full months still compare totals', () => {
    const out = reportService._gscMonthComparison([row('2026-11', 30)], '2026-11', [row('2026-10', 31)], '2026-10');
    assert.deepEqual(out.gsc.clicks, { current: 3000, previous: 3100, delta: -100 });
    assert.equal(out.comparison.mode, 'full_month');
  });
});

// ─── Against a real (in-memory) database ─────────────────────────────────────

const fakes = {};
const FAKED = [
  [gscService, ['getStrikingDistance', 'getDecliningPages', 'getKeywordPosition', 'getKeywordStats']],
  [tierService, ['getOrgTierConfig']],
  [aiController, ['resyncBriefIfActive']],
];

before(async () => {
  await connect();
  await Promise.all([Opportunity.init(), ContentOutcome.init(), GscPeriodStat.init()]);
  for (const [obj, keys] of FAKED) for (const k of keys) fakes[`${k}`] = { obj, k, orig: obj[k] };
}, { timeout: 120000 });

after(async () => {
  for (const { obj, k, orig } of Object.values(fakes)) obj[k] = orig;
  await disconnect();
});

let ORG; let WS; let wsDoc; let contentNo;

beforeEach(async () => {
  await clear();
  ORG = new ObjectId();
  WS = new ObjectId();
  contentNo = 9000;
  wsDoc = { _id: WS, organizationId: ORG };
  await Workspace.collection.insertOne({ _id: WS, workspaceNumber: Math.floor(Math.random() * 1e9), organizationId: ORG, name: 'Acme' });
  await GscConnection.collection.insertOne({ organizationId: ORG, refreshToken: 'enc-token', persistData: true });
  tierService.getOrgTierConfig = async () => ({ tier: 'standard', config: {} });
  aiController.resyncBriefIfActive = async () => true;
  gscService.getDecliningPages = async () => ({ pages: [] });
  gscService.getKeywordPosition = async () => null;
  gscService.getStrikingDistance = async () => ({ rows: [], truncated: false });
  gscService.getKeywordStats = async () => ({ position: null, clicks: null, impressions: null });
});

let siteSeq = 0;
async function addSite(prop, { locked = false, createdAt, url, snapshotStats = null, type } = {}) {
  siteSeq += 1;
  const doc = {
    _id: new ObjectId(),
    organizationId: ORG,
    workspaceId: WS,
    url: url || (prop.startsWith('sc-domain:') ? `https://${prop.slice(10)}/` : prop),
    gscPropertyId: prop,
    gscPropertyType: type || (prop.startsWith('sc-domain:') ? 'DOMAIN' : 'URL_PREFIX'),
    verified: true,
    locked,
    snapshotStats,
    createdAt: createdAt || new Date(Date.UTC(2026, 0, siteSeq)),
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

const strikingRow = (keyword, page, position = 14, impressions = 500) => ({
  keyword, page, position, impressions, clicks: 3, ctr: 0.6, opportunity: 300, potentialClicks: 22,
});

describe('opportunities (C3, W1, W3, W4, W10, W11, W12)', () => {
  it('C3 (R3): storage OFF writes no row; live numbers come with a live id', async () => {
    await addSite('sc-domain:example.com');
    await GscConnection.updateOne({ organizationId: ORG }, { $set: { persistData: false } });
    gscService.getStrikingDistance = async () => ({ rows: [strikingRow('crm pricing', 'https://example.com/p')], truncated: false });
    const r = res();
    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, r);
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.opportunities[0].impressions, 500, 'live numbers still shown');
    assert.match(String(r.body.opportunities[0].opportunityId), /^live\./);
    assert.equal(r.body.opportunities[0].stored, false);
    assert.equal(await Opportunity.countDocuments({}), 0, 'no row created by the GET');
  });

  it('W1: an older LOCKED site is skipped; the unlocked one is queried (no 500)', async () => {
    await addSite('https://old.example.org/', { locked: true });
    await addSite('sc-domain:example.com');
    const asked = [];
    gscService.getStrikingDistance = async (o, siteUrl) => { asked.push(siteUrl); return { rows: [], truncated: false }; };
    const r = res();
    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, r);
    assert.equal(r.statusCode, 200);
    assert.deepEqual(asked, ['sc-domain:example.com']);
  });

  it('W1: the article panel queries the site that covers the article URL', async () => {
    await addSite('https://old.example.org/');
    await addSite('sc-domain:example.com');
    await addContent({ publishedUrl: 'https://www.example.com/blog/post', targetKeywords: ['crm'] });
    const asked = [];
    gscService.getStrikingDistance = async (o, siteUrl) => { asked.push(siteUrl); return { rows: [], truncated: false }; };
    const r = res();
    await opp.getContentOpportunities({ workspace: wsDoc, params: { contentNumber: contentNo } }, r);
    assert.equal(r.statusCode, 200);
    assert.deepEqual(asked, ['sc-domain:example.com']);
  });

  it('decision 8: a property 403 maps to 409 GSC_PROPERTY_FORBIDDEN, not 500', async () => {
    await addSite('sc-domain:example.com');
    gscService.getStrikingDistance = async () => { const e = new Error('forbidden'); e.code = 'GSC_PROPERTY_FORBIDDEN'; throw e; };
    const r = res();
    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, r);
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'GSC_PROPERTY_FORBIDDEN');
  });

  it('needsReconnect answers 409 GSC_REVOKED without calling Google', async () => {
    await addSite('sc-domain:example.com');
    await GscConnection.updateOne({ organizationId: ORG }, { $set: { needsReconnect: true } });
    let called = false;
    gscService.getStrikingDistance = async () => { called = true; return { rows: [] }; };
    const r = res();
    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, r);
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'GSC_REVOKED');
    assert.equal(called, false);
  });

  it('a connection row without tokens counts as not connected (decision 4)', async () => {
    await addSite('sc-domain:example.com');
    await GscConnection.updateOne({ organizationId: ORG }, { $unset: { refreshToken: 1 } });
    const r = res();
    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, r);
    assert.deepEqual(r.body, { connected: false });
  });

  it('W3: www/https variants of the article URL match its declining page', async () => {
    await addSite('sc-domain:example.com');
    await addContent({ publishedUrl: 'https://example.com/blog/post' });
    gscService.getDecliningPages = async () => ({
      pages: [{ page: 'https://www.example.com/blog/post/', topKeyword: 'crm', clicks7: 10, impressions: 900, delta: -70 }],
    });
    const r = res();
    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, r);
    assert.equal(r.body.decayOpportunities.length, 1);
    assert.equal(r.body.unmappedDecliningPages.length, 0);
  });

  it('W4: an open row that left the band expires, and opens again when it returns; rows carry site + lastSeenAt', async () => {
    const site = await addSite('sc-domain:example.com');
    gscService.getStrikingDistance = async () => ({ rows: [strikingRow('old keyword', 'p'), strikingRow('kept', 'p')], truncated: false });
    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, res());
    const first = await Opportunity.findOne({ query: 'old keyword' }).lean();
    assert.equal(String(first.siteId), String(site._id));
    assert.ok(first.lastSeenAt instanceof Date);

    gscService.getStrikingDistance = async () => ({ rows: [strikingRow('kept', 'p')], truncated: false });
    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, res());
    assert.equal((await Opportunity.findOne({ query: 'old keyword' }).lean()).status, 'expired');
    assert.equal((await Opportunity.findOne({ query: 'kept' }).lean()).status, 'open');

    gscService.getStrikingDistance = async () => ({ rows: [strikingRow('old keyword', 'p')], truncated: false });
    const r = res();
    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, r);
    assert.equal(r.body.opportunities[0].status, 'open');
    assert.equal((await Opportunity.findOne({ query: 'old keyword' }).lean()).status, 'open');
  });

  it('W4: rows of ANOTHER live site are not expired by this site\'s refresh', async () => {
    await addSite('sc-domain:example.com');
    const other = await addSite('https://other.net/');
    await Opportunity.create({ workspaceId: WS, source: 'gsc_striking', query: 'other site kw', page: '', siteId: other._id, status: 'open' });
    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, res());
    assert.equal((await Opportunity.findOne({ query: 'other site kw' }).lean()).status, 'open');
  });

  it('W11: a recovered row back on page 2 returns to applied', async () => {
    await addSite('sc-domain:example.com');
    await Opportunity.create({
      workspaceId: WS, source: 'gsc_striking', query: 'crm pricing', page: '', status: 'recovered', recoveredAt: new Date(),
    });
    gscService.getKeywordPosition = async () => 14;
    gscService.getStrikingDistance = async () => ({ rows: [strikingRow('crm pricing', 'p', 14)], truncated: false });
    const r = res();
    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, r);
    assert.equal(r.body.opportunities[0].status, 'applied');
    const row = await Opportunity.findOne({ query: 'crm pricing' }).lean();
    assert.equal(row.recoveredAt, null);
    assert.ok(row.regressedAt instanceof Date);
  });

  it('W10: a query ranking on the article\'s own page is "for this article"', async () => {
    await addSite('sc-domain:example.com');
    await addContent({ publishedUrl: 'https://www.example.com/blog/post', targetKeywords: ['crm software'] });
    gscService.getStrikingDistance = async () => ({
      rows: [
        strikingRow('customer relationship tool', 'https://www.example.com/blog/post/'),
        strikingRow('email tips', 'https://www.example.com/other/'),
      ],
      truncated: false,
    });
    const r = res();
    await opp.getContentOpportunities({ workspace: wsDoc, params: { contentNumber: contentNo } }, r);
    assert.deepEqual(r.body.contentOpportunities.map((o) => o.keyword), ['customer relationship tool']);
    assert.deepEqual(r.body.siteOpportunities.map((o) => o.keyword), ['email tips']);
  });

  it('W12: after six applies the newest query is kept for the brief', async () => {
    const content = await addContent({ targetKeywords: ['crm'] });
    for (let i = 1; i <= 6; i += 1) {
      const o = await Opportunity.create({ workspaceId: WS, source: 'gsc_striking', query: `q${i}`, page: '' });
      const r = res();
      await opp.applyOpportunity({ workspace: wsDoc, params: { id: String(o._id) }, body: { contentNumber: content.contentNumber } }, r);
      assert.equal(r.statusCode, 200);
    }
    const saved = await Content.findById(content._id).lean();
    assert.deepEqual(saved.appliedGscQueries, ['q2', 'q3', 'q4', 'q5', 'q6']);
  });

  // Round 2 (FE-DETAIL request): both GETs answer every decision-8 code with
  // its status and { error, code }, the shape the panel and the card read.
  const coded = (code) => Object.assign(new Error('raw google text'), { code });
  const DECISION_8 = [
    ['GSC_NOT_CONNECTED', coded('GSC_NOT_CONNECTED'), 400],
    ['GSC_REVOKED', coded('GSC_REVOKED'), 409],
    ['GSC_PROPERTY_FORBIDDEN', coded('GSC_PROPERTY_FORBIDDEN'), 409],
    ['GSC_QUOTA', coded('GSC_QUOTA'), 429],
    ['GSC_UPSTREAM', coded('GSC_UPSTREAM'), 502],
    // An uncoded Google client error is classified, never a bare 503 or 500.
    ['GSC_QUOTA', Object.assign(new Error('Rate limit'), { response: { status: 429 } }), 429],
    ['GSC_UPSTREAM', Object.assign(new Error('Backend Error'), { response: { status: 503 } }), 502],
  ];
  for (const [code, error, status] of DECISION_8) {
    it(`decision 8: ${code} from Google answers ${status} with that code on both GETs`, async () => {
      await addSite('sc-domain:example.com');
      await addContent({ publishedUrl: 'https://example.com/p', targetKeywords: ['crm'] });
      gscService.getStrikingDistance = async () => { throw error; };
      const ws = res();
      await opp.getWorkspaceOpportunities({ workspace: wsDoc }, ws);
      const cs = res();
      await opp.getContentOpportunities({ workspace: wsDoc, params: { contentNumber: contentNo } }, cs);
      for (const r of [ws, cs]) {
        assert.equal(r.statusCode, status);
        assert.equal(r.body.code, code);
        assert.equal(typeof r.body.error, 'string');
        assert.doesNotMatch(r.body.error, /raw google text|Backend Error|Rate limit/);
      }
    });
  }

  it('a database error stays a plain 500 without a GSC code', async () => {
    await addSite('sc-domain:example.com');
    gscService.getStrikingDistance = async () => { throw Object.assign(new Error('E11000 something'), { code: 11000 }); };
    const r = res();
    await opp.getWorkspaceOpportunities({ workspace: wsDoc }, r);
    assert.equal(r.statusCode, 500);
    assert.equal(r.body.code, undefined);
  });
});

describe('outcomes (C3, D10, W1, W8)', () => {
  it('W8 + D10: stats are read for the article page with the lowercase keyword', async () => {
    await addSite('https://old.example.org/', { locked: true });
    await addSite('sc-domain:example.com');
    const calls = [];
    gscService.getKeywordStats = async (...args) => { calls.push(args); return { position: 8.4, clicks: 42, impressions: 1300 }; };
    const content = await addContent({ targetKeywords: ['Best CRM for Startups'], publishedUrl: 'https://example.com/blog/crm' });
    await outcomeService.snapshotContent(content.toObject(), { source: 'cron' });
    assert.equal(calls.length, 1);
    const [, siteUrl, keyword, , opts] = calls[0];
    assert.equal(siteUrl, 'sc-domain:example.com', 'locked older site skipped (W1)');
    assert.equal(keyword, 'best crm for startups');
    assert.ok(opts.pageRegex && new RegExp(opts.pageRegex).test('https://www.example.com/blog/crm/'));
    const row = await ContentOutcome.findOne({ contentId: content._id }).lean();
    assert.equal(row.gscPosition, 8.4);
  });

  it('W8: a draft without a live URL gets no GSC numbers (no site-wide credit)', async () => {
    await addSite('sc-domain:example.com');
    let called = false;
    gscService.getKeywordStats = async () => { called = true; return { position: 12.3, clicks: 5, impressions: 200 }; };
    const content = await addContent({ targetKeywords: ['crm pricing'] });
    await outcomeService.snapshotContent(content.toObject(), { source: 'cron' });
    assert.equal(called, false);
    const row = await ContentOutcome.findOne({ contentId: content._id }).lean();
    assert.equal(row.gscPosition, null);
  });

  it('C3: storage OFF stores no GSC fields in ContentOutcome', async () => {
    await addSite('sc-domain:example.com');
    await GscConnection.updateOne({ organizationId: ORG }, { $set: { persistData: false } });
    gscService.getKeywordStats = async () => ({ position: 12.3, clicks: 5, impressions: 200 });
    const content = await addContent({ targetKeywords: ['crm pricing'], publishedUrl: 'https://example.com/p', score: 70 });
    await outcomeService.snapshotContent(content.toObject(), { source: 'cron' });
    const row = await ContentOutcome.findOne({ contentId: content._id }).lean();
    assert.deepEqual([row.gscPosition, row.gscClicks, row.gscImpressions], [null, null, null]);
    assert.equal(row.overallScore, 70, 'the score is still recorded');
  });

  it('C3: storage turned OFF while the stats call runs is honoured at write time', async () => {
    await addSite('sc-domain:example.com');
    gscService.getKeywordStats = async () => {
      await GscConnection.updateOne({ organizationId: ORG }, { $set: { persistData: false } });
      return { position: 12.3, clicks: 5, impressions: 200 };
    };
    const content = await addContent({ targetKeywords: ['crm pricing'], publishedUrl: 'https://example.com/p' });
    await outcomeService.snapshotContent(content.toObject(), { source: 'cron' });
    const row = await ContentOutcome.findOne({ contentId: content._id }).lean();
    assert.equal(row.gscPosition, null);
  });
});

describe('movement check (D10, D14, L10, W9)', () => {
  const req = (n, query = {}) => ({ workspace: wsDoc, params: { contentNumber: n }, query });

  it('L10 + W9: the snapshot keeps keyword, page and property; a re-added site still resolves', async () => {
    const s1 = await addSite('sc-domain:example.com');
    // R3 D14: the server reads the start position (7 days); the body's 12m average is ignored.
    gscService.getKeywordPosition = async () => 15;
    const createRes = res();
    await contentController.createContent({
      workspace: { _id: WS, organizationId: ORG },
      user: { userId: new ObjectId() },
      body: {
        title: 'Optimize', targetKeywords: ['Standing Desk'], targetPageUrl: 'https://www.example.com/desks',
        strikingSnapshot: { positionAtStart: 14, siteId: String(s1._id), dateRange: '12m' },
      },
    }, createRes);
    assert.equal(createRes.statusCode, 201, JSON.stringify(createRes.body));
    const n = createRes.body.content.contentNumber;
    const stored = await Content.findByNumber(WS, n).lean();
    assert.equal(stored.strikingSnapshot.keyword, 'Standing Desk');
    assert.equal(stored.strikingSnapshot.page, 'https://www.example.com/desks');
    assert.equal(stored.strikingSnapshot.gscPropertyId, 'sc-domain:example.com');

    // Remove and re-add the same property: new _id.
    await Site.deleteOne({ _id: s1._id });
    await addSite('sc-domain:example.com');
    const asked = [];
    gscService.getKeywordPosition = async (o, siteUrl, kw, range, opts) => { asked.push({ siteUrl, kw, range, page: opts.page }); return 5; };
    const r = res();
    await contentController.getMovement(req(n), r);
    assert.equal(r.body.available, true);
    assert.equal(r.body.delta, 10);
    // D10: lowercase query; D14: the last 7 days, not the 12-month start window.
    assert.deepEqual(asked, [{ siteUrl: 'sc-domain:example.com', kw: 'standing desk', range: '7d', page: 'https://www.example.com/desks' }]);
  });

  it('W9: a changed primary keyword makes the movement unavailable', async () => {
    const s = await addSite('sc-domain:example.com');
    const content = await addContent({
      targetKeywords: ['totally different keyword'],
      targetPageUrl: 'https://example.com/p',
      strikingSnapshot: { positionAtStart: 18, siteId: s._id, keyword: 'crm pricing', page: 'https://example.com/p', gscPropertyId: s.gscPropertyId, snapshotAt: new Date() },
    });
    let called = false;
    gscService.getKeywordPosition = async () => { called = true; return 12.3; };
    const r = res();
    await contentController.getMovement(req(content.contentNumber), r);
    assert.deepEqual(r.body, { available: false, reason: 'keyword_changed' });
    assert.equal(called, false);
  });

  it('L10: the property fallback compares normalised ids; the page regex covers www/https forms', async () => {
    const content = await addContent({
      targetKeywords: ['crm pricing'],
      targetPageUrl: 'http://Example.com/p',
      strikingSnapshot: {
        positionAtStart: 18, siteId: new ObjectId(), keyword: 'crm pricing', page: 'http://example.com/p',
        gscPropertyId: 'https://WWW.Example.com/', snapshotAt: new Date(),
      },
    });
    await addSite('https://www.example.com/');
    const asked = [];
    gscService.getKeywordPosition = async (o, siteUrl, kw, range, opts) => { asked.push({ siteUrl, opts }); return 12; };
    const r = res();
    await contentController.getMovement(req(content.contentNumber), r);
    assert.equal(r.body.available, true);
    assert.equal(r.body.delta, 6);
    assert.equal(asked[0].siteUrl, 'https://www.example.com/');
    assert.ok(new RegExp(asked[0].opts.pageRegex).test('https://www.example.com/p/'));
  });

  // Round 2 (BE-LIFE request, decision 5): storage OFF stores no start position.
  it('C3: with storage OFF the snapshot keeps site, keyword and page but no position; movement is unavailable', async () => {
    const s = await addSite('sc-domain:example.com');
    await GscConnection.updateOne({ organizationId: ORG }, { $set: { persistData: false } });
    const createRes = res();
    await contentController.createContent({
      workspace: { _id: WS, organizationId: ORG },
      user: { userId: new ObjectId() },
      body: {
        title: 'Optimize', targetKeywords: ['crm pricing'], targetPageUrl: 'https://example.com/p',
        strikingSnapshot: { positionAtStart: 14.2, siteId: String(s._id), dateRange: '28d' },
      },
    }, createRes);
    assert.equal(createRes.statusCode, 201, JSON.stringify(createRes.body));
    const n = createRes.body.content.contentNumber;
    const stored = await Content.findByNumber(WS, n).lean();
    assert.equal(stored.strikingSnapshot.positionAtStart, null);
    assert.equal(String(stored.strikingSnapshot.siteId), String(s._id));
    assert.equal(stored.strikingSnapshot.keyword, 'crm pricing');
    assert.equal(stored.strikingSnapshot.gscPropertyId, 'sc-domain:example.com');

    let called = false;
    gscService.getKeywordPosition = async () => { called = true; return 9; };
    const r = res();
    await contentController.getMovement(req(n), r);
    // R3 D14: the reason the start position is missing is stored and said.
    assert.equal(stored.strikingSnapshot.positionReason, 'storage_off');
    assert.equal(r.body.available, false);
    assert.equal(r.body.reason, 'storage_off');
    assert.match(r.body.message, /storage was off/);
    assert.equal(called, false);
  });

  it('R3 D14: with storage ON the server reads the start position over 7 days; the body value is ignored', async () => {
    const s = await addSite('sc-domain:example.com');
    const asked = [];
    gscService.getKeywordPosition = async (o, siteUrl, kw, range, opts) => { asked.push({ siteUrl, kw, range, page: opts.page }); return 17.6; };
    const createRes = res();
    await contentController.createContent({
      workspace: { _id: WS, organizationId: ORG },
      user: { userId: new ObjectId() },
      body: {
        title: 'Optimize', targetKeywords: ['crm pricing'], targetPageUrl: 'https://example.com/p',
        strikingSnapshot: { positionAtStart: '14.2', siteId: String(s._id), dateRange: '28d' },
      },
    }, createRes);
    assert.equal(createRes.statusCode, 201, JSON.stringify(createRes.body));
    const stored = await Content.findByNumber(WS, createRes.body.content.contentNumber).lean();
    assert.equal(stored.strikingSnapshot.positionAtStart, 17.6, 'server value, not the body average');
    assert.equal(stored.strikingSnapshot.dateRange, '7d');
    assert.equal(stored.strikingSnapshot.positionReason, '');
    const win = gscService.parseDateRange('7d');
    assert.equal(stored.strikingSnapshot.windowStart, win.startDate);
    assert.equal(stored.strikingSnapshot.windowEnd, win.endDate);
    assert.deepEqual(asked, [{ siteUrl: 'sc-domain:example.com', kw: 'crm pricing', range: '7d', page: 'https://example.com/p' }]);
  });

  it('a non-numeric start position from the body is ignored, not a 500', async () => {
    const s = await addSite('sc-domain:example.com');
    const createRes = res();
    await contentController.createContent({
      workspace: { _id: WS, organizationId: ORG },
      user: { userId: new ObjectId() },
      body: {
        title: 'Optimize', targetKeywords: ['crm pricing'],
        strikingSnapshot: { positionAtStart: 'abc', siteId: String(s._id), dateRange: '28d' },
      },
    }, createRes);
    assert.equal(createRes.statusCode, 201, JSON.stringify(createRes.body));
    const stored = await Content.findByNumber(WS, createRes.body.content.contentNumber).lean();
    assert.equal(stored.strikingSnapshot?.positionAtStart ?? null, null);
    // R3 D14: no page and the keyword does not rank (stub null): the reason is stored.
    assert.equal(stored.strikingSnapshot.positionReason, 'not_ranking');
  });
});

describe('monthly report GSC section (D4, L11, W4, W5, W6, W7)', () => {
  const PERIOD = '2026-11';
  const dailyFor = (period, days, perDay) => Array.from({ length: days }, (_, i) => ({
    date: `${period}-${String(i + 1).padStart(2, '0')}`, clicks: perDay, impressions: perDay * 10,
  }));
  async function addRow(site, period, { clicks, impressions, position = 5, days, perDay = 100, daily = true }) {
    await GscPeriodStat.create({
      siteId: site._id, workspaceId: WS, organizationId: ORG, period,
      clicks, impressions, ctr: impressions ? +((clicks / impressions) * 100).toFixed(2) : 0, position,
      rangeStart: `${period}-01`, rangeEnd: `${period}-${String(days).padStart(2, '0')}`,
      ...(daily ? { daily: dailyFor(period, days, perDay) } : {}),
    });
  }

  it('D4: a flat site reported on Dec 1 shows no fake drop', async () => {
    const s = await addSite('sc-domain:example.com');
    await addRow(s, '2026-10', { clicks: 3100, impressions: 31000, days: 31 });
    await addRow(s, '2026-11', { clicks: 2200, impressions: 22000, days: 22 }); // weekly sync
    const { data } = await reportService.generateSnapshot(WS, PERIOD);
    assert.equal(data.deltas.gsc.clicks.delta, 0);
    assert.equal(data.deltas.gscComparison.mode, 'like_for_like');
    assert.equal(data.deltas.gscComparison.days, 22);
  });

  it('D4: legacy partial rows hide the delta and say why', async () => {
    const s = await addSite('sc-domain:example.com');
    await addRow(s, '2026-10', { clicks: 3100, impressions: 31000, days: 31, daily: false });
    await addRow(s, '2026-11', { clicks: 2800, impressions: 28000, days: 28, daily: false });
    const { data } = await reportService.generateSnapshot(WS, PERIOD);
    assert.equal(data.deltas.gsc, null);
    assert.equal(data.deltas.gscComparison.mode, 'hidden');
  });

  it('W7: CTR and position are weighted; an overlapping URL-prefix property is not double counted', async () => {
    const big = await addSite('sc-domain:example.com');
    const tiny = await addSite('https://other.net/');
    const overlap = await addSite('https://www.example.com/');
    await addRow(big, PERIOD, { clicks: 10000, impressions: 100000, position: 4, days: 30 });
    await addRow(tiny, PERIOD, { clicks: 0, impressions: 40, position: 60, days: 30 });
    await addRow(overlap, PERIOD, { clicks: 9000, impressions: 90000, position: 4, days: 30 });
    const { data } = await reportService.generateSnapshot(WS, PERIOD);
    assert.equal(data.gsc.sites, 2);
    assert.equal(data.gsc.clicks, 10000);
    // 10000 / 100040 = 9.996 %, (4*100000 + 60*40) / 100040 = 4.02. The old
    // unweighted means were 5 % and 32.
    assert.equal(data.gsc.avgCtr, 10);
    assert.equal(data.gsc.avgPosition, 4);
  });

  it('L11: a site locked mid-month (switch account) is left out while another site syncs', async () => {
    const a = await addSite('sc-domain:example.com');
    const b = await addSite('https://other.net/', { locked: true });
    await addRow(a, PERIOD, { clicks: 3000, impressions: 30000, days: 30 });
    await addRow(b, PERIOD, { clicks: 700, impressions: 7000, days: 7 });
    const { data } = await reportService.generateSnapshot(WS, PERIOD);
    assert.equal(data.gsc.clicks, 3000);
    assert.equal(data.gsc.dataThrough, '2026-11-30');
  });

  it('L11: a month the locked site finished before the lock still counts', async () => {
    const a = await addSite('sc-domain:example.com');
    const b = await addSite('https://other.net/', { locked: true });
    await addRow(a, PERIOD, { clicks: 3000, impressions: 30000, days: 30 });
    await addRow(b, PERIOD, { clicks: 3000, impressions: 30000, days: 30 });
    const { data } = await reportService.generateSnapshot(WS, PERIOD);
    assert.equal(data.gsc.clicks, 6000);
  });

  it('L11: when every site is locked (full disconnect) the frozen rows still count', async () => {
    const a = await addSite('sc-domain:example.com', { locked: true });
    await addRow(a, PERIOD, { clicks: 700, impressions: 7000, days: 7 });
    const { data } = await reportService.generateSnapshot(WS, PERIOD);
    assert.equal(data.gsc.clicks, 700);
    assert.equal(data.gsc.dataThrough, '2026-11-07');
  });

  it('W5: a months-old snapshot of a locked site is not shown under a later month', async () => {
    await GscConnection.updateOne({ organizationId: ORG }, { $unset: { refreshToken: 1 } });
    await addSite('sc-domain:example.com', {
      locked: true,
      snapshotStats: { clicks: 999, impressions: 9999, ctr: 10, position: 3, updatedAt: new Date('2026-06-01T00:00:00Z') },
    });
    const { data } = await reportService.generateSnapshot(WS, PERIOD);
    assert.equal(data.gsc, null);
    assert.equal(data.gscReason, 'not_connected');
  });

  it('W5: a fresh snapshot is used with its sync date; an old one is not', async () => {
    await addSite('sc-domain:example.com', {
      snapshotStats: { clicks: 50, impressions: 500, ctr: 10, position: 3, updatedAt: new Date('2026-12-02T00:00:00Z') },
    });
    await addSite('https://other.net/', {
      snapshotStats: { clicks: 999, impressions: 9999, ctr: 10, position: 3, updatedAt: new Date('2026-06-01T00:00:00Z') },
    });
    const { data } = await reportService.generateSnapshot(WS, PERIOD);
    assert.equal(data.gsc.approximate, true);
    assert.equal(data.gsc.clicks, 50);
    assert.equal(new Date(data.gsc.updatedAt).toISOString(), '2026-12-02T00:00:00.000Z');
  });

  it('W6: storage OFF is reported as storage_off, not "not connected"', async () => {
    await addSite('sc-domain:example.com');
    await GscConnection.updateOne({ organizationId: ORG }, { $set: { persistData: false } });
    const { data } = await reportService.generateSnapshot(WS, PERIOD);
    assert.equal(data.gsc, null);
    assert.equal(data.gscReason, 'storage_off');
    const reasons = [];
    await GscConnection.updateOne({ organizationId: ORG }, { $set: { persistData: true } });
    reasons.push((await reportService.generateSnapshot(WS, PERIOD)).data.gscReason);
    assert.deepEqual(reasons, ['not_synced']);
  });

  it('W4: What\'s next lists only striking rows seen recently on a live site', async () => {
    const live = await addSite('sc-domain:example.com');
    const gone = new ObjectId();
    await addRow(live, PERIOD, { clicks: 10, impressions: 100, days: 30 });
    const base = { workspaceId: WS, source: 'gsc_striking', page: '', status: 'open' };
    await Opportunity.create([
      { ...base, query: 'stale', siteId: live._id, lastSeenAt: new Date('2026-08-01'), metrics: { potentialClicks: 450 } },
      { ...base, query: 'deleted site', siteId: gone, lastSeenAt: new Date('2026-11-20'), metrics: { potentialClicks: 300 } },
      { ...base, query: 'expired', siteId: live._id, lastSeenAt: new Date('2026-11-20'), status: 'expired', metrics: { potentialClicks: 200 } },
      { ...base, query: 'current', siteId: live._id, lastSeenAt: new Date('2026-11-20'), metrics: { potentialClicks: 22 } },
    ]);
    const { data } = await reportService.generateSnapshot(WS, PERIOD);
    assert.deepEqual((data.opportunities || []).map((o) => o.query), ['current']);
  });
});
