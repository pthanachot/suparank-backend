/**
 * Client Reports QA (crq), lane A1: design links, the public states and the
 * public PDF.
 *
 *  - C1: one stable link per design (kind 'design'), never touched by a
 *    period rotate (monthly email, classic share) and never touching one.
 *    409 share_exists unless replace; the owner can copy the link again
 *    (sealed token); PATCH keeps the URL.
 *  - H6: soft revoke (410 link_revoked, branded) and restore (same URL).
 *  - H3: a design link shows the PUBLISHED doc, month and note; a deleted
 *    design answers 410 report_deleted (never the classic layout); a period
 *    link with a design shows the design's own note (noteForShare).
 *  - M16: expiry (410 link_expired) and password (401 required / invalid,
 *    429 after 10 wrong tries).
 *  - M17: meta description, password links hide the client name, and the
 *    public PDF calls the right generator.
 *  - C2: POST /reports/generate refuses a month that has not started.
 *
 * Real in-memory MongoDB; A2's reportDesignService.noteForShare and
 * getPublishedForShare are stubbed to the contract (calls recorded);
 * puppeteer is faked.
 */
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

// ── Fake puppeteer (generateDesignLinkPdf) ──
const pptr = { calls: [], shareAtGoto: null };
const fakePuppeteer = {
  executablePath: async () => process.execPath,
  launch: async () => ({
    newPage: async () => ({
      on: () => {},
      setRequestInterception: async () => {},
      setViewport: async (v) => {
        pptr.calls.push(['setViewport', v]);
      },
      goto: async (url) => {
        pptr.calls.push(['goto', url]);
        pptr.shareAtGoto = await ReportShare.findOne({ internal: true }).lean();
        // The renderer's own page load: resolves the internal token.
        pptr.resolvedAtGoto = await reportService.resolvePublicReport(url.split('/r/')[1].split('?')[0]);
      },
      waitForSelector: async () => {},
      $eval: async () => 'ready',
      pdf: async (opts) => {
        pptr.calls.push(['pdf', opts]);
        return new Uint8Array([0x25, 0x50, 0x44, 0x46]);
      },
    }),
    close: async () => {},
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
const reportShareController = require('../src/controllers/reportShareController');
const brandService = require('../src/services/brandService');
const domainService = require('../src/services/domainService');
const auditService = require('../src/services/auditService');
const observeController = require('../src/controllers/observeController');

const WS = new mongoose.Types.ObjectId();
const OTHER_WS = new mongoose.Types.ObjectId();
const ORG = new mongoose.Types.ObjectId();
const USER = new mongoose.Types.ObjectId();
const DAY = 24 * 60 * 60 * 1000;

const PUBLISHED_DOC = {
  format: 'slide-16x9',
  pages: [{ id: 'p1', name: '', background: null, blocks: [{ id: 'pub', type: 'heading', props: { text: 'Published layout' } }] }],
};

const env = {};
const real = {
  getBrandForOrg: brandService.getBrandForOrg,
  resolveBaseUrl: domainService.resolveBaseUrl,
  fromReq: auditService.fromReq,
  recordObservation: observeController.recordObservation,
  noteForShare: reportDesignService.noteForShare,
  getPublishedForShare: reportDesignService.getPublishedForShare,
  generatePdf: reportPdfService.generatePdf,
  generateDesignLinkPdf: reportPdfService.generateDesignLinkPdf,
};
let audits;
let observed;
let a2Calls;

before(async () => {
  await connect();
  await Promise.all([ReportSnapshot.init(), ReportShare.init(), ReportDesign.init()]);
  for (const k of ['APP_URL', 'PUPPETEER_EXECUTABLE_PATH', 'REPORT_UNSUBSCRIBE_SECRET']) env[k] = process.env[k];
  process.env.APP_URL = 'https://app.example.test';
  process.env.PUPPETEER_EXECUTABLE_PATH = process.execPath;
  process.env.REPORT_UNSUBSCRIBE_SECRET = 'crq-test-secret';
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
    { _id: WS, name: 'Acme', organizationId: ORG, workspaceNumber: 7 },
    { _id: OTHER_WS, name: 'Other', organizationId: ORG, workspaceNumber: 8 },
  ]);
  audits = [];
  observed = [];
  a2Calls = { note: [], published: [] };
  pptr.calls = [];
  pptr.shareAtGoto = null;
  pptr.resolvedAtGoto = null;
  reportService._resetPasswordAttempts();
  brandService.getBrandForOrg = async () => ({ brand: { productName: 'Agency', primaryColor: '#123456', logoUrl: 'https://cdn.example/logo.png', isCustom: true } });
  domainService.resolveBaseUrl = async () => 'https://agency.example';
  auditService.fromReq = (req, entry) => {
    audits.push(entry);
  };
  observeController.recordObservation = (event, payload) => {
    observed.push({ event, payload });
  };
  // A2 contract stubs: own note per month (notes[period]); the published state as stored.
  reportDesignService.noteForShare = async (designId, workspaceId, period, snapshot) => {
    a2Calls.note.push({ designId: String(designId), workspaceId: String(workspaceId), period, snapshotPeriod: snapshot && snapshot.period });
    const d = await ReportDesign.findOne({ _id: designId, workspaceId }).lean();
    if (!d) return null;
    return (d.notes && d.notes[period]) || '';
  };
  reportDesignService.getPublishedForShare = async (designId, workspaceId) => {
    a2Calls.published.push({ designId: String(designId), workspaceId: String(workspaceId) });
    const d = await ReportDesign.findOne({ _id: designId, workspaceId }).lean();
    if (!d) return null;
    if (!d.published) return { published: null };
    return { published: { doc: d.published.doc, period: d.published.period, note: d.published.note || '', at: d.published.at.toISOString() } };
  };
});
afterEach(() => {
  brandService.getBrandForOrg = real.getBrandForOrg;
  domainService.resolveBaseUrl = real.resolveBaseUrl;
  auditService.fromReq = real.fromReq;
  observeController.recordObservation = real.recordObservation;
  reportDesignService.noteForShare = real.noteForShare;
  reportDesignService.getPublishedForShare = real.getPublishedForShare;
  reportPdfService.generatePdf = real.generatePdf;
  reportPdfService.generateDesignLinkPdf = real.generateDesignLinkPdf;
});

// ─── Fixtures ────────────────────────────────────────────────────

async function seedSnapshot(period = '2026-11', { workspaceId = WS, commentary = 'Shared month note', name = 'Acme' } = {}) {
  return ReportSnapshot.create({
    workspaceId,
    organizationId: ORG,
    period,
    generatedAt: new Date('2026-12-01T03:30:00Z'),
    data: { workspaceName: name, commentary, content: { total: 4 }, tracker: null, gsc: null },
  });
}

async function seedDesign({ workspaceId = WS, published = { period: '2026-10', note: 'Published note' }, notes = {} } = {}) {
  const { insertedId } = await ReportDesign.collection.insertOne({
    workspaceId,
    organizationId: ORG,
    name: 'Client deck',
    version: 3,
    isDefault: false,
    noteSync: false,
    notes,
    doc: { format: 'a4-portrait', pages: [{ id: 'p1', name: 'Cover', blocks: [{ id: 'draft', type: 'heading', props: { text: 'Unpublished edit' } }] }] },
    published: published
      ? { doc: PUBLISHED_DOC, period: published.period, note: published.note, at: new Date('2026-12-02T00:00:00Z'), version: 3 }
      : null,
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

function shareReq(designId, body) {
  return {
    workspace: { _id: WS, organizationId: ORG, workspaceNumber: 7 },
    params: { workspaceNumber: '7', designId },
    body,
    user: { userId: String(USER) },
  };
}

async function call(handler, designId, body) {
  const res = mkRes();
  await reportShareController[handler](shareReq(designId, body), res);
  return res;
}

async function publicCall(handler, token, password) {
  const res = mkRes();
  await reportController[handler]({ params: { token }, headers: password === undefined ? {} : { 'x-report-password': password } }, res);
  return res;
}

const tokenOf = (url) => url.split('/r/')[1];

// ─── Design link: create / exists / replace / reveal ─────────────

describe('POST /report-designs/:designId/share', () => {
  it('201: one design-kind link (no reportId, sealed token), the published month, audited', async () => {
    const designId = await seedDesign();
    const res = await call('createDesignShare', designId, { expiresInDays: 90 });
    assert.equal(res.statusCode, 201, JSON.stringify(res.body));
    const { share } = res.body;
    assert.deepStrictEqual(Object.keys(share).sort(), ['createdAt', 'expiresAt', 'hasPassword', 'period', 'revealable', 'url']);
    assert.match(share.url, /^https:\/\/agency\.example\/r\/[0-9a-f]{64}$/);
    assert.equal(share.revealable, true);
    assert.equal(share.hasPassword, false);
    assert.equal(share.period, '2026-10');
    const days = (new Date(share.expiresAt).getTime() - Date.now()) / DAY;
    assert.ok(days > 89.9 && days < 90.1, String(days));

    const rows = await ReportShare.find({}).lean();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, 'design');
    assert.equal(rows[0].reportId, undefined);
    assert.equal(String(rows[0].designId), designId);
    assert.ok(rows[0].tokenEnc && !rows[0].tokenEnc.includes(tokenOf(share.url)), 'sealed, never the raw token');
    assert.equal(rows[0].tokenHash, ReportShare.hashToken(tokenOf(share.url)));
    // TTL = validUntil + 30 days (the branded page outlives the link).
    assert.equal(rows[0].expiresAt.getTime() - rows[0].validUntil.getTime(), 30 * DAY);

    const audit = audits.find((a) => a.action === 'report.share');
    assert.equal(audit.meta.designId, designId);
    assert.equal(audit.meta.kind, 'design');
  });

  it('no expiry: expiresAt null, the TTL date is 2100-01-01', async () => {
    const designId = await seedDesign();
    const res = await call('createDesignShare', designId, { expiresInDays: 0 });
    assert.equal(res.body.share.expiresAt, null);
    const row = await ReportShare.findOne({}).lean();
    assert.equal(row.validUntil, null);
    assert.equal(row.expiresAt.toISOString(), '2100-01-01T00:00:00.000Z');
  });

  it('404 for a missing or foreign design, 409 not_published, 400 for bad input; nothing minted', async () => {
    const foreign = await seedDesign({ workspaceId: OTHER_WS });
    const draft = await seedDesign({ published: null });
    const ok = await seedDesign();
    assert.equal((await call('createDesignShare', foreign, { expiresInDays: 30 })).statusCode, 404);
    assert.equal((await call('createDesignShare', 'nope', { expiresInDays: 30 })).statusCode, 404);
    const unpublished = await call('createDesignShare', draft, { expiresInDays: 30 });
    assert.equal(unpublished.statusCode, 409);
    assert.deepStrictEqual(unpublished.body, { error: 'Publish this report before you share it.', code: 'not_published' });
    for (const body of [{}, { expiresInDays: 7 }, { expiresInDays: '90x' }, { expiresInDays: 30, password: 'abc' }, { expiresInDays: 30, password: 'x'.repeat(129) }, { expiresInDays: 30, password: 5 }]) {
      const res = await call('createDesignShare', ok, body);
      assert.equal(res.statusCode, 400, JSON.stringify(body));
    }
    assert.equal(await ReportShare.countDocuments({}), 0);
  });

  it('a live link: 409 share_exists with that link (same URL); replace makes a new one and the old one stops working', async () => {
    await seedSnapshot('2026-10');
    const designId = await seedDesign();
    const first = (await call('createDesignShare', designId, { expiresInDays: 90 })).body.share;
    const again = await call('createDesignShare', designId, { expiresInDays: 30 });
    assert.equal(again.statusCode, 409);
    assert.equal(again.body.code, 'share_exists');
    assert.equal(again.body.share.url, first.url, 'the existing link, copyable');

    const replaced = await call('createDesignShare', designId, { expiresInDays: 30, replace: true });
    assert.equal(replaced.statusCode, 201);
    assert.notEqual(replaced.body.share.url, first.url);
    await assert.rejects(reportService.resolvePublicReport(tokenOf(first.url)), (err) => err.status === 410 && err.code === 'link_revoked');
    assert.ok(await reportService.resolvePublicReport(tokenOf(replaced.body.share.url)));
    // A replaced link never comes back.
    const restore = await call('restoreDesignShare', designId);
    assert.equal(restore.statusCode, 409);
    assert.equal(restore.body.code, 'restore_unavailable');
  });

  it('GET reveals the same URL again (copy again); an unreadable seal is not revealable', async () => {
    const designId = await seedDesign();
    const created = (await call('createDesignShare', designId, { expiresInDays: 90 })).body.share;
    const got = await call('getDesignShare', designId);
    assert.equal(got.statusCode, 200);
    assert.deepStrictEqual(got.body.published, { period: '2026-10', at: '2026-12-02T00:00:00.000Z' });
    assert.equal(got.body.share.url, created.url);
    assert.equal(got.body.share.revealable, true);

    await ReportShare.updateOne({}, { $set: { tokenEnc: 'v1.bad.bad.bad' } });
    const hidden = await call('getDesignShare', designId);
    assert.equal(hidden.body.share.url, null);
    assert.equal(hidden.body.share.revealable, false);

    const none = await call('getDesignShare', await seedDesign({ published: null }));
    assert.deepStrictEqual(none.body, { share: null, published: null });
    assert.equal((await call('getDesignShare', await seedDesign({ workspaceId: OTHER_WS }))).statusCode, 404);
  });
});

describe('PATCH /report-designs/:designId/share', () => {
  it('changes expiry and password, keeps the URL; null removes the password; 400 / 404 cases', async () => {
    const designId = await seedDesign();
    const created = (await call('createDesignShare', designId, { expiresInDays: 30 })).body.share;

    const never = await call('updateDesignShare', designId, { expiresInDays: 0, password: 'open sesame' });
    assert.equal(never.statusCode, 200, JSON.stringify(never.body));
    assert.equal(never.body.share.url, created.url);
    assert.equal(never.body.share.expiresAt, null);
    assert.equal(never.body.share.hasPassword, true);
    let row = await ReportShare.findOne({}).lean();
    assert.equal(row.expiresAt.toISOString(), '2100-01-01T00:00:00.000Z');
    assert.ok(row.passwordHash && !row.passwordHash.includes('open sesame'));

    const year = await call('updateDesignShare', designId, { expiresInDays: 365, password: null });
    assert.equal(year.body.share.hasPassword, false);
    const days = (new Date(year.body.share.expiresAt).getTime() - Date.now()) / DAY;
    assert.ok(days > 364.9 && days < 365.1);
    row = await ReportShare.findOne({}).lean();
    assert.equal(row.passwordHash, null);

    assert.equal((await call('updateDesignShare', designId, {})).statusCode, 400);
    assert.equal((await call('updateDesignShare', designId, { password: 'abc' })).statusCode, 400);
    assert.equal((await call('updateDesignShare', designId, { expiresInDays: 12 })).statusCode, 400);
    const other = await seedDesign();
    const noLink = await call('updateDesignShare', other, { expiresInDays: 30 });
    assert.equal(noLink.statusCode, 404);
    assert.equal(noLink.body.code, 'no_share');
  });
});

// ─── Soft revoke + restore (H6) ──────────────────────────────────

describe('DELETE share (soft) + restore', () => {
  it('turned off: branded 410 link_revoked, meta 404, no open counted; restore brings the same URL back once', async () => {
    await seedSnapshot('2026-10');
    const designId = await seedDesign();
    const created = (await call('createDesignShare', designId, { expiresInDays: 90 })).body.share;
    const token = tokenOf(created.url);

    const off = await call('revokeDesignShare', designId);
    assert.deepStrictEqual(off.body, { success: true, restorable: true });
    assert.ok(audits.some((a) => a.action === 'report.share_revoked' && a.meta.kind === 'design'));
    const row = await ReportShare.findOne({}).lean();
    assert.ok(row.revokedAt);
    assert.ok(Math.abs(row.expiresAt.getTime() - (row.revokedAt.getTime() + 30 * DAY)) < 1000);

    const page = await publicCall('publicReport', token);
    assert.equal(page.statusCode, 410);
    assert.equal(page.body.code, 'link_revoked');
    assert.equal(page.body.brand.productName, 'Agency');
    assert.equal(page.body.brand.primaryColor, '#123456');
    assert.equal((await publicCall('publicReportMeta', token)).statusCode, 404);
    assert.deepStrictEqual(observed, [], 'a refused open is never counted');
    assert.deepStrictEqual((await call('getDesignShare', designId)).body.share, null);
    // Nothing left to turn off: success, nothing to undo.
    assert.deepStrictEqual((await call('revokeDesignShare', designId)).body, { success: true, restorable: false });

    const back = await call('restoreDesignShare', designId);
    assert.equal(back.statusCode, 200, JSON.stringify(back.body));
    assert.equal(back.body.share.url, created.url, 'same URL');
    assert.equal(back.body.share.expiresAt, created.expiresAt);
    const restored = await ReportShare.findOne({}).lean();
    assert.equal(restored.revokedAt, null);
    assert.equal(restored.expiresAt.getTime(), restored.validUntil.getTime() + 30 * DAY);
    assert.equal((await publicCall('publicReport', token)).statusCode, 200);
    assert.equal((await call('restoreDesignShare', designId)).statusCode, 409, 'nothing to restore');
  });

  it('restore is refused after 30 days', async () => {
    const designId = await seedDesign();
    await call('createDesignShare', designId, { expiresInDays: 0 });
    await call('revokeDesignShare', designId);
    await ReportShare.updateOne({}, { $set: { revokedAt: new Date(Date.now() - 31 * DAY), expiresAt: new Date(Date.now() + DAY) } });
    assert.equal((await call('restoreDesignShare', designId)).body.code, 'restore_unavailable');
  });
});

// ─── Public: published state, expiry, password, deleted (H3, M16) ─

describe('GET /api/public/reports/:token (design link)', () => {
  it('shows the PUBLISHED doc, month and note (not the editor draft, not the shared note); link.kind design; one open', async () => {
    await seedSnapshot('2026-10', { commentary: 'Shared October note' });
    await seedSnapshot('2026-11');
    const designId = await seedDesign();
    const { url } = (await call('createDesignShare', designId, { expiresInDays: 90 })).body.share;
    const res = await publicCall('publicReport', tokenOf(url));
    assert.equal(res.statusCode, 200);
    // UX lane 2 (#1): pdfAvailable tells the page whether to offer Download PDF.
    assert.deepStrictEqual(Object.keys(res.body), ['report', 'brand', 'design', 'link', 'pdfAvailable']);
    assert.equal(typeof res.body.pdfAvailable, 'boolean');
    assert.deepStrictEqual(res.body.link, { kind: 'design' });
    assert.deepStrictEqual(res.body.design, { doc: PUBLISHED_DOC });
    assert.equal(res.body.report.period, '2026-10');
    assert.equal(res.body.report.commentary, 'Published note');
    const json = JSON.stringify(res.body);
    for (const secret of ['Unpublished edit', 'Shared October note', designId, String(WS), 'Client deck']) assert.ok(!json.includes(secret), secret);
    assert.deepStrictEqual(observed.map((o) => o.event), ['report_share_opened']);
    assert.deepStrictEqual(a2Calls.published, [{ designId, workspaceId: String(WS) }]);
  });

  it('an empty published note leaves commentary off; an unpublished design or a missing snapshot answers 404', async () => {
    await seedSnapshot('2026-10');
    const designId = await seedDesign({ published: { period: '2026-10', note: '' } });
    const { url } = (await call('createDesignShare', designId, { expiresInDays: 90 })).body.share;
    const ok = await publicCall('publicReport', tokenOf(url));
    assert.ok(!('commentary' in ok.body.report));

    await ReportDesign.collection.updateOne({}, { $set: { published: null } });
    assert.equal((await publicCall('publicReport', tokenOf(url))).statusCode, 404);
    await ReportDesign.collection.updateOne({}, { $set: { published: { doc: PUBLISHED_DOC, period: '2026-08', note: '', at: new Date() } } });
    assert.equal((await publicCall('publicReport', tokenOf(url))).statusCode, 404, 'snapshot gone');
  });

  it('expired by validUntil: branded 410 link_expired; the TTL row is still there', async () => {
    await seedSnapshot('2026-10');
    const designId = await seedDesign();
    const { url } = (await call('createDesignShare', designId, { expiresInDays: 30 })).body.share;
    await ReportShare.updateOne({}, { $set: { validUntil: new Date(Date.now() - 1000) } });
    const res = await publicCall('publicReport', tokenOf(url));
    assert.equal(res.statusCode, 410);
    assert.deepStrictEqual(res.body, { error: 'This link has expired.', code: 'link_expired', brand: res.body.brand });
    assert.equal(res.body.brand.productName, 'Agency');
    assert.equal(await ReportShare.findValidByToken(tokenOf(url)), null, 'findValidByToken refuses it');
    assert.ok(await ReportShare.findByToken(tokenOf(url)), 'kept for the branded page');
    assert.deepStrictEqual(observed, []);
  });

  it('a deleted design answers 410 report_deleted with the brand, also once revokeDesignShares ran (A2 delete)', async () => {
    await seedSnapshot('2026-10');
    const designId = await seedDesign();
    const { url } = (await call('createDesignShare', designId, { expiresInDays: 90 })).body.share;
    await ReportDesign.deleteOne({ _id: designId });
    assert.equal(await reportService.revokeDesignShares(new mongoose.Types.ObjectId(designId)), 1);
    const res = await publicCall('publicReport', tokenOf(url));
    assert.equal(res.statusCode, 410);
    assert.equal(res.body.code, 'report_deleted');
    assert.equal(res.body.brand.productName, 'Agency');
    assert.equal((await publicCall('publicReportMeta', tokenOf(url))).statusCode, 404);
  });

  it('password: 401 required / invalid with the brand, 200 with it, 429 after 10 wrong tries; no open on refusals', async () => {
    await seedSnapshot('2026-10');
    const designId = await seedDesign();
    const { url } = (await call('createDesignShare', designId, { expiresInDays: 90, password: 'letmein' })).body.share;
    const token = tokenOf(url);

    for (const pw of [undefined, '']) {
      const res = await publicCall('publicReport', token, pw);
      assert.equal(res.statusCode, 401);
      assert.equal(res.body.code, 'password_required');
      assert.equal(res.body.brand.productName, 'Agency');
    }
    const wrong = await publicCall('publicReport', token, 'nope');
    assert.equal(wrong.statusCode, 401);
    assert.equal(wrong.body.code, 'password_invalid');
    assert.deepStrictEqual(observed, []);

    const right = await publicCall('publicReport', token, 'letmein');
    assert.equal(right.statusCode, 200);
    assert.equal(observed.length, 1);

    for (let i = 0; i < 9; i += 1) assert.equal((await publicCall('publicReport', token, `wrong${i}`)).statusCode, 401);
    const locked = await publicCall('publicReport', token, 'letmein');
    assert.equal(locked.statusCode, 429);
    assert.equal(locked.body.code, 'too_many_attempts');
    assert.ok(Number(locked.headers['retry-after']) > 0);
  });
});

// ─── C1: period links and design links never touch each other ────

describe('period rotate vs design link (C1)', () => {
  it('a period rotate (monthly email / classic share) never revokes a design link, and a design replace never kills a period link', async () => {
    const snap = await seedSnapshot('2026-10');
    const designId = await seedDesign();
    const design = (await call('createDesignShare', designId, { expiresInDays: 90 })).body.share;
    const period = await reportService.rotateShare(snap._id, { designId });
    await reportService.rotateShare(snap._id, {});
    await reportService.revokeShares(snap._id);
    assert.ok(await reportService.resolvePublicReport(tokenOf(design.url)), 'design link alive after period rotate + revoke');
    assert.equal(await reportService.resolvePublicReport(period.rawToken), null, 'period link revoked by its own revoke');

    const second = await reportService.rotateShare(snap._id, {});
    await call('createDesignShare', designId, { expiresInDays: 30, replace: true });
    await call('revokeDesignShare', designId);
    await reportService.revokeDesignShares(designId);
    assert.ok(await reportService.resolvePublicReport(second.rawToken), 'period link alive after design replace + revoke');

    const shared = await reportService.findSharedReportIds(WS);
    assert.deepStrictEqual([...shared], [String(snap._id)], 'design links never count as a shared month');
  });

  it('designShareSummaries: live link per design (active), expired ones inactive, turned-off ones left out', async () => {
    const a = await seedDesign();
    const b = await seedDesign();
    const c = await seedDesign();
    await call('createDesignShare', a, { expiresInDays: 0, password: 'secret1' });
    await call('createDesignShare', b, { expiresInDays: 30 });
    await ReportShare.updateOne({ designId: b }, { $set: { validUntil: new Date(Date.now() - 1000) } });
    await call('createDesignShare', c, { expiresInDays: 30 });
    await call('revokeDesignShare', c);
    const map = await reportService.designShareSummaries(WS);
    assert.deepStrictEqual(map.get(a), { active: true, expiresAt: null, hasPassword: true });
    assert.equal(map.get(b).active, false);
    assert.ok(map.get(b).expiresAt);
    assert.equal(map.has(c), false);
    assert.equal((await reportService.designShareSummaries(OTHER_WS)).size, 0);
  });
});

// ─── Period link with a design (H3: its own note; deleted -> 410) ──

describe('period share bound to a design', () => {
  it('report.commentary is the design note for the snapshot month (noteForShare); a deleted design answers 410', async () => {
    const snap = await seedSnapshot('2026-11', { commentary: 'Shared November note' });
    const designId = await seedDesign({ notes: { '2026-11': 'Own November note' } });
    const { rawToken } = await reportService.rotateShare(snap._id, { designId });
    const resolved = await reportService.resolvePublicReport(rawToken);
    assert.equal(resolved.report.commentary, 'Own November note');
    assert.deepStrictEqual(Object.keys(resolved), ['report', 'brand', 'design'], 'period payload shape unchanged');
    assert.deepStrictEqual(a2Calls.note, [{ designId, workspaceId: String(WS), period: '2026-11', snapshotPeriod: '2026-11' }]);

    // An empty own note shows no note (never the shared one).
    await ReportDesign.collection.updateOne({}, { $set: { notes: {} } });
    assert.ok(!('commentary' in (await reportService.resolvePublicReport(rawToken)).report));

    // No design: the shared note, as before.
    const classic = await reportService.createShare(snap._id, {});
    assert.equal((await reportService.resolvePublicReport(classic.rawToken)).report.commentary, 'Shared November note');

    await ReportDesign.deleteOne({ _id: designId });
    const res = await publicCall('publicReport', rawToken);
    assert.equal(res.statusCode, 410);
    assert.equal(res.body.code, 'report_deleted');
  });
});

// ─── Meta (M17) ──────────────────────────────────────────────────

describe('GET /api/public/reports/:token/meta', () => {
  it('description; a password link hides the client name; a design link uses its published month', async () => {
    await seedSnapshot('2026-10', { name: 'Fernway' });
    const designId = await seedDesign();
    const { url } = (await call('createDesignShare', designId, { expiresInDays: 90 })).body.share;
    const meta = await publicCall('publicReportMeta', tokenOf(url));
    assert.equal(meta.statusCode, 200);
    assert.equal(meta.body.title, 'Fernway · October 2026 report');
    assert.equal(meta.body.description, 'October 2026 report prepared by Agency.');

    await call('updateDesignShare', designId, { password: 'hunter22' });
    const locked = await publicCall('publicReportMeta', tokenOf(url));
    assert.equal(locked.body.title, 'Agency report');
    assert.ok(!JSON.stringify(locked.body).includes('Fernway'));
    assert.deepStrictEqual(observed, [], 'meta never counts an open');
  });
});

// ─── Public PDF (M17) ────────────────────────────────────────────

describe('GET /api/public/reports/:token/pdf', () => {
  let generated;
  beforeEach(() => {
    generated = [];
    reportPdfService.generatePdf = async (reportId, opts) => {
      generated.push(['period', String(reportId), opts]);
      return Buffer.from('%PDF-period');
    };
    reportPdfService.generateDesignLinkPdf = async (shareLean) => {
      generated.push(['design', { workspaceId: String(shareLean.workspaceId), designId: String(shareLean.designId) }]);
      return Buffer.from('%PDF-design');
    };
  });

  it('a design link prints through generateDesignLinkPdf; a period link through generatePdf with its design', async () => {
    const snap = await seedSnapshot('2026-10', { name: 'Fern & Co / West' });
    const designId = await seedDesign();
    const { url } = (await call('createDesignShare', designId, { expiresInDays: 90 })).body.share;
    const res = await publicCall('publicReportPdf', tokenOf(url));
    assert.equal(res.statusCode, 200);
    assert.deepStrictEqual(generated, [['design', { workspaceId: String(WS), designId }]]);
    assert.equal(res.headers['content-type'], 'application/pdf');
    assert.equal(res.headers['content-disposition'], 'attachment; filename="Fern-Co-West-2026-10.pdf"');
    assert.equal(String(res.sent), '%PDF-design');
    assert.deepStrictEqual(observed.map((o) => [o.event, o.payload.public]), [['report_pdf_exported', true]]);

    const { rawToken } = await reportService.rotateShare(snap._id, { designId });
    generated = [];
    const period = await publicCall('publicReportPdf', rawToken);
    assert.equal(period.statusCode, 200);
    assert.deepStrictEqual(generated, [['period', String(snap._id), { designId }]]);
  });

  it('honors the password header and the refusals; unknown token 404; renderer errors keep their status', async () => {
    await seedSnapshot('2026-10');
    const designId = await seedDesign();
    const { url } = (await call('createDesignShare', designId, { expiresInDays: 90, password: 'pdfpass' })).body.share;
    assert.equal((await publicCall('publicReportPdf', tokenOf(url))).statusCode, 401);
    assert.equal((await publicCall('publicReportPdf', tokenOf(url), 'pdfpass')).statusCode, 200);
    assert.equal((await publicCall('publicReportPdf', 'f'.repeat(64))).statusCode, 404);
    reportPdfService.generateDesignLinkPdf = async () => {
      throw Object.assign(new Error('PDF generation busy. Try again shortly.'), { status: 429 });
    };
    const busy = await publicCall('publicReportPdf', tokenOf(url), 'pdfpass');
    assert.equal(busy.statusCode, 429);
    await call('revokeDesignShare', designId);
    const off = await publicCall('publicReportPdf', tokenOf(url), 'pdfpass');
    assert.equal(off.statusCode, 410);
    assert.equal(off.body.code, 'link_revoked');
  });

  it('generateDesignLinkPdf: an INTERNAL design-kind token (no password) loads the published state at the published format', async () => {
    reportPdfService.generateDesignLinkPdf = real.generateDesignLinkPdf;
    await seedSnapshot('2026-10');
    const designId = await seedDesign();
    const { url } = (await call('createDesignShare', designId, { expiresInDays: 90, password: 'pw-1234' })).body.share;
    const res = await publicCall('publicReportPdf', tokenOf(url), 'pw-1234');
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(pptr.shareAtGoto.internal, true);
    assert.equal(pptr.shareAtGoto.kind, 'design');
    assert.equal(String(pptr.shareAtGoto.designId), designId);
    assert.equal(pptr.shareAtGoto.passwordHash, null);
    assert.ok(pptr.shareAtGoto.expiresAt.getTime() - Date.now() < 16 * 60 * 1000);
    assert.deepStrictEqual(pptr.resolvedAtGoto.design, { doc: PUBLISHED_DOC }, 'the renderer sees the published doc');
    assert.deepStrictEqual(pptr.calls[0], ['setViewport', { width: 1280, height: 720 }], 'published slide format, not the draft A4');
    assert.equal(await ReportShare.countDocuments({ internal: true }), 0, 'internal token deleted');
    assert.deepStrictEqual(observed.map((o) => o.event), ['report_pdf_exported'], 'the internal load counts no open');
    // The internal token never shows up as the design's link.
    assert.equal((await reportService.designShareSummaries(WS)).get(designId).active, true);
  });
});

// ─── C2: generate refuses a future month ─────────────────────────

describe('POST /reports/generate', () => {
  it('400 for a month that has not started; nothing generated', async () => {
    const now = new Date();
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    const period = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}`;
    for (const body of [{ period }, { period, commentary: 'x' }, { period: '2999-01', regenerate: true }]) {
      const res = mkRes();
      await reportController.generateReport({ workspace: { _id: WS, organizationId: ORG, workspaceNumber: 7 }, body, user: { userId: String(USER) } }, res);
      assert.equal(res.statusCode, 400, JSON.stringify(body));
      assert.deepStrictEqual(res.body, { error: 'That month has not started yet.' });
    }
    assert.equal(await ReportSnapshot.countDocuments({}), 0);
  });
});
