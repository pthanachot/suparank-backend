/**
 * Client Reports QA (crq), wave 2 (BX): public link hardening and the
 * monthly email's frozen link.
 *
 *  1. Password lockout race: a try is counted BEFORE the bcrypt compare, so
 *     30 concurrent wrong tries give at most 10 x 401, then 429.
 *  2. The [timing] log masks long path segments (raw link tokens).
 *  3. The public PDF answers fixed error texts (no renderer internals); the
 *     signed-in PDF route is unchanged.
 *  4. x-report-password as raw text or `b64.<base64url UTF-8>` (Thai).
 *  5. brand.contactEmail: a custom brand's own support address only.
 *  6. H3/UX1: a monthly email's period link shows the doc and note it froze
 *     at send time (page and public PDF), never later edits.
 *  7. UX1: the first successful send publishes the default design for its
 *     month (never backwards, never over a newer publish).
 *
 * Real in-memory MongoDB and the real services; only the edges are faked
 * (puppeteer, SMTP, base URL, brand, flags, audits, observations).
 */
process.env.REPORT_EMAIL_FIRST_PERIOD = process.env.REPORT_EMAIL_FIRST_PERIOD || '2000-01';
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const Module = require('module');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

// ── Fake puppeteer (the public PDF of a frozen link) ──
const pptr = { calls: [], shareAtGoto: null, resolvedAtGoto: null };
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
        pptr.resolvedAtGoto = await reportService.resolvePublicReport(url.split('/r/')[1].split('?')[0]);
      },
      waitForSelector: async () => {},
      $eval: async () => 'ready',
      pdf: async () => new Uint8Array([0x25, 0x50, 0x44, 0x46]),
    }),
    close: async () => {},
  }),
};
const realModuleLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'puppeteer') return fakePuppeteer;
  return realModuleLoad.call(this, request, ...rest);
};

const Subscription = require('../src/models/Subscription');
const Organization = require('../src/models/Organization');
const Workspace = require('../src/models/Workspace');
const User = require('../src/models/User');
const ReportSnapshot = require('../src/models/ReportSnapshot');
const ReportSchedule = require('../src/models/ReportSchedule');
const ReportDelivery = require('../src/models/ReportDelivery');
const ReportEmailSuppression = require('../src/models/ReportEmailSuppression');
const ReportShare = require('../src/models/ReportShare');
const ReportDesign = require('../src/models/ReportDesign');
const reportService = require('../src/services/reportService');
const reportDesignService = require('../src/services/reportDesignService');
const reportPdfService = require('../src/services/reportPdfService');
const monthlyReportService = require('../src/services/monthlyReportService');
const reportController = require('../src/controllers/reportController');
const reportShareController = require('../src/controllers/reportShareController');
const brandService = require('../src/services/brandService');
const domainService = require('../src/services/domainService');
const flagService = require('../src/services/flagService');
const systemSettingsService = require('../src/services/systemSettingsService');
const auditService = require('../src/services/auditService');
const gscService = require('../src/services/gscService');
const emailService = require('../src/utils/emailService');
const observeController = require('../src/controllers/observeController');
const { slowRequestLog, timingLine } = require('../src/middleware/slowRequestLog');

const WS = new mongoose.Types.ObjectId();
const ORG = new mongoose.Types.ObjectId();
const USER = new mongoose.Types.ObjectId();
const P = '2026-11';
const FRESH = new Date('2026-12-03T05:00:00Z');
const REVIEW = new Date('2026-12-03T13:20:00Z');
const SEND = new Date('2026-12-04T13:20:00Z');
const hours = (d, h) => new Date(d.getTime() + h * 60 * 60 * 1000);

const AGENCY_BRAND = { productName: 'Fernway', primaryColor: '#123456', isCustom: true, supportEmail: 'hello@fernway.agency' };

const env = {};
const real = {};
let audits;
let observed;
let sent;
let sendImpl;
let seq = 0;

before(async () => {
  for (const k of ['APP_URL', 'PUPPETEER_EXECUTABLE_PATH', 'REPORT_UNSUBSCRIBE_SECRET', 'ACCESS_TOKEN_SECRET']) env[k] = process.env[k];
  process.env.APP_URL = 'https://app.example.test';
  process.env.PUPPETEER_EXECUTABLE_PATH = process.execPath;
  process.env.REPORT_UNSUBSCRIBE_SECRET = 'crq-wave2-secret';
  process.env.ACCESS_TOKEN_SECRET = 'crq-wave2-access-secret';
  await connect();
  await Promise.all([
    ReportSnapshot.init(),
    ReportShare.init(),
    ReportDesign.init(),
    ReportDelivery.init(),
    ReportSchedule.init(),
    ReportEmailSuppression.init(),
    User.init(),
    Workspace.init(),
  ]);
  Object.assign(real, {
    getBrandForOrg: brandService.getBrandForOrg,
    resolveBaseUrl: domainService.resolveBaseUrl,
    isFlagLive: flagService.isFlagLive,
    getSettings: systemSettingsService.getSettings,
    fromReq: auditService.fromReq,
    record: auditService.record,
    refreshSiteStats: gscService.refreshSiteStats,
    sendEmail: emailService.sendEmail,
    recordObservation: observeController.recordObservation,
    generatePdf: reportPdfService.generatePdf,
    generateDesignLinkPdf: reportPdfService.generateDesignLinkPdf,
  });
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
  audits = [];
  observed = [];
  sent = [];
  sendImpl = null;
  pptr.calls = [];
  pptr.shareAtGoto = null;
  pptr.resolvedAtGoto = null;
  reportService._resetPasswordAttempts();
  brandService.getBrandForOrg = async () => ({ brand: { ...AGENCY_BRAND }, entitled: true });
  domainService.resolveBaseUrl = async () => 'https://agency.example';
  flagService.isFlagLive = async () => false;
  systemSettingsService.getSettings = () => ({ emailNotificationsEnabled: true });
  auditService.fromReq = (req, entry) => audits.push(entry);
  auditService.record = (entry) => audits.push(entry);
  gscService.refreshSiteStats = async () => {};
  emailService.sendEmail = async (o) => {
    if (sendImpl) await sendImpl(o);
    sent.push(o);
    return { messageId: `<m${sent.length}@test>` };
  };
  observeController.recordObservation = (event, payload) => observed.push({ event, payload });
});

afterEach(() => {
  brandService.getBrandForOrg = real.getBrandForOrg;
  domainService.resolveBaseUrl = real.resolveBaseUrl;
  flagService.isFlagLive = real.isFlagLive;
  systemSettingsService.getSettings = real.getSettings;
  auditService.fromReq = real.fromReq;
  auditService.record = real.record;
  gscService.refreshSiteStats = real.refreshSiteStats;
  emailService.sendEmail = real.sendEmail;
  observeController.recordObservation = real.recordObservation;
  reportPdfService.generatePdf = real.generatePdf;
  reportPdfService.generateDesignLinkPdf = real.generateDesignLinkPdf;
});

// ─── Fixtures (public link tests) ────────────────────────────────

const docWith = (text, format = 'a4-portrait') => ({
  format,
  pages: [{ id: 'p1', name: 'Cover', blocks: [{ id: 'h1', type: 'heading', x: 40, y: 40, w: 400, h: 80, props: { text } }] }],
});

async function seedPublicWorkspace() {
  await Organization.collection.insertOne({ _id: ORG, name: 'Fernway', lifecycleStatus: 'active' });
  await Workspace.collection.insertOne({ _id: WS, name: 'Acme', organizationId: ORG, workspaceNumber: 7 });
}

async function seedSnapshot(period = '2026-10', commentary = 'Shared month note') {
  return ReportSnapshot.create({
    workspaceId: WS,
    organizationId: ORG,
    period,
    generatedAt: new Date('2026-12-01T03:30:00Z'),
    data: { workspaceName: 'Acme', commentary, content: { total: 4 }, tracker: null, gsc: null },
  });
}

async function seedDesign({ doc = docWith('Live draft'), published = { period: '2026-10', note: 'Published note' }, notes = {} } = {}) {
  const { insertedId } = await ReportDesign.collection.insertOne({
    workspaceId: WS,
    organizationId: ORG,
    name: 'Client deck',
    version: 3,
    isDefault: false,
    noteSync: false,
    notes,
    doc,
    published: published
      ? { doc: docWith('Published layout', 'slide-16x9'), period: published.period, note: published.note, at: new Date('2026-12-02T00:00:00Z'), version: 3 }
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

async function createLink(designId, body) {
  const res = mkRes();
  await reportShareController.createDesignShare(
    { workspace: { _id: WS, organizationId: ORG, workspaceNumber: 7 }, params: { workspaceNumber: '7', designId }, body, user: { userId: String(USER) } },
    res
  );
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  return res.body.share.url.split('/r/')[1];
}

async function publicCall(handler, token, password) {
  const res = mkRes();
  await reportController[handler]({ params: { token }, headers: password === undefined ? {} : { 'x-report-password': password } }, res);
  return res;
}

const b64 = (text) => `b64.${Buffer.from(text, 'utf8').toString('base64url')}`;

// ─── 1. Password lockout race ────────────────────────────────────

describe('password lockout under concurrency', () => {
  it('30 concurrent wrong tries: at most 10 x 401, the rest 429; the right password is then locked too', async () => {
    await seedPublicWorkspace();
    await seedSnapshot();
    const token = await createLink(await seedDesign(), { expiresInDays: 90, password: 'correct-horse' });
    const tally = {};
    await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        reportService.resolvePublicReport(token, { password: `wrong-${i}` }).then(
          () => 'ok',
          (e) => `${e.status} ${e.code}`
        ).then((k) => {
          tally[k] = (tally[k] || 0) + 1;
        })
      )
    );
    assert.ok((tally['401 password_invalid'] || 0) <= reportService.PASSWORD_MAX_FAILS, JSON.stringify(tally));
    assert.equal(tally['401 password_invalid'], 10, JSON.stringify(tally));
    assert.equal(tally['429 too_many_attempts'], 20, JSON.stringify(tally));
    assert.equal(tally.ok, undefined);
    await assert.rejects(reportService.resolvePublicReport(token, { password: 'correct-horse' }), (e) => e.status === 429);
    assert.deepStrictEqual(observed, [], 'no open counted');
  });

  it('a matching password gives its try back: 9 wrong + right + 1 wrong still answer, the next try is locked', async () => {
    await seedPublicWorkspace();
    await seedSnapshot();
    const token = await createLink(await seedDesign(), { expiresInDays: 90, password: 'correct-horse' });
    for (let i = 0; i < 9; i += 1) assert.equal((await publicCall('publicReport', token, `nope-${i}`)).statusCode, 401);
    // Concurrent right passwords never lock each other out.
    const rights = await Promise.all([1, 2, 3].map(() => publicCall('publicReport', token, 'correct-horse')));
    assert.deepStrictEqual(rights.map((r) => r.statusCode), [200, 200, 200]);
    assert.equal((await publicCall('publicReport', token, 'nope-last')).statusCode, 401, 'the 10th wrong try');
    const locked = await publicCall('publicReport', token, 'correct-horse');
    assert.equal(locked.statusCode, 429);
    assert.equal(locked.body.code, 'too_many_attempts');
  });
});

// ─── 2. Timing log ───────────────────────────────────────────────

describe('[timing] log', () => {
  function run(url, { ms = 900, minMs = 250 } = {}) {
    const lines = [];
    let t = 1000;
    const mw = slowRequestLog({ minMs, log: (l) => lines.push(l), now: () => t });
    const req = { method: 'GET', originalUrl: url, _srTiming: { dbMs: 12.4, dbOps: 3 } };
    const res = new EventEmitter();
    res.statusCode = 200;
    let nexted = false;
    mw(req, res, () => {
      nexted = true;
    });
    t += ms;
    res.emit('finish');
    assert.equal(nexted, true);
    return lines;
  }

  it('masks every segment of 20+ characters (raw link tokens, ids) and drops the query string', () => {
    const token = 'a1'.repeat(32);
    const lines = run(`/api/public/reports/${token}/pdf?x=${token}`);
    assert.deepStrictEqual(lines, ['[timing] GET /api/public/reports/:id/pdf 200 900ms db=12ms/3q']);
    assert.ok(!lines[0].includes(token));
    const ws = run('/api/workspace/7/report-designs/65a1b2c3d4e5f6a7b8c9d0e1/share');
    assert.deepStrictEqual(ws, ['[timing] GET /api/workspace/7/report-designs/:id/share 200 900ms db=12ms/3q']);
  });

  it('fast requests are not logged; timingLine has no db part without timing data', () => {
    assert.deepStrictEqual(run('/api/public/reports/abc', { ms: 100 }), []);
    assert.equal(timingLine({ method: 'POST', originalUrl: '/api/auth/reset/' + 'x'.repeat(40) }, 204, 300), '[timing] POST /api/auth/reset/:id 204 300ms');
  });
});

// ─── 3. Public PDF errors ────────────────────────────────────────

describe('public PDF errors are fixed texts', () => {
  it('501 / 429 / 503 / 504 / other answer fixed messages, never the renderer message; the signed-in route keeps its message', async () => {
    await seedPublicWorkspace();
    const snap = await seedSnapshot();
    const token = await createLink(await seedDesign(), { expiresInDays: 90 });
    const leak = 'Failed to launch the browser process! /app/node_modules/puppeteer/.cache/chrome/linux-131/chrome-linux64/chrome';
    const cases = [
      [501, 501, 'PDF download is not available right now.', 'pdf_unavailable'],
      [429, 429, 'The PDF is busy. Try again in a minute.', 'pdf_busy'],
      [503, 503, 'The PDF is busy. Try again in a minute.', 'pdf_busy'],
      [504, 504, 'The PDF is busy. Try again in a minute.', 'pdf_busy'],
      [404, 500, 'Could not make the PDF.', 'pdf_failed'],
      [undefined, 500, 'Could not make the PDF.', 'pdf_failed'],
    ];
    const realWarn = console.warn;
    const realError = console.error;
    console.warn = () => {};
    console.error = () => {};
    try {
      for (const [thrown, status, error, code] of cases) {
        reportPdfService.generateDesignLinkPdf = async () => {
          throw Object.assign(new Error(leak), thrown ? { status: thrown } : {});
        };
        const res = await publicCall('publicReportPdf', token);
        assert.equal(res.statusCode, status, String(thrown));
        assert.deepStrictEqual(res.body, { error, code });
        if (status === 429 || status === 503 || status === 504) assert.ok(Number(res.headers['retry-after']) > 0);
      }

      // The signed-in editor route is unchanged: it shows the service message.
      reportPdfService.generatePdf = async () => {
        throw Object.assign(new Error('PDF export is not available on this server (no chrome).'), { status: 501 });
      };
      const res = mkRes();
      await reportController.downloadPdf(
        { workspace: { _id: WS, organizationId: ORG, workspaceNumber: 7 }, params: { period: snap.period }, query: {}, user: { userId: String(USER) } },
        res
      );
      assert.equal(res.statusCode, 501);
      assert.deepStrictEqual(res.body, { error: 'PDF export is not available on this server (no chrome).' });
    } finally {
      console.warn = realWarn;
      console.error = realError;
    }
    assert.equal(observed.filter((o) => o.event === 'report_pdf_exported').length, 0, 'a failed PDF records no export');
  });
});

// ─── 4. Non-Latin passwords ──────────────────────────────────────

describe('x-report-password: raw text or b64.<base64url UTF-8>', () => {
  it('decodeLinkPassword', () => {
    const { decodeLinkPassword } = reportService;
    assert.equal(decodeLinkPassword(undefined), undefined);
    assert.equal(decodeLinkPassword(''), '');
    assert.equal(decodeLinkPassword('plain text'), 'plain text');
    assert.equal(decodeLinkPassword(b64('รหัสผ่าน')), 'รหัสผ่าน');
    // Standard base64 (with padding) is accepted too.
    assert.equal(decodeLinkPassword(`b64.${Buffer.from('ไทย?>', 'utf8').toString('base64')}`), 'ไทย?>');
    assert.equal(decodeLinkPassword('b64.'), '');
    for (const bad of ['b64.***', 'b64.abcde', 'b64.a b', `b64.${Buffer.from([0xff, 0xfe, 0xfd]).toString('base64url')}`, `b64.${'A'.repeat(2000)}`, `b64.${Buffer.from('ab\u0000cd').toString('base64url')}`]) {
      assert.equal(decodeLinkPassword(bad), null, bad.slice(0, 20));
    }
  });

  it('a Thai password opens the link through the b64 form (and as raw text); a bad b64 value is a wrong try', async () => {
    await seedPublicWorkspace();
    await seedSnapshot();
    const thai = 'รหัสลับสุดยอด';
    const token = await createLink(await seedDesign(), { expiresInDays: 90, password: thai });

    const ok = await publicCall('publicReport', token, b64(thai));
    assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
    assert.equal((await publicCall('publicReport', token, thai)).statusCode, 200, 'raw text still works');
    assert.equal((await publicCall('publicReportPdf', token, b64(thai))).statusCode !== 401, true, 'the PDF honors it too');

    const empty = await publicCall('publicReport', token, 'b64.');
    assert.equal(empty.statusCode, 401);
    assert.equal(empty.body.code, 'password_required');
    const wrong = await publicCall('publicReport', token, b64('รหัสผิด'));
    assert.equal(wrong.body.code, 'password_invalid');
    const bad = await publicCall('publicReport', token, 'b64.%%%');
    assert.equal(bad.statusCode, 401);
    assert.equal(bad.body.code, 'password_invalid');
    // Bad values count like wrong passwords (2 so far): 8 more lock the link.
    for (let i = 0; i < 8; i += 1) await publicCall('publicReport', token, 'b64.!!');
    assert.equal((await publicCall('publicReport', token, b64(thai))).statusCode, 429);
  });
});

// ─── 5. Agency contact ───────────────────────────────────────────

describe('brand.contactEmail', () => {
  it('a custom brand with its own support address: on the page, the 401 and the 410 bodies; never in meta', async () => {
    await seedPublicWorkspace();
    await seedSnapshot();
    const designId = await seedDesign();
    const token = await createLink(designId, { expiresInDays: 90 });
    const page = await publicCall('publicReport', token);
    assert.equal(page.body.brand.contactEmail, 'hello@fernway.agency');
    assert.equal(page.body.brand.supportEmail, undefined, 'never the raw field');
    assert.equal((await publicCall('publicReportMeta', token)).body.brand.contactEmail, undefined);

    await reportService.revokeDesignShare({ workspaceId: WS, designId });
    const off = await publicCall('publicReport', token);
    assert.equal(off.statusCode, 410);
    assert.equal(off.body.brand.contactEmail, 'hello@fernway.agency');

    const other = await createLink(await seedDesign(), { expiresInDays: 90, password: 'secret-1' });
    const locked = await publicCall('publicReport', other);
    assert.equal(locked.statusCode, 401);
    assert.equal(locked.body.brand.contactEmail, 'hello@fernway.agency');
  });

  it('left out for the platform brand, the platform address or domain, and invalid or unsafe addresses', async () => {
    await seedPublicWorkspace();
    await seedSnapshot();
    const token = await createLink(await seedDesign(), { expiresInDays: 90 });
    const brands = [
      { ...AGENCY_BRAND, isCustom: false },
      { ...AGENCY_BRAND, supportEmail: brandService.HARDCODED_DEFAULTS.supportEmail },
      { ...AGENCY_BRAND, supportEmail: 'help@suparank.ai' },
      { ...AGENCY_BRAND, supportEmail: 'ops@app.example.test' },
      { ...AGENCY_BRAND, supportEmail: 'not-an-email' },
      { ...AGENCY_BRAND, supportEmail: 'x"onclick=alert(1)@evil.example' },
      { ...AGENCY_BRAND, supportEmail: '' },
      { ...AGENCY_BRAND, supportEmail: undefined },
    ];
    for (const brand of brands) {
      brandService.getBrandForOrg = async () => ({ brand });
      const res = await publicCall('publicReport', token);
      assert.equal(res.statusCode, 200);
      assert.equal('contactEmail' in res.body.brand, false, JSON.stringify(brand.supportEmail));
    }
  });
});

// ─── 6. Frozen period links (page + public PDF) ──────────────────

describe('a period link with a frozen state', () => {
  it('shows the frozen doc and note, not the live design or note; a deleted design still answers 410', async () => {
    await seedPublicWorkspace();
    const snap = await seedSnapshot('2026-11', 'Shared November note');
    const designId = await seedDesign({ doc: docWith('Live edit after the send'), notes: { '2026-11': 'Live own note' } });
    const frozen = { doc: reportDesignService.publicDoc(reportDesignService.sanitizeDoc(docWith('Sent layout', 'slide-16x9'))), note: 'Sent note', at: new Date() };
    const { rawToken } = await reportService.createShare(snap._id, { designId, frozen });
    const res = await publicCall('publicReport', rawToken);
    assert.equal(res.statusCode, 200);
    const json = JSON.stringify(res.body);
    assert.ok(json.includes('Sent layout'));
    assert.ok(!json.includes('Live edit after the send'));
    assert.equal(res.body.report.commentary, 'Sent note');
    assert.equal(res.body.design.doc.format, 'slide-16x9');

    // A link from before (no frozen) keeps today's behaviour: the live design and own note.
    const old = await reportService.createShare(snap._id, { designId });
    const live = await reportService.resolvePublicReport(old.rawToken);
    assert.ok(JSON.stringify(live.design).includes('Live edit after the send'));
    assert.equal(live.report.commentary, 'Live own note');

    // Classic layout frozen (doc null): the classic page with the frozen note.
    const classic = await reportService.createShare(snap._id, { frozen: { doc: null, note: '', at: new Date() } });
    const classicView = await reportService.resolvePublicReport(classic.rawToken);
    assert.deepStrictEqual(Object.keys(classicView), ['report', 'brand']);
    assert.ok(!('commentary' in classicView.report), 'the empty note that was sent, not the shared note added later');

    await ReportDesign.deleteOne({ _id: designId });
    const gone = await publicCall('publicReport', rawToken);
    assert.equal(gone.statusCode, 410);
    assert.equal(gone.body.code, 'report_deleted');
  });

  it('the public PDF prints the frozen state: the internal row carries it, pages sized by the frozen doc', async () => {
    await seedPublicWorkspace();
    const snap = await seedSnapshot('2026-11');
    const designId = await seedDesign({ doc: docWith('Live edit after the send', 'a4-portrait'), notes: { '2026-11': 'Live own note' } });
    const frozen = { doc: reportDesignService.publicDoc(reportDesignService.sanitizeDoc(docWith('Sent layout', 'slide-16x9'))), note: 'Sent note', at: new Date() };
    const { rawToken } = await reportService.createShare(snap._id, { designId, frozen });
    const res = await publicCall('publicReportPdf', rawToken);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(pptr.shareAtGoto.internal, true);
    assert.equal(pptr.shareAtGoto.frozen.note, 'Sent note');
    assert.ok(JSON.stringify(pptr.resolvedAtGoto.design).includes('Sent layout'));
    assert.equal(pptr.resolvedAtGoto.report.commentary, 'Sent note');
    assert.deepStrictEqual(pptr.calls[0], ['setViewport', { width: 1280, height: 720 }], 'the frozen slide format, not the live A4');
    assert.equal(await ReportShare.countDocuments({ internal: true }), 0, 'internal token deleted');

    // The signed-in editor PDF still prints the live draft (no frozen state on its row).
    pptr.calls = [];
    await reportPdfService.generatePdf(snap._id, { designId });
    assert.equal(pptr.shareAtGoto.frozen, undefined);
    assert.ok(JSON.stringify(pptr.resolvedAtGoto.design).includes('Live edit after the send'));
    assert.equal(pptr.calls[0][1].width !== 1280, true, 'the live A4 format');
  });
});

// ─── 7. Monthly email: freeze at send, publish forward ───────────

async function mkUser(email) {
  seq += 1;
  return User.create({ userId: 950000 + seq, email, status: 'active', preferences: { emailNotifications: true } });
}

async function seedOrg() {
  seq += 1;
  const owner = await mkUser(`owner${seq}@agency.co`);
  const org = await Organization.create({ name: `Agency ${seq}`, slug: `agency-w2-${seq}`, ownerId: owner._id, lifecycleStatus: 'active' });
  await Subscription.create({ organizationId: org._id, planId: 'agency-monthly', status: 'active', stripeSubscriptionId: `sub_w2_${seq}` });
  return { owner, org };
}

async function seedClient({ owner, org }, { commentary = 'Shared note' } = {}) {
  seq += 1;
  const ws = await Workspace.create({ workspaceNumber: 300000 + seq, userId: owner._id, organizationId: org._id, name: `Client ${seq}` });
  await ReportSnapshot.create({
    workspaceId: ws._id,
    organizationId: org._id,
    period: P,
    generatedAt: FRESH,
    data: { workspaceName: ws.name, reportTitle: ws.name, commentary, content: { total: 3 }, tracker: null, gsc: null, outcomes: null },
  });
  return ws;
}

async function seedDefaultDesign(ws, { text = 'Sent layout', note = 'Sent note', published = null } = {}) {
  const design = await ReportDesign.create({
    workspaceId: ws._id,
    organizationId: ws.organizationId,
    name: 'Monthly',
    doc: docWith(text),
    version: 4,
    noteSync: false,
    notes: { [P]: note },
    ...(published ? { published } : {}),
  });
  await reportDesignService.setDefault(ws._id, design._id);
  return design;
}

const linkOf = (mail) => mail.html.match(/\/r\/([0-9a-f]{64})/)[1];
const clientMails = () => sent.filter((o) => / report$/.test(o.subject));
const tick = (now) => monthlyReportService.tick({ now });

describe('monthly email: the link shows what was sent', () => {
  it('freezes the design doc and note on its link; later edits never reach the client; an unpublished default design gets published', async () => {
    const o = await seedOrg();
    const ws = await seedClient(o);
    const design = await seedDefaultDesign(ws);
    await tick(REVIEW);
    await tick(SEND);
    const mails = clientMails();
    assert.equal(mails.length, 1, 'the owner copy');
    const token = linkOf(mails[0]);

    const share = await ReportShare.findOne({ tokenHash: ReportShare.hashToken(token) }).lean();
    assert.equal(String(share.designId), String(design._id));
    assert.ok(JSON.stringify(share.frozen.doc).includes('Sent layout'));
    assert.equal(share.frozen.note, 'Sent note');
    assert.ok(share.frozen.at);

    const stored = await ReportDesign.findById(design._id).lean();
    assert.equal(stored.published.period, P, 'published for the month sent');
    assert.equal(stored.published.note, 'Sent note');
    assert.equal(stored.published.version, 4);
    assert.equal(stored.published.by, null);
    assert.ok(JSON.stringify(stored.published.doc).includes('Sent layout'));
    assert.equal(stored.updatedAt.getTime(), design.updatedAt.getTime(), 'no updatedAt change');

    // The agency edits the layout and the note after the send.
    await ReportDesign.collection.updateOne({ _id: design._id }, { $set: { doc: docWith('Edited later'), [`notes.${P}`]: 'Edited note', version: 5 } });
    const view = await reportService.resolvePublicReport(token);
    assert.ok(JSON.stringify(view.design).includes('Sent layout'));
    assert.ok(!JSON.stringify(view.design).includes('Edited later'));
    assert.equal(view.report.commentary, 'Sent note');
  });

  it('a resend keeps what the first send showed', async () => {
    const o = await seedOrg();
    const ws = await seedClient(o);
    await ReportSchedule.findOneAndUpdate(
      { workspaceId: ws._id },
      {
        $set: {
          organizationId: ws.organizationId,
          version: 1,
          ownerCopy: false,
          contacts: ['a@c.co', 'b@c.co'].map((email) => ({ email, name: null, addedAt: new Date('2026-11-01'), consentAt: new Date('2026-11-01'), unsubscribedAt: null })),
        },
      },
      { upsert: true }
    );
    const design = await seedDefaultDesign(ws);
    await tick(REVIEW);
    sendImpl = (m) => {
      if (m.to === 'b@c.co') throw new Error('timeout');
    };
    await tick(SEND);
    sendImpl = null;
    assert.equal((await ReportDelivery.findOne({ workspaceId: ws._id }).lean()).status, 'partially_sent');
    const token = linkOf(clientMails()[0]);

    await ReportDesign.collection.updateOne({ _id: design._id }, { $set: { doc: docWith('Edited later'), [`notes.${P}`]: 'Edited note' } });
    await monthlyReportService.resendRecipient({ workspaceId: ws._id, period: P, email: 'b@c.co', now: hours(SEND, 1) });
    const mails = clientMails();
    assert.equal(mails.length, 2);
    assert.equal(linkOf(mails[1]), token, 'the same link');
    const share = await ReportShare.findOne({ tokenHash: ReportShare.hashToken(token) }).lean();
    assert.ok(JSON.stringify(share.frozen.doc).includes('Sent layout'));
    assert.equal(share.frozen.note, 'Sent note');
  });

  it('a pass that reached nobody does not pin its state: the retry that sends freezes what it sends', async () => {
    const o = await seedOrg();
    const ws = await seedClient(o);
    const design = await seedDefaultDesign(ws);
    await tick(REVIEW);
    sendImpl = () => {
      throw new Error('smtp down');
    };
    await tick(SEND);
    sendImpl = null;
    assert.equal((await ReportDelivery.findOne({ workspaceId: ws._id }).lean()).status, 'failed');
    assert.equal((await ReportDesign.findById(design._id).lean()).published, null, 'nothing published while nobody got it');

    // No approval step: the retry sends what is current.
    await ReportDesign.collection.updateOne({ _id: design._id }, { $set: { doc: docWith('Fixed before the retry'), [`notes.${P}`]: 'Fixed note', version: 5 } });
    await tick(hours(SEND, 1));
    const mails = clientMails();
    assert.equal(mails.length, 1);
    const share = await ReportShare.findOne({ tokenHash: ReportShare.hashToken(linkOf(mails[0])) }).lean();
    assert.ok(JSON.stringify(share.frozen.doc).includes('Fixed before the retry'));
    assert.equal(share.frozen.note, 'Fixed note');
    const stored = await ReportDesign.findById(design._id).lean();
    assert.equal(stored.published.period, P);
    assert.equal(stored.published.version, 5);
  });

  it('publishing moves an older published month forward, never over a newer publish', async () => {
    const o = await seedOrg();
    const older = await seedClient(o);
    const newer = await seedClient(o);
    const pub = (period, text) => ({ doc: docWith(text), period, note: 'Manual note', at: new Date('2026-12-01T00:00:00Z'), by: null, version: 2 });
    const a = await seedDefaultDesign(older, { published: pub('2026-10', 'October layout') });
    const b = await seedDefaultDesign(newer, { published: pub('2026-12', 'December layout') });
    await tick(REVIEW);
    await tick(SEND);
    assert.equal(clientMails().length, 2);

    const movedA = await ReportDesign.findById(a._id).lean();
    assert.equal(movedA.published.period, P, 'October moved forward to November');
    assert.equal(movedA.published.note, 'Sent note');
    assert.ok(JSON.stringify(movedA.published.doc).includes('Sent layout'));

    const keptB = await ReportDesign.findById(b._id).lean();
    assert.equal(keptB.published.period, '2026-12', 'a newer manual publish is never moved backwards');
    assert.ok(JSON.stringify(keptB.published.doc).includes('December layout'));
    assert.equal(keptB.published.note, 'Manual note');
  });
});
