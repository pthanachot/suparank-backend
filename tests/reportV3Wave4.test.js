/**
 * Client Reports v3, wave 4 (SPEC-V3 section 15, lane B): final polish.
 *  (1) client copy: no next step and no highlight carries a semicolon or an
 *      em dash (new snapshots, stored snapshots read through
 *      presentReportData, quotes from AI answers);
 *  (2) report images: DELETE always hides; a purge deletes hidden images
 *      nothing in the org uses once they were hidden over an hour ago. It
 *      runs on every DELETE and before an upload is refused for a cap;
 *  (3) an agency template's docVersion bumps only when a field key is
 *      ADDED (or the layout changes): a removed field changes nothing in
 *      linked reports.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const reportService = require('../src/services/reportService');

const BAD = /[;—]/;
const assertClean = (s, where) => assert.ok(!BAD.test(s), `${where}: ${s}`);

// ─── (1) Next steps and highlights ───────────────────────────────

describe('wave 4: next steps and highlights carry no semicolon or em dash', () => {
  const entry = (prompt, platforms) => ({
    e: { prompt, platforms, ownBrand: 'Pipedrive', domain: 'pipedrive.com', isHidden: null },
    vis: 0,
  });
  const p = (platformId, extra = {}) => ({ platformId, mentioned: false, cited: false, brandRanking: [], ...extra });
  const own = { brandName: 'Pipedrive', isTargetBrand: true };

  it('every action tier, with and without a rival, reads as separate sentences', () => {
    const out = reportService._aiVisibilityActions([
      entry('best crm for sales teams', [p('chatgpt', { brandRanking: [{ brandName: 'HubSpot' }] }), p('gemini')]),
      entry('crm for freelancers', [p('chatgpt'), p('gemini')]),
      entry('best crm for startups', [p('chatgpt', { mentioned: true, brandRanking: [own] }), p('gemini', { brandRanking: [{ brandName: 'HubSpot' }] })]),
    ]);
    assert.deepEqual(out, [
      'Pipedrive is not mentioned by ChatGPT or Gemini for “best crm for sales teams”. HubSpot is named first there. ' +
        'Next step: publish a page that answers this question directly and compares Pipedrive with HubSpot.',
      'Pipedrive is not mentioned by ChatGPT or Gemini for “crm for freelancers”. ' +
        'Next step: publish a page that answers this question directly. AI answers then have a source that names Pipedrive.',
      'Pipedrive is named by ChatGPT but not by Gemini for “best crm for startups”. Gemini names HubSpot first. ' +
        'Next step: make the page that answers this question easy to quote, with a direct answer and current facts about Pipedrive.',
    ]);
    const more = reportService._aiVisibilityActions([
      entry('simple crm', [p('chatgpt', { mentioned: true, cited: true, brandRanking: [{ brandName: 'Zoho' }, own] })]),
      entry('crm with email sync', [p('chatgpt', { mentioned: true, brandRanking: [own] })]),
      entry('crm for small teams', [p('chatgpt', { mentioned: true, brandRanking: [own] }), p('gemini')]),
    ]);
    assert.equal(more.length, 3);
    assert.ok(more[0].includes('for “crm for small teams”. Next step:'), more[0]);
    for (const s of [...out, ...more]) assertClean(s, 'action');
  });

  it('stored next steps with the old semicolon read as separate sentences (both rival forms, also the pre-17 Dec wording)', () => {
    const stored = [
      'Acme is not mentioned by ChatGPT for “best crm”; HubSpot is named first there. Next step: publish a page that answers this question directly and compares Acme with HubSpot.',
      'Acme is named by ChatGPT but not by Gemini for “crm for startups”; Gemini names HubSpot first. Next step: make the page that answers this question easy to quote, with a direct answer and current facts about Acme.',
      'Acme is not mentioned by any of the 4 AI engines checked for “crm for teams”; Close is named first there. Next step: a page that answers this question directly and compares Acme with Close.',
    ];
    const data = { tracker: { promptSuggestions: [...stored] } };
    const out = reportService.presentReportData(data);
    assert.deepEqual(out.tracker.promptSuggestions, [
      'Acme is not mentioned by ChatGPT for “best crm”. HubSpot is named first there. Next step: publish a page that answers this question directly and compares Acme with HubSpot.',
      'Acme is named by ChatGPT but not by Gemini for “crm for startups”. Gemini names HubSpot first. Next step: make the page that answers this question easy to quote, with a direct answer and current facts about Acme.',
      'Acme is not mentioned by any of the 4 AI engines checked for “crm for teams”. Close is named first there. Next step: publish a page that answers this question directly and compares Acme with Close.',
    ]);
    assert.deepEqual(data.tracker.promptSuggestions, stored, 'the stored data is never mutated');
    // Today's copy is left as is (same object when nothing changes).
    const current = { tracker: { promptSuggestions: out.tracker.promptSuggestions } };
    assert.equal(reportService.presentReportData(current).tracker, current.tracker);
  });

  it('_quotePunctuation: a dash or semicolon becomes a comma, never a stray one; other text is the same string', () => {
    const q = reportService._quotePunctuation;
    const plain = 'Pipedrive is a CRM, priced at $1,000 a year (for teams).';
    assert.equal(q(plain), plain);
    assert.equal(q('Pipedrive — a sales CRM — is simple.'), 'Pipedrive, a sales CRM, is simple.');
    assert.equal(q('Pipedrive—simple'), 'Pipedrive, simple');
    assert.equal(q('HubSpot suits marketing; Pipedrive suits sales.'), 'HubSpot suits marketing, Pipedrive suits sales.');
    assert.equal(q('Fast, — and cheap'), 'Fast, and cheap');
    assert.equal(q('…— Pipedrive leads'), '…Pipedrive leads');
    assert.equal(q('Pipedrive leads —…'), 'Pipedrive leads…');
    assert.equal(q('Pipedrive (— the CRM —) wins.'), 'Pipedrive (the CRM) wins.');
    assert.equal(q('— Pipedrive.'), 'Pipedrive.');
    assert.equal(q('as G2 puts it; "Pipedrive is easy"'), 'as G2 puts it, "Pipedrive is easy"');
    assert.equal(q('a — ; b'), 'a, b');
    assert.equal(q(null), null);
  });

  it('highlights from AI answers with dashes and semicolons: quotes, prompts and next steps are all clean, the brand stays', () => {
    const answer = (text, extra = {}) => ({ aiResponse: text, citedUrls: [], brandRanking: [], position: null, ...extra });
    const perMonitor = [
      {
        tracker: { name: 'Main', domain: 'pipedrive.com' },
        brandName: 'Pipedrive',
        isHidden: null,
        view: {
          competitorResults: [],
          results: [
            {
              prompt: 'best crm for sales teams',
              platforms: [
                {
                  platformId: 'chatgpt', mentioned: true, cited: true,
                  ...answer('For sales teams — especially small ones — Pipedrive is a strong pick; its pipeline view is simple.', {
                    citedUrls: ['https://pipedrive.com/en/features'], brandRanking: [{ brandName: 'Pipedrive', isTargetBrand: true }], position: 1,
                  }),
                },
              ],
            },
            {
              prompt: 'crm for agencies',
              platforms: [
                {
                  platformId: 'gemini', mentioned: false, cited: false,
                  ...answer('Agencies often pick HubSpot — it bundles marketing; Zoho is cheaper.', { brandRanking: [{ brandName: 'HubSpot' }] }),
                },
              ],
            },
            {
              prompt: 'how to manage client projects',
              platforms: [
                {
                  platformId: 'claude', mentioned: false, cited: false,
                  ...answer('Start with a shared board — then add time tracking; review weekly. Keep the client informed — always.'),
                },
              ],
            },
          ],
        },
      },
    ];
    const t = reportService._trackerEnrichment(perMonitor);
    const kinds = t.highlights.map((h) => h.kind);
    assert.deepEqual(kinds, ['win', 'competitor', 'absence']);
    for (const h of t.highlights) {
      for (const [k, v] of Object.entries(h)) if (typeof v === 'string') assertClean(v, `highlight ${h.kind}.${k}`);
    }
    const win = t.highlights[0];
    assert.ok(win.excerpt.includes('For sales teams, especially small ones, Pipedrive is a strong pick, its pipeline view is simple.'), win.excerpt);
    assert.ok(t.highlights[1].excerpt.includes('HubSpot, it bundles marketing, Zoho is cheaper.'), t.highlights[1].excerpt);
    assert.equal(t.highlights[2].excerpt, 'Start with a shared board, then add time tracking, review weekly. Keep the client informed, always.');
    assert.ok(Array.isArray(t.promptSuggestions) && t.promptSuggestions.length > 0);
    for (const s of t.promptSuggestions) assertClean(s, 'next step');
  });

  it('stored highlights are cleaned on read; a clean quote stays the same object; the stored data is not mutated', () => {
    const data = {
      tracker: {
        highlights: [
          { kind: 'win', prompt: 'x', platformId: 'chatgpt', excerpt: 'Pipedrive — the sales CRM; simple to start.' },
          { kind: 'absence', prompt: 'y', platformId: 'gemini', excerpt: 'Already plain text.' },
        ],
      },
    };
    const before = JSON.parse(JSON.stringify(data));
    const out = reportService.presentReportData(data);
    assert.equal(out.tracker.highlights[0].excerpt, 'Pipedrive, the sales CRM, simple to start.');
    assert.equal(out.tracker.highlights[1], data.tracker.highlights[1]);
    assert.deepEqual(data, before);
  });
});

// ─── (2) and (3) against a real database ─────────────────────────

describe('wave 4 against a real database', () => {
  const { connect, clear, disconnect } = require('./helpers/memoryMongo');
  const svc = require('../src/services/reportDesignService');
  const ReportDesign = require('../src/models/ReportDesign');
  const ReportAsset = require('../src/models/ReportAsset');
  const OrgReportTemplate = require('../src/models/OrgReportTemplate');
  const Organization = require('../src/models/Organization');
  const Workspace = require('../src/models/Workspace');
  const templateService = require('../src/services/orgReportTemplateService');
  const assetService = require('../src/services/reportAssetService');

  const ORG = new mongoose.Types.ObjectId();
  const OWNER = new mongoose.Types.ObjectId();
  const WS = new mongoose.Types.ObjectId();
  const WS_B = new mongoose.Types.ObjectId();
  const HOUR = assetService.PURGE_AFTER_MS;

  // A 1 x 1 PNG (the service reads the signature and the IHDR header).
  const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex');
  const BASE = {
    format: 'a4-portrait',
    theme: { accent: '#2B5BE8', font: 'geist' },
    pages: [
      {
        id: 'p1',
        name: 'Cover',
        background: 'white',
        blocks: [{ id: 'name', type: 'heading', x: 48, y: 200, w: 698, h: 160, props: { text: '{{client}}', level: 'h1' } }],
      },
    ],
  };
  const withArt = (assetId) => ({ ...BASE, pages: [{ ...BASE.pages[0], backgroundImage: { assetId, fit: 'cover', opacity: 100, tone: 'light' } }] });
  const row = (extra = {}) => ({
    assetId: assetService.newAssetId(), workspaceId: WS, organizationId: ORG, kind: 'upload', mime: 'image/png',
    bytes: Buffer.from([1]), size: 1, width: 1, height: 1, hiddenAt: null, createdAt: new Date(), ...extra,
  });
  const ago = (ms) => new Date(Date.now() - ms);
  const upload = (workspaceId = WS) => assetService.uploadAsset({ workspaceId, organizationId: ORG, bytes: PNG, mime: 'image/png' });

  before(async () => {
    await connect();
    await Promise.all([ReportDesign.init(), OrgReportTemplate.init(), ReportAsset.init()]);
  });
  after(async () => {
    await disconnect();
  });
  beforeEach(async () => {
    await clear();
    await Organization.collection.insertOne({ _id: ORG, name: 'Agency', slug: 'agency-w4', ownerId: OWNER });
    await Workspace.collection.insertMany([
      { _id: WS, name: 'Acme', organizationId: ORG, workspaceNumber: 9401 },
      { _id: WS_B, name: 'Globex', organizationId: ORG, workspaceNumber: 9402 },
    ]);
  });

  // ── (2) ──

  it('DELETE always hides, used or not; the purge deletes an unused one only once it was hidden an hour ago', async () => {
    const unused = await upload();
    const used = await upload();
    await svc.createDesign({ workspaceId: WS_B, organizationId: ORG, userId: String(OWNER), name: 'Globex', doc: withArt(used.id) });
    const at = new Date();
    for (const a of [unused, used]) {
      assert.deepEqual(await assetService.removeAsset(WS, a.id, { now: at }), { removed: true, purged: 0 });
      assert.ok(await assetService.getPublicAsset(a.id), 'still served right after the removal');
    }
    assert.deepEqual(await assetService.listAssets(WS), []);
    assert.deepEqual(await assetService.purgeHiddenAssets(WS, { now: new Date(at.getTime() + HOUR - 1000) }), { purged: 0 });
    assert.ok(await assetService.getPublicAsset(unused.id), 'kept for the first hour');
    assert.deepEqual(await assetService.purgeHiddenAssets(WS, { now: new Date(at.getTime() + HOUR) }), { purged: 1 });
    assert.equal(await assetService.getPublicAsset(unused.id), null, 'unused: purged');
    assert.ok(await assetService.getPublicAsset(used.id), 'used by another workspace of the org: kept');
  });

  it('every DELETE runs the purge: an old hidden unused image of the workspace goes, other workspaces and listed images stay', async () => {
    const old = row({ hiddenAt: ago(2 * HOUR) });
    const listed = row();
    const otherWs = row({ workspaceId: WS_B, hiddenAt: ago(2 * HOUR) });
    await ReportAsset.collection.insertMany([old, listed, otherWs]);
    const now = await upload();
    assert.deepEqual(await assetService.removeAsset(WS, now.id), { removed: true, purged: 1 });
    assert.equal(await ReportAsset.countDocuments({ assetId: old.assetId }), 0);
    for (const r of [listed, otherWs]) assert.equal(await ReportAsset.countDocuments({ assetId: r.assetId }), 1);
    assert.ok(await assetService.getPublicAsset(now.id), 'the image just removed stays for its hour');
    // A second DELETE of a purged image: 404 not_found (the picker reads it as gone).
    await assert.rejects(assetService.removeAsset(WS, old.assetId), (e) => e.status === 404 && e.code === 'not_found');
  });

  it('a purge failure never fails the removal (the image is hidden, purged 0, the code is logged)', async () => {
    const a = await upload();
    const realFind = ReportAsset.find;
    const realWarn = console.warn;
    const warned = [];
    ReportAsset.find = () => {
      throw Object.assign(new Error('boom secret detail'), { code: 'EBOOM' });
    };
    console.warn = (...args) => warned.push(args.join(' '));
    try {
      assert.deepEqual(await assetService.removeAsset(WS, a.id), { removed: true, purged: 0 });
    } finally {
      ReportAsset.find = realFind;
      console.warn = realWarn;
    }
    assert.deepEqual(warned, ['[report-assets] purge failed (EBOOM)']);
    assert.ok((await ReportAsset.findOne({ assetId: a.id }).lean()).hiddenAt);
  });

  it('an upload over the row cap purges old hidden unused images first instead of refusing; recent or used ones still count', async () => {
    const max = assetService.ASSETS_STORED_MAX;
    await ReportAsset.collection.insertMany(Array.from({ length: max }, () => row({ hiddenAt: ago(2 * HOUR) })));
    const added = await upload();
    assert.ok(added.id);
    assert.equal(await ReportAsset.countDocuments({ workspaceId: WS }), 1, 'the old hidden ones were purged');

    // Hidden less than an hour ago: still refused (for at most that hour).
    await ReportAsset.deleteMany({});
    await ReportAsset.collection.insertMany(Array.from({ length: max }, () => row({ hiddenAt: ago(HOUR / 2) })));
    await assert.rejects(upload(), (e) => e.status === 409 && e.code === 'asset_cap');
    assert.equal(await ReportAsset.countDocuments({ workspaceId: WS }), max);
  });

  it('an upload over the 300 MB budget purges old hidden unused images first; a used one still blocks it', async () => {
    const big = row({ size: assetService.STORAGE_MAX_BYTES - 10, hiddenAt: ago(2 * HOUR) });
    await ReportAsset.collection.insertOne(big);
    assert.ok((await upload()).id);
    assert.equal(await ReportAsset.countDocuments({ assetId: big.assetId }), 0, 'purged');

    await ReportAsset.deleteMany({});
    const usedBig = row({ size: assetService.STORAGE_MAX_BYTES - 10, hiddenAt: ago(2 * HOUR) });
    await ReportAsset.collection.insertOne(usedBig);
    await svc.createDesign({ workspaceId: WS, organizationId: ORG, userId: String(OWNER), name: 'Acme', doc: withArt(usedBig.assetId) });
    await assert.rejects(upload(), (e) => e.status === 409 && e.code === 'asset_storage');
    assert.equal(await ReportAsset.countDocuments({ assetId: usedBig.assetId }), 1, 'a used image is never purged');
  });

  // ── (3) ──

  it('docVersion: a removed field changes nothing in linked reports (no bump); an added key bumps, also one added back', async () => {
    const fields = [
      { key: 'account_manager', label: 'Account manager', value: 'Sam' },
      { key: 'po_number', label: 'PO', value: '' },
    ];
    const t = (
      await templateService.createTemplate({ organizationId: ORG, workspaceId: WS, userId: String(OWNER), body: { name: 'Agency monthly', doc: { ...BASE, params: { fields } } } })
    ).template;
    const d = await svc.createDesign({ workspaceId: WS_B, organizationId: ORG, name: 'Globex', orgTemplateId: t.id, params: { client: 'Globex' } });
    let version = t.version;
    const write = async (doc) => {
      const r = await templateService.updateTemplate(ORG, t.id, { version, doc, editorSchema: 3 }, String(OWNER));
      version = r.template.version;
      return r;
    };
    let r = await write({ ...BASE, params: { fields: [fields[0]] } });
    assert.equal(r.docChanged, false);
    assert.equal(r.template.docVersion, 1, 'no "Update available" for a removed field');
    assert.deepEqual((await OrgReportTemplate.findById(t.id).lean()).doc.params.fields.map((f) => f.key), ['account_manager'], 'new reports no longer get it');
    const linked = await svc.getDesign(WS_B, d.id);
    assert.deepEqual(linked.doc.params.fields.map((f) => f.key), ['account_manager', 'po_number'], 'the linked report keeps its field');
    assert.equal(linked.orgTemplate.docVersion, 1);

    // Every field removed: still no bump.
    r = await write({ ...BASE });
    assert.equal(r.template.docVersion, 1);
    // A key added (back): bump.
    r = await write({ ...BASE, params: { fields: [fields[1]] } });
    assert.equal(r.docChanged, true);
    assert.equal(r.template.docVersion, 2);
    // One removed and another added in the same write: bump.
    r = await write({ ...BASE, params: { fields: [{ key: 'region', label: 'Region', value: 'EU' }] } });
    assert.equal(r.template.docVersion, 3);
    // A layout change still bumps.
    r = await write({ ...BASE, pages: [{ ...BASE.pages[0], name: 'Front' }], params: { fields: [{ key: 'region', label: 'Region', value: 'EU' }] } });
    assert.equal(r.template.docVersion, 4);
  });
});
