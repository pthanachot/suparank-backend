/**
 * Phase 18B — data export serialisation (exportService).
 *
 * Verifies the per-workspace and per-org file layouts, the content triple
 * (MD/HTML/JSON), block→HTML rendering (incl. list grouping), the manifest
 * counts, and that the archive builders emit a real tar.gz. Models mocked.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');

const exportService = require('../src/services/exportService');
const Content = require('../src/models/Content');
const AiTracker = require('../src/models/AiTracker');
const AiTrackerPrompt = require('../src/models/AiTrackerPrompt');
const AiTrackerScan = require('../src/models/AiTrackerScan');
const ReportSnapshot = require('../src/models/ReportSnapshot');
const ReportDesign = require('../src/models/ReportDesign');
const KeywordResearchHistory = require('../src/models/KeywordResearchHistory');
const BrandVoice = require('../src/models/BrandVoice');
const Workspace = require('../src/models/Workspace');
const Organization = require('../src/models/Organization');
const AgencyPlan = require('../src/models/AgencyPlan');
const ClientSubscription = require('../src/models/ClientSubscription');
const OrgReportTemplate = require('../src/models/OrgReportTemplate');
const brandService = require('../src/services/brandService');

// chainable query mock: .select().sort().lean() all resolve to `val`
function q(val) { const o = { select() { return o; }, sort() { return o; }, lean: async () => val }; return o; }

const content = {
  _id: 'c1', workspaceId: 'ws1', contentNumber: 1, title: 'My Post', slug: 'my-post',
  blocks: [
    { type: 'h2', text: 'Intro' },
    { type: 'p', text: 'Hello <strong>world</strong>' },
    { type: 'li', text: 'one' },
    { type: 'li', text: 'two' },
  ],
};
const tracker = { _id: 't1', workspaceId: 'ws1', name: 'Brand Watch', domain: 'acme.com' };
const report = { _id: 'r1', workspaceId: 'ws1', period: '2026-06', data: { visibility: 42 } };
const reportDesign = { _id: 'd1', workspaceId: 'ws1', name: 'Monthly SEO', doc: { schemaVersion: 1, pages: [] } };
const ws = { _id: 'ws1', workspaceNumber: 7, name: 'Acme Client', organizationId: 'org1' };
const org = { _id: 'org1', name: 'Acme Agency', slug: 'acme', ownerId: 'owner1' };

// wl-fix LIFE-14: the export now also reads these collections. Default empty.
const EXTRA_MODELS = {
  AiTrackerCompetitor: require('../src/models/AiTrackerCompetitor'),
  Avatar: require('../src/models/Avatar'),
  Site: require('../src/models/Site'),
  Sitemap: require('../src/models/Sitemap'),
  OrgMember: require('../src/models/OrgMember'),
  WorkspaceMember: require('../src/models/WorkspaceMember'),
  Invite: require('../src/models/Invite'),
  TriggerableEmailTemplate: require('../src/models/TriggerableEmailTemplate'),
  Domain: require('../src/models/Domain'),
  User: require('../src/models/User'),
  // AI Visits (aiv/SPEC.md D13).
  AiVisitSite: require('../src/models/AiVisitSite'),
  AiVisitDay: require('../src/models/AiVisitDay'),
  // AI Search Clusters (kc/SPEC.md D4).
  AiSearchClusterRun: require('../src/models/AiSearchClusterRun'),
  // Client Dashboard.
  ClientDashboard: require('../src/models/ClientDashboard'),
  DashboardShare: require('../src/models/DashboardShare'),
  DashboardSchedule: require('../src/models/DashboardSchedule'),
  DashboardMail: require('../src/models/DashboardMail'),
  // AI Audits (aud/SPEC.md): org-scoped, no workspace.
  VisibilityAuditPage: require('../src/models/VisibilityAuditPage'),
  VisibilityAudit: require('../src/models/VisibilityAudit'),
  VisibilityAuditLead: require('../src/models/VisibilityAuditLead'),
};

const real = {};
beforeEach(() => {
  real.extra = {};
  for (const [k, M] of Object.entries(EXTRA_MODELS)) { real.extra[k] = M.find; M.find = () => q([]); }
  real.contentFind = Content.find; real.trFind = AiTracker.find; real.prFind = AiTrackerPrompt.find;
  real.scanFind = AiTrackerScan.find; real.repFind = ReportSnapshot.find; real.kwFind = KeywordResearchHistory.find;
  real.bvFind = BrandVoice.find; real.wsFindById = Workspace.findById; real.wsFind = Workspace.find;
  real.orgFindById = Organization.findById; real.planFind = AgencyPlan.find; real.subFind = ClientSubscription.find;
  real.brandFor = brandService.getBrandForOrg;
  real.designFind = ReportDesign.find;
  ReportDesign.find = () => q([reportDesign]);
  // Report Builder agency templates (org-level).
  real.templateFind = OrgReportTemplate.find;
  OrgReportTemplate.find = (f) => q(f && f.organizationId === 'org1'
    ? [{ _id: 'tpl1', organizationId: 'org1', name: 'Agency Monthly', doc: { schemaVersion: 1, pages: [] } }]
    : []);
  // Threads P5: conversations ride the bundle now — default empty.
  const AiThread = require('../src/models/AiThread');
  const AiThreadMessage = require('../src/models/AiThreadMessage');
  real.threadFind = AiThread.find; real.threadMsgFind = AiThreadMessage.find;
  AiThread.find = () => q([]);
  AiThreadMessage.find = () => q([]);

  // Filter-aware (Threads P5 review): the service queries unlocked bodies and
  // locked ids separately — a filter-blind stub would double-count content.
  Content.find = (f) => q(f && f.locked === true ? [] : [content]);
  AiTracker.find = () => q([tracker]);
  AiTrackerPrompt.find = () => q([{ _id: 'p1', trackerId: 't1', prompt: 'best crm?' }]);
  AiTrackerScan.find = () => q([{ _id: 's1', trackerId: 't1', status: 'completed' }]);
  ReportSnapshot.find = () => q([report]);
  KeywordResearchHistory.find = () => q([]);
  BrandVoice.find = () => q([]);
  Workspace.findById = () => q(ws);
  Workspace.find = () => q([ws]);
  Organization.findById = () => q(org);
  AgencyPlan.find = () => q([{ _id: 'pl1', name: 'Starter', organizationId: 'org1' }]);
  ClientSubscription.find = () => q([{ _id: 'cs1', organizationId: 'org1', status: 'active' }]);
  brandService.getBrandForOrg = async () => ({ config: { brandName: 'Acme' } });
});

afterEach(() => {
  for (const [k, M] of Object.entries(EXTRA_MODELS)) M.find = real.extra[k];
  Content.find = real.contentFind; AiTracker.find = real.trFind; AiTrackerPrompt.find = real.prFind;
  AiTrackerScan.find = real.scanFind; ReportSnapshot.find = real.repFind; KeywordResearchHistory.find = real.kwFind;
  BrandVoice.find = real.bvFind; Workspace.findById = real.wsFindById; Workspace.find = real.wsFind;
  Organization.findById = real.orgFindById; AgencyPlan.find = real.planFind; ClientSubscription.find = real.subFind;
  brandService.getBrandForOrg = real.brandFor;
  ReportDesign.find = real.designFind;
  OrgReportTemplate.find = real.templateFind;
  require('../src/models/AiThread').find = real.threadFind;
  require('../src/models/AiThreadMessage').find = real.threadMsgFind;
});

const names = (entries) => entries.map((e) => e.name);
const byName = (entries, n) => entries.find((e) => e.name === n)?.data;

describe('serializeWorkspace', () => {
  it('emits content as MD + HTML + JSON, tracker history, reports, and a manifest', async () => {
    const entries = await exportService.serializeWorkspace('ws1');
    const n = names(entries);
    assert.ok(n.includes('content/1-my-post.md'));
    assert.ok(n.includes('content/1-my-post.html'));
    assert.ok(n.includes('content/1-my-post.json'));
    assert.ok(n.includes('ai-tracker/brand-watch-t1/tracker.json'));
    assert.ok(n.includes('ai-tracker/brand-watch-t1/prompts.json'));
    assert.ok(n.includes('ai-tracker/brand-watch-t1/scans.json'));
    assert.ok(n.includes('reports/2026-06.json'));
    assert.ok(n.includes('report-designs/monthly-seo-d1.json'), 'Report Builder designs export');
    assert.ok(n.includes('manifest.json'));
  });

  it('Markdown carries the title + block text', async () => {
    const entries = await exportService.serializeWorkspace('ws1');
    const md = byName(entries, 'content/1-my-post.md');
    assert.ok(md.includes('# My Post'));
    assert.ok(md.includes('Intro'));
  });

  it('HTML is a full document and groups consecutive list items into <ul>', async () => {
    const entries = await exportService.serializeWorkspace('ws1');
    const html = byName(entries, 'content/1-my-post.html');
    assert.ok(html.startsWith('<!doctype html>'));
    assert.ok(html.includes('<h2>Intro</h2>'));
    assert.ok(/<ul>\s*<li>one<\/li>\s*<li>two<\/li>\s*<\/ul>/.test(html), 'list items grouped');
  });

  it('HTML tables use tableData.headers for <th> (not the first data row) and tolerate null rows', async () => {
    const tblContent = {
      _id: 'c2', workspaceId: 'ws1', contentNumber: 2, title: 'Pricing', slug: 'pricing',
      blocks: [
        { type: 'table', tableData: { headers: ['Name', 'Price'], rows: [['Apple', '1'], null, ['Banana', '2']] } },
      ],
    };
    Content.find = () => q([tblContent]);
    const entries = await exportService.serializeWorkspace('ws1');
    const html = byName(entries, 'content/2-pricing.html');
    assert.ok(html.includes('<th>Name</th><th>Price</th>'), 'real headers become <th>');
    assert.ok(html.includes('<td>Apple</td><td>1</td>'), 'first data row stays a data row');
    assert.ok(html.includes('<td>Banana</td><td>2</td>'), 'null row skipped, later rows intact');
    assert.ok(!html.includes('<th>Apple</th>'), 'a data cell is never promoted to a header');
  });

  it('does not crash on a null element in blocks[]', async () => {
    const badContent = {
      _id: 'c3', workspaceId: 'ws1', contentNumber: 3, title: 'Broken', slug: 'broken',
      blocks: [{ type: 'p', text: 'ok' }, null, { type: 'h2', text: 'still here' }],
    };
    Content.find = () => q([badContent]);
    const entries = await exportService.serializeWorkspace('ws1');
    const html = byName(entries, 'content/3-broken.html');
    const md = byName(entries, 'content/3-broken.md');
    assert.ok(html.includes('<h2>still here</h2>'), 'renders blocks after the null');
    assert.ok(md.includes('ok'), 'markdown path also survives the null');
  });

  it('manifest counts reflect the serialised data', async () => {
    const entries = await exportService.serializeWorkspace('ws1');
    const m = JSON.parse(byName(entries, 'manifest.json'));
    assert.equal(m.counts.content, 1);
    assert.equal(m.counts.aiTrackers, 1);
    assert.equal(m.counts.reports, 1);
    assert.equal(m.counts.reportDesigns, 1);
    assert.equal(m.workspace.name, 'Acme Client');
    assert.equal(m.counts.aiVisitSites, 0);
    assert.equal(m.readErrors, undefined, 'every optional read is stubbed');
  });

  it('AI Visits: tracked sites leave without key fields, day rollups follow, both counted', async () => {
    let selected = null;
    EXTRA_MODELS.AiVisitSite.find = (f) => {
      assert.deepEqual(f, { workspaceId: 'ws1' });
      const o = q([{ _id: 'av1', workspaceId: 'ws1', host: 'acme.com', recent: [] }]);
      o.select = (s) => { selected = s; return o; };
      return o;
    };
    EXTRA_MODELS.AiVisitDay.find = () => q([
      { siteId: 'av1', day: '2026-12-01', hits: 3, refs: 1, bots: { gptbot: { n: 3 } } },
      { siteId: 'av1', day: '2026-12-02', hits: 5, refs: 0, bots: { claudebot: { n: 5 } } },
    ]);
    const entries = await exportService.serializeWorkspace('ws1');
    for (const field of ['-secretHash', '-secretSealed', '-secretHint', '-publicKey']) {
      assert.ok(selected.split(' ').includes(field), `select drops ${field}`);
    }
    assert.equal(JSON.parse(byName(entries, 'ai-visits/sites.json'))[0].host, 'acme.com');
    assert.deepEqual(JSON.parse(byName(entries, 'ai-visits/days.json')).map((d) => d.hits), [3, 5]);
    const m = JSON.parse(byName(entries, 'manifest.json'));
    assert.equal(m.counts.aiVisitSites, 1);
    assert.equal(m.counts.aiVisitDays, 2);
    assert.ok(m.notIncluded.some((x) => /AI Visits/.test(x)));
  });

  it('AI Search Clusters: runs leave without the run token and the credit ledger id', async () => {
    let selected = null;
    EXTRA_MODELS.AiSearchClusterRun.find = (f) => {
      assert.deepEqual(f, { workspaceId: 'ws1' });
      const o = q([{ _id: 'run1', workspaceId: 'ws1', topic: 'crm for small business', status: 'done', clusters: [] }]);
      o.select = (sel) => { selected = sel; return o; };
      return o;
    };
    const entries = await exportService.serializeWorkspace('ws1');
    for (const field of ['-runToken', '-creditTxId']) {
      assert.ok(selected.split(' ').includes(field), `select drops ${field}`);
    }
    assert.equal(JSON.parse(byName(entries, 'search-clusters.json'))[0].topic, 'crm for small business');
    const m = JSON.parse(byName(entries, 'manifest.json'));
    assert.equal(m.readErrors, undefined);
  });

  it('prefix namespaces every entry (for org-level nesting)', async () => {
    const entries = await exportService.serializeWorkspace('ws1', 'workspaces/acme-ws1/');
    assert.ok(names(entries).every((x) => x.startsWith('workspaces/acme-ws1/')));
  });
});

describe('serializeOrg', () => {
  it('adds org-level files and nests each workspace', async () => {
    const entries = await exportService.serializeOrg('org1');
    const n = names(entries);
    assert.ok(n.includes('organization.json'));
    assert.ok(n.includes('agency-plans.json'));
    assert.ok(n.includes('client-subscriptions.json'));
    assert.ok(n.includes('brand-config.json'));
    assert.ok(n.includes('manifest.json'));
    assert.ok(n.some((x) => x.startsWith('workspaces/acme-client-ws1/') && x.endsWith('manifest.json')));
  });

  it('exports the agency report templates at the org level, counted in the manifest', async () => {
    const entries = await exportService.serializeOrg('org1');
    const tpl = byName(entries, 'report-templates/agency-monthly-tpl1.json');
    assert.ok(tpl, 'template file present');
    assert.equal(JSON.parse(tpl).name, 'Agency Monthly');
    assert.ok(!names(entries).some((x) => x.startsWith('workspaces/') && x.includes('report-templates/')),
      'templates are not nested under a workspace');
    const m = JSON.parse(byName(entries, 'manifest.json'));
    assert.equal(m.counts.reportTemplates, 1);
  });

  it('AI Audits: a lead that the agency deleted is not in the export', async () => {
    let asked = null;
    EXTRA_MODELS.VisibilityAuditLead.find = (f) => { asked = f; return q([{ _id: 'l1', host: 'kept.com' }]); };
    const entries = await exportService.serializeOrg('org1');
    // An emptied "do not contact" row stays in the database with deletedAt set.
    assert.deepEqual(asked, { organizationId: 'org1', deletedAt: null });
    assert.equal(JSON.parse(byName(entries, 'ai-audits/leads.json'))[0].host, 'kept.com');
  });
});

describe('archive builders', () => {
  it('exportWorkspaceArchive emits a gunzip-able tar.gz containing the manifest', async () => {
    const { filename, buffer } = await exportService.exportWorkspaceArchive('ws1');
    assert.ok(filename.endsWith('.tar.gz'));
    assert.equal(buffer[0], 0x1f); // gzip magic
    const tar = zlib.gunzipSync(buffer);
    assert.ok(tar.includes(Buffer.from('manifest.json')), 'archive contains the manifest');
  });
});
