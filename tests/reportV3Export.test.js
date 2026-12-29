/**
 * Client Reports v3 (SPEC-V3 section 8): exports.
 *
 *  - GET /reports/:period/png?designId=&page=: one design page as a 2x PNG
 *    through the PDF pipeline (internal token, print media, the nth printed
 *    `.rb-print-page` box), its file name "<client>-<period>-page-<n>.png",
 *    every refusal;
 *  - the report's own client name (params.client) names the signed-in PDF,
 *    the public PDF and the link title (the tab and the PDF title), for a
 *    period link with a design, a design link (its published doc) and a
 *    monthly email link (its frozen doc).
 *
 * Real in-memory MongoDB; puppeteer is faked.
 */
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

// ── Fake puppeteer ──
const pptr = { calls: [], boxes: 0, resolved: null, hang: false, killed: 0 };
const fakePuppeteer = {
  executablePath: async () => process.execPath,
  launch: async () => ({
    newPage: async () => ({
      on: () => {},
      setRequestInterception: async () => {},
      setViewport: async (v) => {
        pptr.calls.push(['setViewport', v]);
      },
      emulateMediaType: async (t) => {
        pptr.calls.push(['emulateMediaType', t]);
      },
      goto: async (url) => {
        pptr.calls.push(['goto', url.replace(/\/r\/[0-9a-f]{64}/, '/r/<token>')]);
        // The renderer's own page load: resolves the internal token.
        pptr.resolved = await reportService.resolvePublicReport(url.split('/r/')[1].split('?')[0]);
      },
      waitForSelector: async () => {},
      $eval: async () => 'ready',
      $$: async (sel) => {
        pptr.calls.push(['$$', sel]);
        return Array.from({ length: pptr.boxes }, (_, i) => ({
          screenshot: async (opts) => {
            pptr.calls.push(['screenshot', i, opts]);
            if (pptr.hang) return new Promise(() => {});
            return new Uint8Array([0x89, 0x50, 0x4e, 0x47, i]);
          },
        }));
      },
      pdf: async () => new Uint8Array([0x25, 0x50, 0x44, 0x46]),
    }),
    close: async () => (pptr.hang ? new Promise(() => {}) : undefined),
    process: () => ({ kill: () => { pptr.killed += 1; } }),
  }),
};
const realModuleLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'puppeteer') return fakePuppeteer;
  return realModuleLoad.call(this, request, ...rest);
};

const ReportSnapshot = require('../src/models/ReportSnapshot');
const ReportShare = require('../src/models/ReportShare');
const ReportDesign = require('../src/models/ReportDesign');
const Workspace = require('../src/models/Workspace');
const Organization = require('../src/models/Organization');
const reportService = require('../src/services/reportService');
const reportDesignService = require('../src/services/reportDesignService');
const reportPdfService = require('../src/services/reportPdfService');
const reportController = require('../src/controllers/reportController');
const brandService = require('../src/services/brandService');
const domainService = require('../src/services/domainService');
const observeController = require('../src/controllers/observeController');

const WS = new mongoose.Types.ObjectId();
const OTHER_WS = new mongoose.Types.ObjectId();
const ORG = new mongoose.Types.ObjectId();
const USER = new mongoose.Types.ObjectId();

const env = {};
const real = {
  getBrandForOrg: brandService.getBrandForOrg,
  resolveBaseUrl: domainService.resolveBaseUrl,
  recordObservation: observeController.recordObservation,
  generatePdf: reportPdfService.generatePdf,
};

before(async () => {
  await connect();
  await Promise.all([ReportSnapshot.init(), ReportShare.init(), ReportDesign.init()]);
  for (const k of ['APP_URL', 'PUPPETEER_EXECUTABLE_PATH']) env[k] = process.env[k];
  process.env.APP_URL = 'https://app.example.test';
  process.env.PUPPETEER_EXECUTABLE_PATH = process.execPath;
});
after(async () => {
  Module._load = realModuleLoad;
  for (const k of Object.keys(env)) {
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  await disconnect();
});
beforeEach(async () => {
  await clear();
  await Organization.collection.insertOne({ _id: ORG, name: 'Agency', lifecycleStatus: 'active' });
  await Workspace.collection.insertMany([
    { _id: WS, name: 'Pipedrive', organizationId: ORG, workspaceNumber: 7 },
    { _id: OTHER_WS, name: 'Other', organizationId: ORG, workspaceNumber: 8 },
  ]);
  pptr.calls = [];
  pptr.boxes = 0;
  pptr.resolved = null;
  reportService._resetPasswordAttempts();
  brandService.getBrandForOrg = async () => ({ brand: { productName: 'Agency', primaryColor: '#123456', isCustom: true } });
  domainService.resolveBaseUrl = async () => 'https://agency.example';
  observeController.recordObservation = () => {};
});
afterEach(() => {
  brandService.getBrandForOrg = real.getBrandForOrg;
  domainService.resolveBaseUrl = real.resolveBaseUrl;
  observeController.recordObservation = real.recordObservation;
  reportPdfService.generatePdf = real.generatePdf;
});

// ─── Fixtures ────────────────────────────────────────────────────

const ASSET = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345';
const docWith = ({ client = 'Acme Corp', recipe = true } = {}) =>
  reportDesignService.sanitizeDoc({
    format: 'a4-portrait',
    pages: [
      { id: 'cover', blocks: [{ id: 'h', type: 'heading', props: { text: '{{client}}' } }], backgroundImage: { assetId: ASSET, tone: 'dark' } },
      { id: 'search', blocks: [{ id: 'k', type: 'kpi' }] },
      // Wave 3 (INT-5): the field reaches the public doc because a visible text uses it.
      { id: 'close', blocks: [{ id: 't', type: 'text', props: { text: 'Thanks. Your contact: {{contact}}' } }] },
    ],
    ...(client !== null && { params: { client, preparedFor: 'Dana Lee', goals: [{ metric: 'gsc.clicks', target: 100 }], fields: [{ key: 'contact', label: 'Internal label', value: 'Dana' }] } }),
    ...(recipe && { recipe: { scenario: 'monthly', style: 'clean', detail: 'standard', sections: ['summary'] } }),
  });

async function seedSnapshot(period = '2026-11', { workspaceId = WS } = {}) {
  return ReportSnapshot.create({
    workspaceId,
    organizationId: ORG,
    period,
    generatedAt: new Date('2026-12-01T03:30:00Z'),
    data: { workspaceName: 'Pipedrive', commentary: '', content: { total: 4 }, tracker: null, gsc: null },
  });
}

async function seedDesign({ workspaceId = WS, doc = docWith(), published = null } = {}) {
  const { insertedId } = await ReportDesign.collection.insertOne({
    workspaceId,
    organizationId: ORG,
    name: 'Client deck',
    version: 2,
    isDefault: false,
    noteSync: true,
    notes: {},
    doc,
    published,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  return String(insertedId);
}

function mkRes() {
  const res = { statusCode: 200, body: null, headers: {}, sent: null };
  res.status = (c) => {
    res.statusCode = c;
    return res;
  };
  res.json = (b) => {
    res.body = b;
    return res;
  };
  res.setHeader = (k, v) => {
    res.headers[k.toLowerCase()] = v;
  };
  res.send = (b) => {
    res.sent = b;
    return res;
  };
  return res;
}

async function wsCall(handler, { period = '2026-11', query = {}, workspace } = {}) {
  const res = mkRes();
  await reportController[handler](
    {
      workspace: workspace || { _id: WS, organizationId: ORG, workspaceNumber: 7, name: 'Pipedrive' },
      params: { workspaceNumber: '7', period },
      query,
      body: {},
      user: { userId: String(USER) },
    },
    res
  );
  return res;
}

// ─── PNG ─────────────────────────────────────────────────────────

describe('GET /reports/:period/png (one page as a 2x PNG)', () => {
  it('screenshots the nth PRINTED page box at 2x with print media; named after the client', async () => {
    await seedSnapshot();
    const designId = await seedDesign();
    pptr.boxes = 2; // "search" has no data this month: the print shows cover and close
    const res = await wsCall('downloadPng', { query: { designId, page: '2' } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.headers['content-type'], 'image/png');
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['content-disposition'], 'attachment; filename="Acme-Corp-2026-11-page-2.png"');
    assert.deepStrictEqual([...res.sent], [0x89, 0x50, 0x4e, 0x47, 1], 'the second printed box');
    assert.deepStrictEqual(pptr.calls, [
      ['setViewport', { width: 794, height: 1123, deviceScaleFactor: 2 }],
      ['emulateMediaType', 'print'],
      ['goto', 'https://app.example.test/r/<token>?pdf=1'],
      ['$$', '.rb-print-page'],
      ['screenshot', 1, { type: 'png', omitBackground: false }],
    ]);
    // The renderer loaded the design's public doc: params and page art, no recipe.
    const doc = pptr.resolved.design.doc;
    assert.equal(doc.params.client, 'Acme Corp');
    assert.equal(doc.params.fields[0].label, '');
    assert.equal(doc.pages[0].backgroundImage.assetId, ASSET);
    assert.ok(!('recipe' in doc));
    assert.equal(await ReportShare.countDocuments({ internal: true }), 0, 'the internal token is deleted');
  });

  it('a page past the last printed one answers 404 page_not_found; page defaults to 1; the workspace name without a client', async () => {
    await seedSnapshot();
    const designId = await seedDesign({ doc: docWith({ client: null }) });
    pptr.boxes = 2;
    const third = await wsCall('downloadPng', { query: { designId, page: '3' } });
    assert.deepStrictEqual([third.statusCode, third.body], [404, { error: 'This page is not in the report.', code: 'page_not_found' }]);
    assert.equal(await ReportShare.countDocuments({ internal: true }), 0, 'cleaned up after a refusal too');
    const first = await wsCall('downloadPng', { query: { designId } });
    assert.deepStrictEqual([...first.sent], [0x89, 0x50, 0x4e, 0x47, 0]);
    assert.equal(first.headers['content-disposition'], 'attachment; filename="Pipedrive-2026-11-page-1.png"');
  });

  it('refusals: no design, a bad page, more pages than the design has, another workspace\'s design, a malformed id, no report', async () => {
    await seedSnapshot();
    const designId = await seedDesign();
    const otherId = await seedDesign({ workspaceId: OTHER_WS });
    pptr.boxes = 3;

    const none = await wsCall('downloadPng', { query: {} });
    assert.deepStrictEqual([none.statusCode, none.body.code], [400, 'design_required']);
    for (const page of ['0', 'abc', '1.5', '-1', '1e1', ' 2', ['1', '2']]) {
      const r = await wsCall('downloadPng', { query: { designId, page } });
      assert.deepStrictEqual([r.statusCode, r.body.code], [400, 'invalid_page'], String(page));
      assert.doesNotMatch(r.body.error, /[—;]/);
    }
    const four = await wsCall('downloadPng', { query: { designId, page: '4' } });
    assert.deepStrictEqual([four.statusCode, four.body.code], [404, 'page_not_found']);
    assert.equal((await wsCall('downloadPng', { query: { designId: otherId } })).statusCode, 404);
    assert.equal((await wsCall('downloadPng', { query: { designId: 'nope' } })).statusCode, 400);
    assert.equal((await wsCall('downloadPng', { period: '2026-10', query: { designId } })).statusCode, 404);
    assert.equal((await wsCall('downloadPng', { period: 'bad', query: { designId } })).statusCode, 400);
    assert.equal(pptr.calls.length, 0, 'the renderer never ran');
  });

  it('renderer errors keep their status; busy (429) says exports, not PDF, with Retry-After', async () => {
    await seedSnapshot();
    const designId = await seedDesign();
    const realPng = reportPdfService.generatePng;
    try {
      reportPdfService.generatePng = async () => {
        throw Object.assign(new Error('PDF generation busy. Try again shortly.'), { status: 429 });
      };
      const res = await wsCall('downloadPng', { query: { designId } });
      assert.equal(res.statusCode, 429);
      assert.deepStrictEqual(res.body, { error: 'Exports are busy. Try again in a minute.', code: 'busy' });
      assert.equal(res.headers['retry-after'], '30');
      reportPdfService.generatePng = async () => {
        throw Object.assign(new Error('The PDF took too long to render. Try again in a minute.'), { status: 504 });
      };
      assert.equal((await wsCall('downloadPng', { query: { designId } })).statusCode, 504);
    } finally {
      reportPdfService.generatePng = realPng;
    }
  });

  it('a picture that never comes ends in plain words and frees its slot', async () => {
    await seedSnapshot();
    const designId = await seedDesign();
    const real = { ...reportPdfService._limits };
    Object.assign(reportPdfService._limits, { screenshotMs: 20, closeMs: 20 });
    Object.assign(pptr, { hang: true, boxes: 1 });
    try {
      // More tries than there are slots: a held slot would answer 429.
      for (let i = 0; i < 3; i += 1) {
        const res = await wsCall('downloadPng', { query: { designId } });
        assert.deepStrictEqual([res.statusCode, res.body], [504, { error: 'The picture could not be made. Try again, or download the SVG.', code: 'png_failed' }]);
      }
      assert.equal(pptr.killed, 3, 'a Chrome that does not close is ended');
    } finally {
      pptr.hang = false;
      Object.assign(reportPdfService._limits, real);
    }
    assert.equal((await wsCall('downloadPng', { query: { designId } })).statusCode, 200);
  });

  it('generatePng needs a design', async () => {
    await assert.rejects(reportPdfService.generatePng(new mongoose.Types.ObjectId(), {}), (e) => e.status === 400);
  });
});

// ─── The report's own client name ────────────────────────────────

describe('params.client names the PDF and the link title', () => {
  it('signed-in PDF: "<client>-<period>.pdf" with params.client, else the old name', async () => {
    await seedSnapshot();
    const withClient = await seedDesign();
    const without = await seedDesign({ doc: docWith({ client: null }) });
    reportPdfService.generatePdf = async () => Buffer.from('%PDF');
    const a = await wsCall('downloadPdf', { query: { designId: withClient } });
    assert.equal(a.headers['content-disposition'], 'attachment; filename="Acme-Corp-2026-11.pdf"');
    const b = await wsCall('downloadPdf', { query: { designId: without } });
    assert.equal(b.headers['content-disposition'], 'attachment; filename="report-7-2026-11.pdf"');
    const classic = await wsCall('downloadPdf', { query: {} });
    assert.equal(classic.headers['content-disposition'], 'attachment; filename="report-7-2026-11.pdf"');
  });

  it('a period link with a design: the public PDF file name and the link title use the design\'s client name', async () => {
    const snap = await seedSnapshot();
    const designId = await seedDesign({ doc: docWith({ client: '  Fern & Co  ' }) });
    const { rawToken } = await reportService.rotateShare(snap._id, { designId });
    const target = await reportService.resolvePublicPdf(rawToken);
    assert.equal(target.clientName, 'Fern & Co');
    reportPdfService.generatePdf = async () => Buffer.from('%PDF');
    const res = mkRes();
    await reportController.publicReportPdf({ params: { token: rawToken }, headers: {} }, res);
    assert.equal(res.headers['content-disposition'], 'attachment; filename="Fern-Co-2026-11.pdf"');
    const meta = await reportService.resolvePublicReportMeta(rawToken);
    assert.equal(meta.title, 'Fern & Co · November 2026 report');

    // Without params.client: the old name.
    await ReportDesign.updateOne({ _id: designId }, { $unset: { 'doc.params': '' } });
    assert.equal((await reportService.resolvePublicReportMeta(rawToken)).title, 'Pipedrive · November 2026 report');
    assert.equal((await reportService.resolvePublicPdf(rawToken)).clientName, 'Pipedrive');
  });

  it('a design link uses its PUBLISHED doc\'s client name, not the live draft\'s', async () => {
    await seedSnapshot('2026-10');
    const designId = await seedDesign({
      doc: docWith({ client: 'Draft name' }),
      published: { doc: docWith({ client: 'Published name' }), period: '2026-10', note: '', at: new Date('2026-11-02T00:00:00Z'), version: 2 },
    });
    const { share } = await reportService.createDesignShare({ workspaceId: WS, organizationId: ORG, designId, expiresInDays: 90 });
    const token = share.url.split('/r/')[1];
    assert.equal((await reportService.resolvePublicReportMeta(token)).title, 'Published name · October 2026 report');
    assert.equal((await reportService.resolvePublicPdf(token)).clientName, 'Published name');
  });

  it('a monthly email link uses the doc it froze; a password link never shows a client name', async () => {
    const snap = await seedSnapshot();
    const designId = await seedDesign({ doc: docWith({ client: 'Live name' }) });
    const frozen = { doc: reportDesignService.publicDoc(docWith({ client: 'Sent name' })), note: '', at: new Date() };
    const { rawToken } = await reportService.rotateShare(snap._id, { designId, frozen });
    assert.equal((await reportService.resolvePublicReportMeta(rawToken)).title, 'Sent name · November 2026 report');
    assert.equal((await reportService.resolvePublicPdf(rawToken)).clientName, 'Sent name');

    const designId2 = await seedDesign({
      doc: docWith({ client: 'Secret client' }),
      published: { doc: docWith({ client: 'Secret client' }), period: '2026-11', note: '', at: new Date(), version: 2 },
    });
    const { share } = await reportService.createDesignShare({ workspaceId: WS, organizationId: ORG, designId: designId2, expiresInDays: 90, password: 'pw-12345' });
    const meta = await reportService.resolvePublicReportMeta(share.url.split('/r/')[1]);
    assert.equal(meta.title, 'Agency report');
  });
});
