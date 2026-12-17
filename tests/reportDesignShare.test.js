/**
 * Report Builder: designs on share links, PDFs, the public payload and the
 * monthly cron.
 *
 *  - ReportShare.designId is persisted by createShare / rotateShare (one live
 *    link per report still holds).
 *  - POST /reports/:period/share and GET /reports/:period/pdf take an
 *    optional designId: 400 malformed, 404 not in this workspace.
 *  - resolvePublicReport adds design: { doc } (re-sanitized, page names
 *    blanked, no design name; explicit allowlist, tenant-checked);
 *    missing/deleted/foreign -> no design key and the rest of the payload is
 *    unchanged.
 *  - reportPdfService forwards designId into its internal share, sets a
 *    one-page viewport and prints with preferCSSPageSize; without a design
 *    the print call is exactly today's A4 call. Every render intercepts
 *    requests (the handler is wired before goto with the frontend's origin);
 *    a design waits for domcontentloaded, the classic page for networkidle0;
 *    a puppeteer timeout answers 504. Puppeteer is faked.
 *  - (the monthly email's default design: tests/reportDelivery.test.js)
 *
 * Real (in-memory) MongoDB for the share/public/controller paths; stubbed
 * seams for puppeteer.
 */
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

// ── Fake puppeteer, installed before reportPdfService lazily requires it ──
// gotoOptions: the last goto's options. handlers: page.on listeners.
// onGoto: runs inside goto (the page's requests). gotoError / waitError:
// thrown by goto / waitForSelector.
const pptr = {
  calls: [], reportState: 'ready', shareAtGoto: null, gotoOptions: null, handlers: {},
  onGoto: null, gotoError: null, waitError: null,
};
const fakePage = () => ({
  on: (event, handler) => {
    pptr.handlers[event] = handler;
  },
  setRequestInterception: async (v) => {
    pptr.calls.push(['setRequestInterception', v]);
  },
  setViewport: async (v) => {
    pptr.calls.push(['setViewport', v]);
  },
  goto: async (url, opts) => {
    pptr.calls.push(['goto', url]);
    pptr.gotoOptions = opts;
    // The internal token must exist (with its design) while Chrome loads the page.
    pptr.shareAtGoto = await ReportShare.findOne({ internal: true }).lean();
    if (pptr.onGoto) await pptr.onGoto();
    if (pptr.gotoError) throw pptr.gotoError;
  },
  waitForSelector: async () => {
    if (pptr.waitError) throw pptr.waitError;
  },
  $eval: async () => pptr.reportState,
  pdf: async (opts) => {
    pptr.calls.push(['pdf', opts]);
    return new Uint8Array([0x25, 0x50, 0x44, 0x46]); // %PDF
  },
});
const fakePuppeteer = {
  executablePath: async () => process.execPath,
  launch: async () => ({
    newPage: async () => fakePage(),
    close: async () => {
      pptr.calls.push(['close']);
    },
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
const reportDesignController = require('../src/controllers/reportDesignController');
const brandService = require('../src/services/brandService');
const domainService = require('../src/services/domainService');
const auditService = require('../src/services/auditService');
const observeController = require('../src/controllers/observeController');

const WS = new mongoose.Types.ObjectId();
const OTHER_WS = new mongoose.Types.ObjectId();
const ORG = new mongoose.Types.ObjectId();
const USER = new mongoose.Types.ObjectId();
const PERIOD = '2026-11';

const env = {};
const real = {
  getBrandForOrg: brandService.getBrandForOrg,
  resolveBaseUrl: domainService.resolveBaseUrl,
  fromReq: auditService.fromReq,
  recordObservation: observeController.recordObservation,
};
let audits;

before(async () => {
  await connect();
  await Promise.all([ReportSnapshot.init(), ReportShare.init(), ReportDesign.init()]);
  env.APP_URL = process.env.APP_URL;
  env.PUPPETEER_EXECUTABLE_PATH = process.env.PUPPETEER_EXECUTABLE_PATH;
  process.env.APP_URL = 'https://app.example.test';
  process.env.PUPPETEER_EXECUTABLE_PATH = process.execPath;
});
after(async () => {
  Module._load = realModuleLoad;
  for (const k of ['APP_URL', 'PUPPETEER_EXECUTABLE_PATH']) {
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  await disconnect();
});
beforeEach(async () => {
  await clear();
  // resolvePublicReport reads the share's CURRENT workspace and org (BRD-12,
  // WSP-4): both must exist and the org must not be offboarded.
  await Organization.collection.insertOne({ _id: ORG, name: 'Agency', lifecycleStatus: 'active' });
  await Workspace.collection.insertMany([
    { _id: WS, name: 'Acme', organizationId: ORG, workspaceNumber: 7 },
    { _id: OTHER_WS, name: 'Other', organizationId: ORG, workspaceNumber: 8 },
  ]);
  audits = [];
  pptr.calls = [];
  pptr.reportState = 'ready';
  pptr.shareAtGoto = null;
  pptr.gotoOptions = null;
  pptr.handlers = {};
  pptr.onGoto = null;
  pptr.gotoError = null;
  pptr.waitError = null;
  brandService.getBrandForOrg = async () => ({ brand: { productName: 'Agency', primaryColor: '#123456', hideAttribution: true } });
  domainService.resolveBaseUrl = async () => 'https://agency.example';
  auditService.fromReq = (req, entry) => {
    audits.push(entry);
  };
  observeController.recordObservation = () => {};
});
afterEach(() => {
  brandService.getBrandForOrg = real.getBrandForOrg;
  domainService.resolveBaseUrl = real.resolveBaseUrl;
  auditService.fromReq = real.fromReq;
  observeController.recordObservation = real.recordObservation;
});

// ─── Fixtures ────────────────────────────────────────────────────

async function seedSnapshot(workspaceId = WS) {
  return ReportSnapshot.create({
    workspaceId,
    organizationId: ORG,
    period: PERIOD,
    generatedAt: new Date('2026-12-01T03:30:00Z'),
    data: {
      workspaceName: 'Acme',
      content: { total: 4, createdInPeriod: 1, avgScore: 81, scoredCount: 3, topContent: [] },
      tracker: null,
      gsc: null,
    },
  });
}

/** A design stored with a RAW (unsanitized) doc, to prove re-sanitizing on the way out. */
async function seedDesign({ workspaceId = WS, name = 'Client deck', format = 'slide-16x9' } = {}) {
  const { insertedId } = await ReportDesign.collection.insertOne({
    workspaceId,
    organizationId: ORG,
    name,
    templateKey: 'ai-visibility',
    isDefault: false,
    version: 3,
    createdBy: USER,
    updatedBy: USER,
    doc: {
      format,
      theme: { accent: '#abcdef', font: 'serif' },
      pages: [{ id: 'cover', name: 'Cover', blocks: [{ id: 'h', type: 'heading', x: -40, props: { text: 'Hi {{client}}', secret: 'x' } }, { id: 'old', type: 'retiredWidget' }] }],
    },
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  return ReportDesign.findById(insertedId).lean();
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

function req({ body, query = {}, workspace } = {}) {
  return {
    workspace: workspace || { _id: WS, organizationId: ORG, workspaceNumber: 7 },
    params: { workspaceNumber: '7', period: PERIOD },
    body,
    query,
    user: { userId: String(USER) },
  };
}

// ─── Service: createShare / rotateShare ─────────────────────────

describe('createShare / rotateShare designId', () => {
  it('createShare persists designId; default null', async () => {
    const snap = await seedSnapshot();
    const design = await seedDesign();
    const withDesign = await reportService.createShare(snap._id, { designId: design._id });
    const classic = await reportService.createShare(snap._id, {});
    assert.equal(String((await ReportShare.findById(withDesign.share._id).lean()).designId), String(design._id));
    assert.equal((await ReportShare.findById(classic.share._id).lean()).designId, null);
  });

  it('rotateShare passes designId through and still revokes the old link first', async () => {
    const snap = await seedSnapshot();
    const design = await seedDesign();
    const first = await reportService.rotateShare(snap._id, { createdBy: USER });
    const second = await reportService.rotateShare(snap._id, { createdBy: USER, designId: design._id });
    const live = await ReportShare.find({ reportId: snap._id }).lean();
    assert.equal(live.length, 1, 'one live link per report');
    assert.equal(String(live[0]._id), String(second.share._id));
    assert.equal(String(live[0].designId), String(design._id));
    assert.equal(await reportService.resolvePublicReport(first.rawToken), null, 'the old link is dead');
  });
});

// ─── Service: resolvePublicReport ───────────────────────────────

describe('resolvePublicReport design', () => {
  it('adds design { doc } only: re-sanitized, page names blanked; no design name, ids or authors cross', async () => {
    const snap = await seedSnapshot();
    const design = await seedDesign();
    const { rawToken } = await reportService.rotateShare(snap._id, { designId: design._id });

    const resolved = await reportService.resolvePublicReport(rawToken);
    assert.deepStrictEqual(Object.keys(resolved), ['report', 'brand', 'design']);
    assert.deepStrictEqual(Object.keys(resolved.design), ['doc']);
    const expected = reportDesignService.sanitizeDoc(design.doc);
    expected.pages = expected.pages.map((p) => ({ ...p, name: '' }));
    assert.deepStrictEqual(resolved.design.doc, expected);
    assert.deepStrictEqual(Object.keys(resolved.design.doc.pages[0]), ['id', 'name', 'background', 'blocks'], 'page shape unchanged');
    assert.ok(resolved.design.doc.pages.every((p) => p.name === ''), 'editor page labels stay private');
    assert.equal(resolved.design.doc.theme.accent, '#ABCDEF');
    assert.deepStrictEqual(resolved.design.doc.pages[0].blocks.map((b) => b.id), ['h'], 'unknown widget dropped');
    assert.equal(resolved.design.doc.pages[0].blocks[0].x, 0, 'geometry clamped');
    assert.ok(!('secret' in resolved.design.doc.pages[0].blocks[0].props), 'unknown prop dropped');

    const json = JSON.stringify(resolved);
    for (const id of [design._id, WS, ORG, USER, snap._id]) assert.ok(!json.includes(String(id)), `leaked ${id}`);
    assert.ok(!json.includes('ai-visibility'), 'templateKey stays private');
    assert.ok(!json.includes('Client deck'), 'the design name stays private');
    assert.ok(!json.includes('Cover'), 'the page name stays private');
  });

  it('getDesignForShare: { doc } only, every page name blank, the stored design untouched', async () => {
    const { insertedId } = await ReportDesign.collection.insertOne({
      workspaceId: WS,
      name: 'Fernway, churn risk',
      version: 1,
      doc: { format: 'a4-portrait', pages: [{ id: 'p1', name: 'Cover' }, { id: 'p2', name: 'Internal: do not show' }] },
    });
    const out = await reportDesignService.getDesignForShare(insertedId, WS);
    assert.deepStrictEqual(Object.keys(out), ['doc']);
    assert.deepStrictEqual(out.doc.pages.map((p) => [p.id, p.name]), [['p1', ''], ['p2', '']]);
    const stored = await ReportDesign.findById(insertedId).lean();
    assert.deepStrictEqual(stored.doc.pages.map((p) => p.name), ['Cover', 'Internal: do not show']);
    assert.equal(await reportDesignService.getDesignForShare(insertedId, OTHER_WS), null, 'tenant check');
  });

  it('canvas upgrade: hidden blocks, layer names, group ids and guides never reach the logged-out payload', async () => {
    const snap = await seedSnapshot();
    const { insertedId } = await ReportDesign.collection.insertOne({
      workspaceId: WS,
      name: 'Canvas deck',
      version: 1,
      doc: {
        format: 'a4-portrait',
        pages: [
          {
            id: 'p1',
            name: 'Cover',
            blocks: [
              { id: 'band', type: 'shape', locked: true, name: 'Agency only label', props: { fill: 'accent' } },
              { id: 'draft', type: 'text', hidden: true, props: { text: 'Internal draft note' } },
              { id: 'm1', type: 'shape', groupId: 'g_secret01' },
              { id: 'm2', type: 'icon', groupId: 'g_secret01', props: { glyph: 'trophy' } },
            ],
            guides: [{ axis: 'x', pos: 48 }, { axis: 'y', pos: 300 }],
          },
        ],
      },
    });
    const { rawToken } = await reportService.rotateShare(snap._id, { designId: insertedId });
    const resolved = await reportService.resolvePublicReport(rawToken);
    const page = resolved.design.doc.pages[0];
    assert.deepStrictEqual(Object.keys(page), ['id', 'name', 'background', 'blocks'], 'no guides key');
    assert.deepStrictEqual(page.blocks.map((b) => b.id), ['band', 'm1', 'm2'], 'hidden block dropped');
    for (const b of page.blocks) assert.ok(!('name' in b) && !('groupId' in b) && !('hidden' in b), b.id);
    assert.equal(page.blocks[0].locked, true, 'locked still crosses, as before');
    assert.equal(page.blocks[2].props.glyph, 'trophy');
    const json = JSON.stringify(resolved);
    for (const secret of ['Agency only label', 'Internal draft note', 'g_secret01', 'guides', 'Canvas deck']) {
      assert.ok(!json.includes(secret), `leaked ${secret}`);
    }
    // The stored design keeps everything for the editor.
    const stored = await ReportDesign.findById(insertedId).lean();
    assert.equal(stored.doc.pages[0].guides.length, 2);
    assert.equal(stored.doc.pages[0].blocks[1].hidden, true);
  });

  it('the rest of the payload is identical to a classic link', async () => {
    const snap = await seedSnapshot();
    const design = await seedDesign();
    const classic = await reportService.createShare(snap._id, {});
    const designed = await reportService.createShare(snap._id, { designId: design._id });
    const a = await reportService.resolvePublicReport(classic.rawToken);
    const b = await reportService.resolvePublicReport(designed.rawToken);
    assert.ok(!('design' in a), 'classic link: no design key');
    assert.deepStrictEqual(b.report, a.report);
    assert.deepStrictEqual(b.brand, a.brand);
  });

  // crq H3: deleting a report never silently changes what the client's link
  // shows (it used to fall back to the classic layout).
  it('a deleted design, or one from another workspace, answers 410 report_deleted with the brand (never the classic layout)', async () => {
    const snap = await seedSnapshot();
    const gone = await seedDesign();
    const foreign = await seedDesign({ workspaceId: OTHER_WS, name: 'Other tenant' });
    const s1 = await reportService.createShare(snap._id, { designId: gone._id });
    const s2 = await reportService.createShare(snap._id, { designId: foreign._id });
    await ReportDesign.deleteOne({ _id: gone._id });

    for (const { rawToken } of [s1, s2]) {
      await assert.rejects(reportService.resolvePublicReport(rawToken), (err) => {
        assert.equal(err.status, 410);
        assert.equal(err.code, 'report_deleted');
        assert.equal(err.brand.productName, 'Agency');
        assert.ok(!JSON.stringify(err.brand).includes('Other tenant'));
        return true;
      });
    }
  });

  it('a failing design lookup answers 503 (retry), never another layout', async () => {
    const snap = await seedSnapshot();
    const design = await seedDesign();
    const { rawToken } = await reportService.createShare(snap._id, { designId: design._id });
    const realGet = reportDesignService.getDesignForShare;
    const realError = console.error;
    reportDesignService.getDesignForShare = async () => {
      throw new Error('db hiccup');
    };
    console.error = () => {};
    try {
      await assert.rejects(reportService.resolvePublicReport(rawToken), (err) => err.status === 503 && err.code === 'REPORT_UNAVAILABLE');
    } finally {
      reportDesignService.getDesignForShare = realGet;
      console.error = realError;
    }
  });
});

// ─── Controller: share + PDF validation ─────────────────────────

describe('POST /reports/:period/share { designId }', () => {
  it('binds the link to a design of this workspace; response shape unchanged; audited', async () => {
    await seedSnapshot();
    const design = await seedDesign();
    const res = mkRes();
    await reportController.createShareLink(req({ body: { designId: String(design._id) } }), res);
    assert.equal(res.statusCode, 200);
    assert.deepStrictEqual(Object.keys(res.body), ['url', 'expiresAt']);
    assert.match(res.body.url, /^https:\/\/agency\.example\/r\/[0-9a-f]{64}$/);

    const shares = await ReportShare.find({}).lean();
    assert.equal(shares.length, 1);
    assert.equal(String(shares[0].designId), String(design._id));
    assert.equal(shares[0].internal, false);
    const audit = audits.find((a) => a.action === 'report.share');
    assert.equal(audit.meta.designId, String(design._id));

    const token = res.body.url.split('/r/')[1];
    const resolved = await reportService.resolvePublicReport(token);
    assert.deepStrictEqual(Object.keys(resolved.design), ['doc']);
    assert.equal(resolved.design.doc.format, 'slide-16x9');
  });

  it('no designId (absent body, {}, null, "") keeps the classic layout', async () => {
    await seedSnapshot();
    for (const body of [undefined, {}, { designId: null }, { designId: '' }]) {
      const res = mkRes();
      await reportController.createShareLink(req({ body }), res);
      assert.equal(res.statusCode, 200, JSON.stringify(body));
      const [share] = await ReportShare.find({}).lean();
      assert.equal(share.designId, null);
      const audit = audits[audits.length - 1];
      assert.ok(!('designId' in audit.meta));
    }
  });

  it('400 "Invalid design" for a malformed id; 404 "Design not found" for another workspace or a deleted one', async () => {
    await seedSnapshot();
    const foreign = await seedDesign({ workspaceId: OTHER_WS });
    const gone = await seedDesign();
    await ReportDesign.deleteOne({ _id: gone._id });

    for (const designId of ['nope', 12, { $ne: null }, ['64b7f0c2a1b2c3d4e5f60718'], 'aaaaaaaaaaaa']) {
      const res = mkRes();
      await reportController.createShareLink(req({ body: { designId } }), res);
      assert.equal(res.statusCode, 400, JSON.stringify(designId));
      assert.deepStrictEqual(res.body, { error: 'Invalid design' });
    }
    for (const id of [foreign._id, gone._id]) {
      const res = mkRes();
      await reportController.createShareLink(req({ body: { designId: String(id) } }), res);
      assert.equal(res.statusCode, 404);
      assert.deepStrictEqual(res.body, { error: 'Design not found' });
    }
    assert.equal(await ReportShare.countDocuments({}), 0, 'no link minted on a rejected request');
  });

  it('the period checks still come first (404 with no snapshot)', async () => {
    const design = await seedDesign();
    const res = mkRes();
    await reportController.createShareLink(req({ body: { designId: String(design._id) } }), res);
    assert.equal(res.statusCode, 404);
    assert.match(res.body.error, /No report for this period/);
  });
});

describe('GET /reports/:period/pdf?designId=', () => {
  let realGenerate;
  let generated;
  beforeEach(() => {
    realGenerate = reportPdfService.generatePdf;
    generated = [];
    reportPdfService.generatePdf = async (reportId, opts) => {
      generated.push({ reportId: String(reportId), opts });
      return Buffer.from('%PDF-1.7');
    };
  });
  afterEach(() => {
    reportPdfService.generatePdf = realGenerate;
  });

  it('passes a validated designId to the renderer; the filename is unchanged', async () => {
    const snap = await seedSnapshot();
    const design = await seedDesign();
    const res = mkRes();
    await reportController.downloadPdf(req({ query: { designId: String(design._id) } }), res);
    assert.equal(res.statusCode, 200);
    assert.deepStrictEqual(generated, [{ reportId: String(snap._id), opts: { designId: String(design._id) } }]);
    assert.equal(res.headers['content-type'], 'application/pdf');
    assert.equal(res.headers['content-disposition'], `attachment; filename="report-7-${PERIOD}.pdf"`);
    assert.equal(String(res.sent), '%PDF-1.7');
  });

  it('without designId the renderer gets designId null (classic)', async () => {
    await seedSnapshot();
    const res = mkRes();
    await reportController.downloadPdf(req({ query: {} }), res);
    assert.equal(res.statusCode, 200);
    assert.deepStrictEqual(generated[0].opts, { designId: null });
  });

  it('400 malformed / 404 foreign: the renderer never runs', async () => {
    await seedSnapshot();
    const foreign = await seedDesign({ workspaceId: OTHER_WS });
    const bad = mkRes();
    await reportController.downloadPdf(req({ query: { designId: ['a', 'b'] } }), bad);
    assert.equal(bad.statusCode, 400);
    assert.deepStrictEqual(bad.body, { error: 'Invalid design' });
    const notMine = mkRes();
    await reportController.downloadPdf(req({ query: { designId: String(foreign._id) } }), notMine);
    assert.equal(notMine.statusCode, 404);
    assert.deepStrictEqual(notMine.body, { error: 'Design not found' });
    assert.equal(generated.length, 0);
  });

  it('a 503 render error from the service maps to its status', async () => {
    await seedSnapshot();
    reportPdfService.generatePdf = async () => {
      const err = new Error('Report page failed to render (state: error).');
      err.status = 503;
      throw err;
    };
    const res = mkRes();
    await reportController.downloadPdf(req({ query: {} }), res);
    assert.equal(res.statusCode, 503);
  });

  it('a 504 render timeout from the service maps to its status and short message', async () => {
    await seedSnapshot();
    reportPdfService.generatePdf = async () => {
      const err = new Error(reportPdfService.PDF_TIMEOUT_MESSAGE);
      err.status = 504;
      throw err;
    };
    const res = mkRes();
    await reportController.downloadPdf(req({ query: {} }), res);
    assert.equal(res.statusCode, 504);
    assert.deepStrictEqual(res.body, { error: 'The PDF took too long to render. Try again in a minute.' });
    assert.doesNotMatch(res.body.error, /—/, 'no em dash');
  });
});

// ─── reportPdfService (fake puppeteer) ──────────────────────────

describe('reportPdfService.generatePdf with a design', () => {
  const names = () => pptr.calls.map((c) => c[0]);

  it('design: internal share carries it, viewport = one page, prints with preferCSSPageSize', async () => {
    const snap = await seedSnapshot();
    const design = await seedDesign({ format: 'slide-16x9' });
    const buf = await reportPdfService.generatePdf(snap._id, { designId: String(design._id) });
    assert.ok(Buffer.isBuffer(buf));
    assert.equal(buf.toString('latin1'), '%PDF');

    assert.deepStrictEqual(
      names(),
      ['setRequestInterception', 'setViewport', 'goto', 'pdf', 'close'],
      'interception and viewport set BEFORE goto'
    );
    assert.deepStrictEqual(pptr.calls[0][1], true);
    assert.deepStrictEqual(pptr.calls[1][1], { width: 1280, height: 720 });
    assert.match(pptr.calls[2][1], /^https:\/\/app\.example\.test\/r\/[0-9a-f]{64}\?pdf=1$/);
    assert.deepStrictEqual(pptr.calls[3][1], { printBackground: true, preferCSSPageSize: true }, 'no forced A4');
    // The page's own ready marker (images and fonts settled, 5 s caps) is
    // the wait: one image that never answers cannot hold the navigation.
    assert.deepStrictEqual(pptr.gotoOptions, { waitUntil: 'domcontentloaded', timeout: 60000 });

    assert.equal(pptr.shareAtGoto.internal, true);
    assert.equal(String(pptr.shareAtGoto.designId), String(design._id));
    assert.equal(await ReportShare.countDocuments({}), 0, 'internal token deleted after render');
  });

  it('each format sizes the viewport from the spec', async () => {
    const snap = await seedSnapshot();
    for (const [format, size] of Object.entries(reportDesignService.FORMATS)) {
      pptr.calls = [];
      const design = await seedDesign({ format, name: format });
      await reportPdfService.generatePdf(snap._id, { designId: design._id });
      assert.deepStrictEqual(pptr.calls[1], ['setViewport', { width: size.width, height: size.height }], format);
    }
  });

  it('no design: the classic call (no viewport, A4, networkidle0) and no designId on the token', async () => {
    const snap = await seedSnapshot();
    await reportPdfService.generatePdf(snap._id);
    assert.deepStrictEqual(names(), ['setRequestInterception', 'goto', 'pdf', 'close']);
    assert.deepStrictEqual(pptr.calls[2][1], { format: 'A4', printBackground: true });
    assert.deepStrictEqual(pptr.gotoOptions, { waitUntil: 'networkidle0', timeout: 60000 });
    assert.equal(pptr.shareAtGoto.designId, null);
    assert.equal(await ReportShare.countDocuments({}), 0);
  });

  it('a design deleted meanwhile, or from another workspace, prints the classic way', async () => {
    const snap = await seedSnapshot();
    const gone = await seedDesign();
    await ReportDesign.deleteOne({ _id: gone._id });
    await reportPdfService.generatePdf(snap._id, { designId: gone._id });
    assert.deepStrictEqual(names(), ['setRequestInterception', 'goto', 'pdf', 'close']);
    assert.deepStrictEqual(pptr.calls[2][1], { format: 'A4', printBackground: true });
    assert.equal(pptr.gotoOptions.waitUntil, 'networkidle0');

    pptr.calls = [];
    const foreign = await seedDesign({ workspaceId: OTHER_WS });
    await reportPdfService.generatePdf(snap._id, { designId: foreign._id });
    assert.deepStrictEqual(names(), ['setRequestInterception', 'goto', 'pdf', 'close'], 'tenant check uses the share workspace');
  });

  it('an error page still fails with 503 and still cleans up', async () => {
    const snap = await seedSnapshot();
    const design = await seedDesign();
    pptr.reportState = 'error';
    await assert.rejects(reportPdfService.generatePdf(snap._id, { designId: design._id }), (err) => err.status === 503);
    assert.ok(names().includes('close'));
    assert.equal(await ReportShare.countDocuments({}), 0);
  });

  it('every render answers the page requests: the frontend continues, other hosts never reach Chrome', async () => {
    const snap = await seedSnapshot();
    const design = await seedDesign();
    const seen = [];
    const fakeRequest = (url, type) => {
      const r = { url: () => url, resourceType: () => type, actions: [] };
      for (const name of ['continue', 'respond', 'abort']) {
        r[name] = async (arg) => {
          r.actions.push(arg === undefined ? [name] : [name, arg]);
        };
      }
      seen.push(r);
      return r;
    };
    pptr.onGoto = async () => {
      // The handler is registered before goto and interception is on.
      assert.equal(typeof pptr.handlers.request, 'function');
      assert.deepStrictEqual(pptr.calls[0], ['setRequestInterception', true]);
      const requests = [
        fakeRequest('https://app.example.test/r/x?pdf=1', 'document'),
        fakeRequest('https://app.example.test/_next/static/chunks/main.js', 'script'),
        fakeRequest('data:image/png;base64,iVBORw0KGgo=', 'image'),
        fakeRequest('https://www.googletagmanager.com/gtag/js?id=G-1', 'script'),
        fakeRequest('https://10.0.0.12:8443/render/panel.png', 'image'),
        fakeRequest('http://cdn.example/logo.png', 'image'),
      ];
      for (const r of requests) pptr.handlers.request(r);
      await new Promise((resolve) => setTimeout(resolve, 20));
    };

    for (const run of [{ designId: design._id }, {}]) {
      seen.length = 0;
      await reportPdfService.generatePdf(snap._id, run);
      assert.deepStrictEqual(
        seen.map((r) => r.actions),
        [[['continue']], [['continue']], [['continue']], [['abort', 'blockedbyclient']], [['abort', 'failed']], [['abort', 'blockedbyclient']]],
        run.designId ? 'design' : 'classic'
      );
    }
  });

  it('a navigation or ready-marker timeout answers 504 with a short message, and still cleans up', async () => {
    const snap = await seedSnapshot();
    const design = await seedDesign();
    const timeout = (message) => Object.assign(new Error(message), { name: 'TimeoutError' });
    const realWarn = console.warn;
    console.warn = () => {};
    try {
      pptr.gotoError = timeout('Navigation timeout of 60000 ms exceeded');
      await assert.rejects(reportPdfService.generatePdf(snap._id, { designId: design._id }), (err) => {
        assert.equal(err.status, 504);
        assert.equal(err.message, 'The PDF took too long to render. Try again in a minute.');
        return true;
      });
      assert.ok(names().includes('close'));
      assert.equal(await ReportShare.countDocuments({}), 0);

      pptr.gotoError = null;
      pptr.waitError = timeout('Waiting for selector `[data-report-state]` failed');
      pptr.calls = [];
      await assert.rejects(reportPdfService.generatePdf(snap._id), (err) => err.status === 504);
      assert.ok(names().includes('close'));
    } finally {
      console.warn = realWarn;
    }

    // Both slots were released: the next render works.
    pptr.waitError = null;
    pptr.calls = [];
    assert.ok(Buffer.isBuffer(await reportPdfService.generatePdf(snap._id)));
    assert.ok(Buffer.isBuffer(await reportPdfService.generatePdf(snap._id)));

    // Any other failure keeps its own path (no 504 relabel).
    pptr.gotoError = new Error('net::ERR_CONNECTION_REFUSED');
    await assert.rejects(reportPdfService.generatePdf(snap._id), (err) => !err.status && /ERR_CONNECTION_REFUSED/.test(err.message));
  });
});

// ─── Monthly email ──────────────────────────────────────────────
// Report Builder v2 replaced the 1st-of-month runMonthlyReports with the
// hourly tick. The default design on the emailed link (and the classic
// layout without one) is covered in tests/reportDelivery.test.js
// ("the emailed link").

describe('getDefaultDesignId (real DB)', () => {
  it('null for a workspace without a default or a non-ObjectId id; the default id otherwise', async () => {
    assert.equal(await reportDesignService.getDefaultDesignId(WS), null);
    assert.equal(await reportDesignService.getDefaultDesignId('ws1'), null);
    const d = await seedDesign();
    await reportDesignService.setDefault(WS, d._id);
    assert.equal(String(await reportDesignService.getDefaultDesignId(WS)), String(d._id));
    assert.equal(await reportDesignService.getDefaultDesignId(OTHER_WS), null);
  });
});

// ─── Canvas upgrade: outdated editors and linked designs ────────
// A tab opened before the canvas upgrade (or a rolled back frontend) saves
// docs through a normalizer that knows none of the canvas keys. Its write
// must never strip a doc that uses them: a hidden draft would go public.

/** What the sanitizer stored before the canvas upgrade (no appended props). */
function preUpgradeStored(raw) {
  const d = reportDesignService.sanitizeDoc(raw);
  for (const p of d.pages) for (const b of p.blocks) for (const k of reportDesignService.CANVAS_PROPS[b.type] || []) delete b.props[k];
  return d;
}

/** The doc a pre-upgrade tab sends after one text edit: no guides, hidden, names, groups, icons or appended props. */
function oldEditorWrite(doc) {
  const d = JSON.parse(JSON.stringify(doc));
  for (const p of d.pages) {
    delete p.guides;
    p.blocks = p.blocks.filter((b) => b.type !== 'icon');
    for (const b of p.blocks) {
      for (const k of ['hidden', 'name', 'groupId']) delete b[k];
      for (const k of reportDesignService.CANVAS_PROPS[b.type] || []) delete b.props[k];
      if (b.type === 'text' && b.props.size === 'xl') b.props.size = 'md';
    }
  }
  d.pages[0].blocks[0].props.text = 'Monthly report, edited';
  return d;
}

const CANVAS_DOC = {
  format: 'a4-portrait',
  pages: [
    {
      id: 'p1',
      name: 'Cover',
      blocks: [
        { id: 'title', type: 'text', x: 40, y: 40, w: 500, h: 60, props: { text: 'Monthly report', size: 'xl', weight: 'bold' } },
        { id: 'draft', type: 'text', x: 40, y: 120, w: 500, h: 40, hidden: true, name: 'Draft note', props: { text: 'Internal draft note' } },
        { id: 'card', type: 'shape', x: 40, y: 200, w: 300, h: 120, groupId: 'g_card', props: { strokeWidth: 1, shadow: 'md' } },
        { id: 'badge', type: 'icon', x: 60, y: 220, w: 48, h: 48, groupId: 'g_card', props: { glyph: 'trophy' } },
      ],
      guides: [{ axis: 'x', pos: 40 }],
    },
  ],
};

async function seedCanvasDesign() {
  const doc = reportDesignService.sanitizeDoc(CANVAS_DOC);
  const created = await ReportDesign.create({ workspaceId: WS, organizationId: ORG, name: 'Canvas report', doc, version: 3 });
  return { id: String(created._id), doc };
}

describe('updateDesign: writes from an editor that would strip canvas features (real DB)', () => {
  it('an old tab saving a doc that uses canvas features gets 409 editor_outdated; nothing is written', async () => {
    const { id, doc } = await seedCanvasDesign();
    await assert.rejects(
      reportDesignService.updateDesign(WS, id, { version: 3, doc: oldEditorWrite(doc) }, USER),
      (err) => err.status === 409 && err.code === 'editor_outdated' && err.version === 3
    );
    const stored = await ReportDesign.findById(id).lean();
    assert.equal(stored.version, 3);
    assert.equal(JSON.stringify(stored.doc), JSON.stringify(doc), 'hidden draft, icon, group, guide and styles kept');
  });

  it('through the controller: a 409 with code and version, which old editors show as "Reload"', async () => {
    const { id, doc } = await seedCanvasDesign();
    const res = mkRes();
    await reportDesignController.updateDesign({ ...req({ body: { version: 3, doc: oldEditorWrite(doc) } }), params: { workspaceNumber: '7', designId: id } }, res);
    assert.equal(res.statusCode, 409);
    assert.deepStrictEqual(res.body, {
      error: 'This report was saved by a newer version of the editor. Reload the page to keep editing.',
      code: 'editor_outdated',
      version: 3,
    });
    // The current editor's doc carries every prop (normalizeDoc), so its saves
    // go through even without the editorSchema marker.
    const current = JSON.parse(JSON.stringify(doc));
    delete current.pages[0].blocks[1].hidden;
    const ok = mkRes();
    await reportDesignController.updateDesign({ ...req({ body: { version: 3, doc: current } }), params: { workspaceNumber: '7', designId: id } }, ok);
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body.design.version, 4);
  });

  it('the current editor may remove every canvas feature: editorSchema 2, or a doc with every appended prop', async () => {
    const { id, doc } = await seedCanvasDesign();
    const plain = reportDesignService.sanitizeDoc(oldEditorWrite(doc)); // every prop again, no canvas feature
    assert.equal(reportDesignService.usesCanvasFeatures(plain), false);
    const first = await reportDesignService.updateDesign(WS, id, { version: 3, doc: plain }, USER);
    assert.equal(first.version, 4);
    // A doc that tells nothing about its editor (no shape, divider, text or
    // image), dropping everything at once: editorSchema 2 lets it through.
    const { id: id2 } = await seedCanvasDesign();
    const kpiOnly = { format: 'a4-portrait', pages: [{ id: 'p1', blocks: [{ id: 'k', type: 'kpi' }] }] };
    await assert.rejects(reportDesignService.updateDesign(WS, id2, { version: 3, doc: kpiOnly }, USER), (err) => err.code === 'editor_outdated');
    const second = await reportDesignService.updateDesign(WS, id2, { version: 3, doc: kpiOnly, editorSchema: 2 }, USER);
    assert.equal(second.version, 4);
  });

  it('old tabs keep working on designs without canvas features, and can still rename any design', async () => {
    const plainDoc = preUpgradeStored({ format: 'a4-portrait', pages: [{ id: 'p1', blocks: [{ id: 't', type: 'text', props: { text: 'Hi' } }] }] });
    const plain = await ReportDesign.create({ workspaceId: WS, organizationId: ORG, name: 'Plain', doc: plainDoc, version: 1 });
    const write = JSON.parse(JSON.stringify(plainDoc));
    write.pages[0].blocks[0].props.text = 'Hello';
    const saved = await reportDesignService.updateDesign(WS, String(plain._id), { version: 1, doc: write }, USER);
    assert.equal(saved.version, 2);
    assert.equal(saved.doc.pages[0].blocks[0].props.text, 'Hello');
    const { id } = await seedCanvasDesign();
    const renamed = await reportDesignService.updateDesign(WS, id, { version: 3, name: 'Renamed' }, USER);
    assert.equal(renamed.name, 'Renamed');
    assert.equal(renamed.doc.pages[0].blocks[1].hidden, true);
  });

  it('through the controller: the body editorSchema reaches the service (a doc that tells nothing about its editor)', async () => {
    const { id } = await seedCanvasDesign();
    const kpiOnly = { format: 'a4-portrait', pages: [{ id: 'p1', blocks: [{ id: 'k', type: 'kpi' }] }] };
    const refused = mkRes();
    await reportDesignController.updateDesign({ ...req({ body: { version: 3, doc: kpiOnly } }), params: { workspaceNumber: '7', designId: id } }, refused);
    assert.equal(refused.statusCode, 409);
    assert.equal(refused.body.code, 'editor_outdated');
    const ok = mkRes();
    await reportDesignController.updateDesign({ ...req({ body: { version: 3, doc: kpiOnly, editorSchema: 2 } }), params: { workspaceNumber: '7', designId: id } }, ok);
    assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.design.version, 4);
  });

  it('a missing design is still 404, a foreign one too', async () => {
    const { id, doc } = await seedCanvasDesign();
    const write = oldEditorWrite(doc);
    await assert.rejects(reportDesignService.updateDesign(WS, String(new mongoose.Types.ObjectId()), { version: 3, doc: write }, USER), (err) => err.status === 404);
    await assert.rejects(reportDesignService.updateDesign(OTHER_WS, id, { version: 3, doc: write }, USER), (err) => err.status === 404);
  });
});

describe('linked designs synced before the canvas upgrade (real DB)', () => {
  it('a no-op save, a duplicate and the list show no local edits; a real edit does', async () => {
    const synced = preUpgradeStored({
      format: 'a4-portrait',
      pages: [
        {
          id: 'p1',
          blocks: [
            { id: 'band', type: 'shape', x: 0, y: 0, w: 794, h: 120, locked: true },
            { id: 'title', type: 'text', x: 40, y: 40, w: 500, h: 50, props: { text: 'Monthly report' } },
            { id: 'rule', type: 'divider', x: 40, y: 140, w: 700, h: 2 },
            { id: 'logo', type: 'image', x: 600, y: 30, w: 150, h: 60 },
          ],
        },
      ],
    });
    const linked = await ReportDesign.create({
      workspaceId: WS,
      organizationId: ORG,
      name: 'Acme monthly',
      doc: synced,
      version: 1,
      orgTemplateId: new mongoose.Types.ObjectId(),
      orgTemplateDocVersion: 2,
      orgTemplateDocSig: reportDesignService.docSignature(synced),
    });
    const id = String(linked._id);
    const loaded = await reportDesignService.getDesign(WS, id);
    assert.equal(loaded.orgTemplate.localEdits, false);
    // The editor sends back what it loaded (an edit, then undo): default props now written.
    const saved = await reportDesignService.updateDesign(WS, id, { version: 1, doc: loaded.doc, editorSchema: 2 }, USER);
    assert.notEqual(reportDesignService.docSignature((await ReportDesign.findById(id).lean()).doc), linked.orgTemplateDocSig);
    assert.equal(saved.orgTemplate.localEdits, false);
    const copy = await reportDesignService.duplicateDesign(WS, id, { userId: USER });
    assert.equal(copy.orgTemplate.localEdits, false);
    const listed = await reportDesignService.listDesigns(WS);
    assert.deepStrictEqual(listed.map((d) => d.orgTemplate.localEdits), [false, false]);
    const changed = JSON.parse(JSON.stringify(loaded.doc));
    changed.pages[0].blocks[1].props.text = 'Quarterly report';
    const edited = await reportDesignService.updateDesign(WS, id, { version: 2, doc: changed, editorSchema: 2 }, USER);
    assert.equal(edited.orgTemplate.localEdits, true);
  });
});
