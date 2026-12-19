/**
 * QA retest 3 (T11): Client Report cover title and What's Next.
 *
 * The report the tester opened was generated on 6 Dec, before the retest 2
 * fixes shipped (7 Dec 09:09 ICT). Its stored data has no reportTitle (so the
 * cover fell back to "My Workspace") and its promptSuggestions hold the old
 * content-editor tips. Every read path now passes the stored data through
 * reportService.presentReportData:
 *   - in-app GET / generate reply (reportController._serialize)
 *   - public link, PDF, monthly email link (reportService.resolvePublicReport)
 *
 * Run: node --test tests/retest3Reports.test.js
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const reportService = require('../src/services/reportService');
const reportController = require('../src/controllers/reportController');
const ReportSnapshot = require('../src/models/ReportSnapshot');
const ReportShare = require('../src/models/ReportShare');
const brandService = require('../src/services/brandService');
const Workspace = require('../src/models/Workspace');

const { ObjectId } = mongoose.Types;

// The Pipedrive monitor's snapshot as the 6 Dec code stored it.
const OLD_TIPS = [
  'Create comprehensive content targeting this exact query',
  'Add a direct answer in the first paragraph of your page',
  'Use clear H2/H3 headings that match the query intent',
];
function oldPipedriveData() {
  return {
    workspaceName: 'My Workspace',
    content: { total: 0, createdInPeriod: 0, avgScore: 0, scoredCount: 0, topContent: [] },
    tracker: {
      monitors: 1,
      scansInPeriod: 4,
      latest: { visibility: 69, mentionRate: 60, shareOfVoice: 12, scannedAt: '2026-12-06T14:51:00Z' },
      monitorsDetail: [
        { name: 'Pipedrive AI Visibility', domain: 'pipedrive.com', scansInPeriod: 4, latest: { visibility: 69 } },
      ],
      promptsDetail: {
        totalTracked: 3,
        rows: [
          {
            prompt: 'best crm for small sales teams',
            visibility: 0,
            engines: [
              { platformId: 'chatgpt', mentioned: false, cited: false, position: null },
              { platformId: 'perplexity', mentioned: false, cited: false, position: null },
            ],
          },
          {
            prompt: 'crm with visual sales pipeline',
            visibility: 40,
            engines: [
              { platformId: 'chatgpt', mentioned: true, cited: false, position: 3 },
              { platformId: 'perplexity', mentioned: false, cited: false, position: null },
            ],
          },
          {
            prompt: 'pipedrive pricing',
            visibility: 90,
            engines: [{ platformId: 'chatgpt', mentioned: true, cited: true, position: 1 }],
          },
        ],
      },
      promptSuggestions: OLD_TIPS.slice(),
    },
    gsc: null,
    opportunities: [{ source: 'gsc_striking', query: 'crm software', page: '/crm', potentialClicks: 40 }],
  };
}

const EM_DASH = '—';

describe('presentReportData (old snapshots read like new ones)', () => {
  it('names the monitored brand on the cover of a pre-7-Dec snapshot', () => {
    const out = reportService.presentReportData(oldPipedriveData());
    assert.equal(out.reportTitle, 'Pipedrive');
    assert.equal(out.workspaceName, 'My Workspace'); // stored value untouched
  });

  it('replaces the old content-editor tips with AI-visibility actions from the prompt rows', () => {
    const out = reportService.presentReportData(oldPipedriveData());
    const actions = out.tracker.promptSuggestions;
    assert.ok(actions.length >= 2);
    for (const tip of OLD_TIPS) assert.ok(!actions.includes(tip));
    assert.ok(actions.every((a) => a.includes('Next step:')));
    assert.ok(actions.every((a) => !a.includes(EM_DASH)));
    assert.match(actions[0], /^Pipedrive is not mentioned by ChatGPT or Perplexity for “best crm for small sales teams”\./);
    assert.match(actions[1], /^Pipedrive is named by ChatGPT but not by Perplexity for “crm with visual sales pipeline”\./);
    // The branded prompt ("pipedrive pricing") never becomes an action.
    assert.ok(actions.every((a) => !a.includes('pipedrive pricing')));
  });

  it('drops SEO page rows when the report has no Search Console data', () => {
    const out = reportService.presentReportData(oldPipedriveData());
    assert.equal(out.opportunities, null);
    const withGsc = reportService.presentReportData({ ...oldPipedriveData(), gsc: { clicks: 5 } });
    assert.equal(withGsc.opportunities.length, 1);
  });

  it('never mutates the stored data', () => {
    const data = oldPipedriveData();
    reportService.presentReportData(data);
    assert.deepEqual(data, oldPipedriveData());
  });

  it('leaves a new snapshot as generated', () => {
    const action = 'Pipedrive is not mentioned by ChatGPT for “best crm”. Next step: publish a page that answers this question directly. AI answers then have a source that names Pipedrive.';
    const data = {
      workspaceName: 'My Workspace',
      reportTitle: 'Pipedrive',
      tracker: { monitorsDetail: [{ name: 'Pipedrive AI Visibility', domain: 'pipedrive.com', brandName: 'Pipedrive' }], promptSuggestions: [action] },
      gsc: null,
      opportunities: null,
    };
    assert.deepEqual(reportService.presentReportData(data), data);
  });

  it('keeps a chosen workspace name and adds no title when nothing names the report', () => {
    const chosen = reportService.presentReportData({ workspaceName: 'Acme SEO', tracker: oldPipedriveData().tracker });
    assert.equal(chosen.reportTitle, undefined); // the page shows workspaceName "Acme SEO"
    const bare = reportService.presentReportData({ commentary: 'hi' });
    assert.deepEqual(bare, { commentary: 'hi' });
  });
});

describe('reportTitleFor with snapshots that predate brandName', () => {
  it('spells the domain label the way the monitor name does, else capitalises it', () => {
    const t = (m) => reportService.reportTitleFor('My Workspace', { monitorsDetail: [m] });
    assert.equal(t({ name: 'Pipedrive AI Visibility', domain: 'pipedrive.com' }), 'Pipedrive');
    assert.equal(t({ name: 'HubSpot watch', domain: 'https://www.hubspot.com/' }), 'HubSpot');
    assert.equal(t({ name: 'Main monitor', domain: 'monday.com' }), 'Monday');
    assert.equal(t({ name: 'Brand only', domain: '' }), 'Brand only');
  });
});

describe('read paths serve the presented data', () => {
  const originals = {};
  beforeEach(() => {
    originals.findOne = ReportSnapshot.findOne;
    originals.findById = ReportSnapshot.findById;
    originals.findValidByToken = ReportShare.findValidByToken;
    originals.findByToken = ReportShare.findByToken;
    originals.getBrandForOrg = brandService.getBrandForOrg;
    originals.wsFindById = Workspace.findById;
  });
  afterEach(() => {
    ReportSnapshot.findOne = originals.findOne;
    ReportSnapshot.findById = originals.findById;
    ReportShare.findValidByToken = originals.findValidByToken;
    ReportShare.findByToken = originals.findByToken;
    brandService.getBrandForOrg = originals.getBrandForOrg;
    Workspace.findById = originals.wsFindById;
  });

  it('in-app GET /reports/:period: cover "Pipedrive", AI actions only', async () => {
    const snap = { _id: new ObjectId(), period: '2026-12', generatedAt: new Date('2026-12-06T16:02:00Z'), data: oldPipedriveData() };
    ReportSnapshot.findOne = async () => snap;
    const res = { statusCode: 200, body: null };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (b) => { res.body = b; return res; };
    await reportController.getReport({ params: { period: '2026-12' }, workspace: { _id: new ObjectId() } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.report.reportTitle, 'Pipedrive');
    assert.equal(res.body.report.period, '2026-12');
    assert.ok(res.body.report.tracker.promptSuggestions.every((a) => a.includes('Next step:')));
    assert.equal(res.body.report.opportunities, null);
  });

  it('public link (and the PDF, which renders it): same title and actions', async () => {
    const snap = { _id: new ObjectId(), period: '2026-12', generatedAt: new Date('2026-12-06T16:02:00Z'), organizationId: null, data: oldPipedriveData() };
    // internal: true (the PDF renderer's own token) skips the open counter.
    // crq: the resolver reads the row in its TTL window (findByToken) and
    // classifies it (live / revoked / expired) itself.
    ReportShare.findByToken = async () => ({ _id: new ObjectId(), reportId: snap._id, workspaceId: new ObjectId(), internal: true });
    // The share's workspace still exists (an org-less legacy workspace).
    Workspace.findById = () => ({ select: () => ({ lean: async () => ({ organizationId: null }) }) });
    ReportSnapshot.findById = () => ({ lean: async () => snap });
    brandService.getBrandForOrg = async () => ({ brand: {} });
    const { report } = await reportService.resolvePublicReport('raw-token');
    assert.equal(report.reportTitle, 'Pipedrive');
    assert.equal(report.workspaceName, 'My Workspace');
    assert.ok(report.tracker.promptSuggestions.length >= 2);
    assert.ok(report.tracker.promptSuggestions.every((a) => a.includes('Next step:')));
    assert.equal(report.opportunities, null);
  });
});

describe('trend points use the score the scan recorded (dashboard parity, T13)', () => {
  const scan = (recorded) => ({
    completedAt: new Date('2026-12-07T14:51:00Z'),
    ...(recorded ? { recorded } : {}),
    results: [
      { promptId: 'a', platforms: [{ platformId: 'chatgpt', mentioned: true, position: 1 }] },
      { promptId: 'b', platforms: [{ platformId: 'chatgpt', mentioned: false }] },
    ],
    competitorResults: [],
  });
  // UX audit (score lane, D1): only a score recorded with the current method
  // is trusted; the fixture records one (test report v3: the version is read
  // from the module; the literal 2 became an older method when H1 moved it to 3).
  it('prefers recorded.visibility; older scans keep the computed value', () => {
    const withRec = reportService._scanTrendPoint(scan({ visibility: 66, scoreVersion: require('../src/services/aiTrackerVisibility').SCORE_VERSION }), { activeIds: new Set(['a']) });
    assert.equal(withRec.visibility, 66);
    const without = reportService._scanTrendPoint(scan(null), { activeIds: new Set(['a']) });
    assert.notEqual(without.visibility, 66);
    assert.equal(typeof without.visibility, 'number');
  });

  // UX audit review: a score recorded before score version 2 (pooled, no
  // scoreVersion) is recomputed, with the value the dashboard chart shows.
  it('a recorded score with no version is recomputed with the dashboard value', () => {
    const { computeTrendData } = require('../src/controllers/aiTrackerController').__test;
    const old = scan({ visibility: 66 });
    const point = reportService._scanTrendPoint(old, { activeIds: new Set(['a']) });
    const [dash] = computeTrendData([old], null, new Set(['a']));
    assert.equal(point.visibility, 70); // prompt a: mentioned 1st, not cited
    assert.equal(point.visibility, dash.recordedValue);
  });
});
