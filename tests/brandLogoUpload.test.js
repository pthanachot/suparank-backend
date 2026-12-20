/**
 * SPEC-ASSETS (Dec 20), lane BRAND: the agency logo upload.
 *
 *  - brandService: exactly `/api/public/report-assets/<id>` is a valid
 *    logoUrl / logoIconUrl (relative, every tenant host); other /api/ paths,
 *    a query, a suffix and the favicon / legal fields stay refused (BRD-8);
 *    emails and pre-auth pages get the absolute URL;
 *  - POST /organizations/:orgId/brand/logo against a real (in-memory)
 *    MongoDB: stores a kind 'brand' ReportAsset (workspaceId null, the org),
 *    saves its path in the field, answers { brand, reportBrand, url };
 *    trusts the bytes; refuses a bad field, a scoped admin, a lower plan,
 *    a non-image and a body over 5 MB (413 JSON through a real express app);
 *    the 20-per-org cap prunes old unused uploads first; a failed save
 *    discards the stored file;
 *  - PUT brand: an asset path must be a brand upload of THIS org;
 *  - GET brand returns reportBrand and reportsEntitled for every member;
 *  - the tenant brand endpoint sends uploaded logos absolute.
 */
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

// brandController destructures resolveOrgWithAccess at require time, so the
// stub must be in place first.
const orgMemberController = require('../src/controllers/orgMemberController');
let resolveImpl = null;
orgMemberController.resolveOrgWithAccess = (...args) => resolveImpl(...args);

const brandController = require('../src/controllers/brandController');
const brandService = require('../src/services/brandService');
const brandLogoService = require('../src/services/brandLogoService');
const reportAssetService = require('../src/services/reportAssetService');
const auditService = require('../src/services/auditService');
const ReportAsset = require('../src/models/ReportAsset');
const BrandConfig = require('../src/models/BrandConfig');

const { ObjectId } = mongoose.Types;
const ORG = new ObjectId();
const OTHER_ORG = new ObjectId();
const ID = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345';
const PATH = `/api/public/report-assets/${ID}`;

/** Header-only PNG (signature + IHDR) of w x h. */
function png(w = 300, h = 120) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const len = Buffer.alloc(4);
  len.writeUInt32BE(13);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), len, Buffer.from('IHDR', 'latin1'), ihdr, Buffer.alloc(4)]);
}
/** A minimal JPEG header with a SOF0 of w x h. */
function jpeg(w = 64, h = 32) {
  const frame = Buffer.alloc(15);
  frame[0] = 8;
  frame.writeUInt16BE(h, 1);
  frame.writeUInt16BE(w, 3);
  frame[5] = 3;
  const seg = (marker, payload) => {
    const l = Buffer.alloc(2);
    l.writeUInt16BE(payload.length + 2);
    return Buffer.concat([Buffer.from([0xff, marker]), l, payload]);
  };
  return Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xc0, frame), seg(0xda, Buffer.alloc(10)), Buffer.from([0xff, 0xd9])]);
}

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
    set() {
      return this;
    },
    setHeader() {},
  };
}

const real = {
  isWhiteLabelEntitled: brandService.isWhiteLabelEntitled,
  isBrandedReportsEntitled: brandService.isBrandedReportsEntitled,
  getBrandForOrg: brandService.getBrandForOrg,
  getReportBrandForOrg: brandService.getReportBrandForOrg,
  resolveBrandByHost: brandService.resolveBrandByHost,
  updateBrand: brandService.updateBrand,
  referencedAssetIds: reportAssetService.referencedAssetIds,
  record: auditService.record,
};

let plan;
let audits;

before(async () => {
  await connect();
});
after(async () => {
  await disconnect();
});

beforeEach(async () => {
  await clear();
  brandService.clearBrandCache();
  plan = { whiteLabel: false, brandedReports: true };
  audits = [];
  resolveImpl = async () => ({ org: { _id: ORG }, callerRole: 'owner', accessScope: 'all' });
  brandService.isWhiteLabelEntitled = async () => plan.whiteLabel;
  brandService.isBrandedReportsEntitled = async () => plan.brandedReports || plan.whiteLabel;
  brandService.getBrandForOrg = async () => ({ brand: { productName: 'SupaRank', isCustom: false }, entitled: plan.whiteLabel, hasConfig: true, config: {} });
  brandService.getReportBrandForOrg = async (orgId) => {
    const doc = await BrandConfig.findOne({ scopeKey: String(orgId) }).lean();
    return doc ? { preparedBy: doc.productName || '', logoUrl: doc.logoUrl || '', logoIconUrl: doc.logoIconUrl || '', primaryColor: '' } : null;
  };
  auditService.record = (entry) => audits.push(entry);
});

afterEach(() => {
  Object.assign(brandService, {
    isWhiteLabelEntitled: real.isWhiteLabelEntitled,
    isBrandedReportsEntitled: real.isBrandedReportsEntitled,
    getBrandForOrg: real.getBrandForOrg,
    getReportBrandForOrg: real.getReportBrandForOrg,
    resolveBrandByHost: real.resolveBrandByHost,
    updateBrand: real.updateBrand,
  });
  reportAssetService.referencedAssetIds = real.referencedAssetIds;
  auditService.record = real.record;
  delete process.env.APP_URL;
});

const upload = async (bytes, { field = 'logoUrl', name = 'Acme logo.png', orgId = ORG } = {}) => {
  const res = mockRes();
  await brandController.uploadOrgBrandLogo(
    {
      params: { orgId: String(orgId) },
      query: { field, name },
      body: bytes,
      headers: { 'content-type': 'image/png' },
      user: { userId: String(new ObjectId()), email: 'o@acme.com' },
      ip: '1.1.1.1',
    },
    res
  );
  return res;
};

const brandAsset = (overrides = {}) =>
  ReportAsset.create({
    assetId: reportAssetService.newAssetId(),
    workspaceId: null,
    organizationId: ORG,
    kind: 'brand',
    mime: 'image/png',
    bytes: png(),
    size: png().length,
    width: 300,
    height: 120,
    name: 'Old logo',
    ...overrides,
  });

// ─── brandService rules ──────────────────────────────────────────

describe('brandService: the uploaded-logo path', () => {
  it('accepts exactly the asset path for the logo and the icon', () => {
    assert.equal(brandService.isBrandAssetPath(PATH), true);
    const ok = brandService.validateBrandPatch({ logoUrl: PATH, logoIconUrl: ` ${PATH} ` });
    assert.equal(ok.ok, true);
    assert.equal(ok.patch.logoUrl, PATH);
    assert.equal(ok.patch.logoIconUrl, PATH);
  });

  it('keeps refusing other app paths, a query, a suffix and other fields (BRD-8)', () => {
    for (const v of [`${PATH}?x=1`, `${PATH}/x`, `${PATH}#a`, '/api/b2-image/x.png', '/api/org/organizations', `/api/public/report-assets/short`, `//evil.test${PATH}`]) {
      assert.equal(brandService.validateBrandPatch({ logoUrl: v }).ok, false, v);
    }
    assert.equal(brandService.validateBrandPatch({ faviconUrl: PATH }).ok, false);
    assert.equal(brandService.validateBrandPatch({ termsUrl: PATH }).ok, false);
    // The absolute form on a platform host stays an app API path.
    assert.equal(brandService.validateBrandPatch({ logoUrl: `https://app.suparank.ai${PATH}` }).ok, false);
  });

  it('emails get the absolute URL on appUrl() (or a given origin)', () => {
    process.env.APP_URL = 'https://app.example.com/';
    assert.equal(brandService.emailLogoUrl({ logoIconUrl: '', logoUrl: PATH }), `https://app.example.com${PATH}`);
    assert.equal(brandService.emailLogoUrl({ logoIconUrl: PATH }, { origin: 'https://reports.acme.com' }), `https://reports.acme.com${PATH}`);
    // External links are unchanged; SVG is still skipped.
    assert.equal(brandService.emailLogoUrl({ logoUrl: 'https://cdn.acme.com/l.png' }), 'https://cdn.acme.com/l.png');
    assert.equal(brandService.emailLogoUrl({ logoUrl: 'https://cdn.acme.com/l.svg' }), '');
  });

  it('withAbsoluteLogos and originForHost', () => {
    process.env.APP_URL = 'https://app.example.com';
    const b = brandService.withAbsoluteLogos({ logoUrl: PATH, logoIconUrl: 'https://x.test/i.png', productName: 'Acme' }, 'https://reports.acme.com');
    assert.deepEqual(b, { logoUrl: `https://reports.acme.com${PATH}`, logoIconUrl: 'https://x.test/i.png', productName: 'Acme' });
    assert.equal(brandService.originForHost('reports.acme.com:443'), 'https://reports.acme.com');
    assert.equal(brandService.originForHost('app.suparank.ai'), 'https://app.example.com');
    assert.equal(brandService.originForHost(''), 'https://app.example.com');
    assert.equal(brandService.withAbsoluteLogos(null), null);
  });
});

// ─── Upload ──────────────────────────────────────────────────────

describe('POST brand/logo', () => {
  it('stores a brand asset for the org and saves its path in the field', async () => {
    const res = await upload(png(300, 120));
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.match(res.body.url, /^\/api\/public\/report-assets\/[A-Za-z0-9_-]{32}$/);
    assert.equal(res.body.reportBrand.logoUrl, res.body.url);
    assert.ok(res.body.brand);
    const id = res.body.url.split('/').pop();
    const row = await ReportAsset.findOne({ assetId: id }).lean();
    assert.equal(row.kind, 'brand');
    assert.equal(row.workspaceId, null);
    assert.equal(String(row.organizationId), String(ORG));
    assert.equal(row.width, 300);
    assert.equal(row.name, 'Acme logo.png');
    const cfg = await BrandConfig.findOne({ scopeKey: String(ORG) }).lean();
    assert.equal(cfg.logoUrl, res.body.url);
    // Served publicly like any report image.
    const served = await reportAssetService.getPublicAsset(id);
    assert.equal(served.mime, 'image/png');
    // Audited as a brand change.
    assert.equal(audits[0].action, 'brand.update');
    assert.deepEqual(audits[0].meta.changed, ['logoUrl']);
  });

  it('sets the icon with field=logoIconUrl, and trusts the bytes over the declared type', async () => {
    const res = await upload(jpeg(64, 64), { field: 'logoIconUrl' });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const cfg = await BrandConfig.findOne({ scopeKey: String(ORG) }).lean();
    assert.equal(cfg.logoIconUrl, res.body.url);
    assert.equal(cfg.logoUrl || '', '');
    const row = await ReportAsset.findOne({ assetId: res.body.url.split('/').pop() }).lean();
    assert.equal(row.mime, 'image/jpeg');
  });

  it('works on the Agency plan too', async () => {
    plan = { whiteLabel: true, brandedReports: false };
    const res = await upload(png());
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.entitled, true);
  });

  it('refuses a bad field, a scoped admin, a lower plan and a non-image; nothing is stored', async () => {
    let res = await upload(png(), { field: 'faviconUrl' });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'bad_field');

    resolveImpl = async () => ({ org: { _id: ORG }, callerRole: 'admin', accessScope: 'assigned' });
    res = await upload(png());
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'forbidden');
    assert.equal(res.body.error, 'Ask an owner or admin to change your logo.');

    resolveImpl = async () => ({ org: { _id: ORG }, callerRole: 'owner', accessScope: 'all' });
    plan = { whiteLabel: false, brandedReports: false };
    res = await upload(png());
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'plan_required');
    assert.equal(res.body.error, 'Your own logo starts on the Pro plan.');

    plan = { whiteLabel: false, brandedReports: true };
    res = await upload(Buffer.from('GIF89a not an accepted image'));
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'bad_image');
    res = await upload(Buffer.alloc(0));
    assert.equal(res.statusCode, 400);

    assert.equal(await ReportAsset.countDocuments({}), 0);
    assert.equal(await BrandConfig.countDocuments({}), 0);
  });

  it('a lookup failure for the org stops before any byte is stored', async () => {
    resolveImpl = async (req, res) => {
      res.status(403).json({ error: 'You do not have access to this organization' });
      return null;
    };
    const res = await upload(png());
    assert.equal(res.statusCode, 403);
    assert.equal(await ReportAsset.countDocuments({}), 0);
  });

  it('a failed brand save deletes the stored file', async () => {
    brandService.updateBrand = async () => {
      throw new Error('mongo down');
    };
    const res = await upload(png());
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.error, 'Could not save the logo. Try again.');
    assert.equal(await ReportAsset.countDocuments({ kind: 'brand' }), 0);
  });

  it('the 20-per-org cap deletes the oldest unused uploads first and keeps the ones in use', async () => {
    const rows = [];
    for (let i = 0; i < 20; i += 1) rows.push(await brandAsset());
    // The oldest is the current logo; the second is used by a report.
    await BrandConfig.create({ scopeKey: String(ORG), organizationId: ORG, logoUrl: `/api/public/report-assets/${rows[0].assetId}` });
    reportAssetService.referencedAssetIds = async (ids) => new Set(ids.filter((id) => id === rows[1].assetId));
    const res = await upload(png());
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(await ReportAsset.countDocuments({ organizationId: ORG, kind: 'brand' }), 20);
    assert.ok(await ReportAsset.exists({ assetId: rows[0].assetId }), 'the logo in use stays');
    assert.ok(await ReportAsset.exists({ assetId: rows[1].assetId }), 'the upload a report uses stays');
    assert.equal(await ReportAsset.exists({ assetId: rows[2].assetId }), null, 'the oldest unused one is gone');
  });

  it('answers 409 brand_asset_cap when all 20 are in use', async () => {
    for (let i = 0; i < 20; i += 1) await brandAsset();
    reportAssetService.referencedAssetIds = async (ids) => new Set(ids);
    const res = await upload(png());
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'brand_asset_cap');
    assert.equal(await ReportAsset.countDocuments({ kind: 'brand' }), 20);
  });

  it('never counts another org or a workspace image toward the cap', async () => {
    for (let i = 0; i < 20; i += 1) await brandAsset({ organizationId: OTHER_ORG });
    await brandAsset({ kind: 'upload', workspaceId: new ObjectId() });
    assert.equal(await brandLogoService.countBrandAssets(ORG), 0);
    const res = await upload(png());
    assert.equal(res.statusCode, 200);
  });

  it('brand uploads never show in a workspace library', async () => {
    const res = await upload(png());
    assert.equal(res.statusCode, 200);
    const ws = new ObjectId();
    assert.deepEqual(await reportAssetService.listAssets(ws), []);
  });

  it('a body over 5 MB answers 413 JSON through a real express app, before storing anything', async () => {
    const app = express();
    app.use((req, _res, next) => {
      req.user = { userId: String(new ObjectId()), email: 'o@acme.com' };
      next();
    });
    app.post('/organizations/:orgId/brand/logo', brandController.uploadOrgBrandLogo);
    const server = app.listen(0);
    try {
      const { port } = server.address();
      const big = Buffer.concat([png(), Buffer.alloc(5 * 1024 * 1024 + 10)]);
      let r = await fetch(`http://127.0.0.1:${port}/organizations/${ORG}/brand/logo?field=logoUrl`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/png' },
        body: big,
      });
      assert.equal(r.status, 413);
      assert.equal((await r.json()).code, 'too_large');
      // A body of another type is not parsed: bad_image.
      r = await fetch(`http://127.0.0.1:${port}/organizations/${ORG}/brand/logo?field=logoUrl`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/gif' },
        body: Buffer.from('GIF89a'),
      });
      assert.equal(r.status, 400);
      assert.equal((await r.json()).code, 'bad_image');
      // A real PNG through the parser works end to end.
      r = await fetch(`http://127.0.0.1:${port}/organizations/${ORG}/brand/logo?field=logoUrl&name=Logo.png`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/png' },
        body: png(),
      });
      assert.equal(r.status, 200);
      assert.match((await r.json()).url, /^\/api\/public\/report-assets\//);
      assert.equal(await ReportAsset.countDocuments({ kind: 'brand' }), 1);
    } finally {
      server.close();
    }
  });
});

// ─── PUT ownership, GET payload, tenant endpoint ─────────────────

describe('PUT brand with an uploaded-logo path', () => {
  const put = async (body) => {
    const res = mockRes();
    await brandController.updateOrgBrand(
      { params: { orgId: String(ORG) }, body, user: { userId: 'u1', email: 'o@acme.com' }, ip: '1.1.1.1' },
      res
    );
    return res;
  };

  it('accepts a brand upload of this org', async () => {
    const own = await brandAsset();
    const res = await put({ logoUrl: `/api/public/report-assets/${own.assetId}` });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const cfg = await BrandConfig.findOne({ scopeKey: String(ORG) }).lean();
    assert.equal(cfg.logoUrl, `/api/public/report-assets/${own.assetId}`);
  });

  it('refuses another org\'s upload, a workspace image and an unknown id', async () => {
    const theirs = await brandAsset({ organizationId: OTHER_ORG });
    const wsImage = await brandAsset({ kind: 'upload', workspaceId: new ObjectId() });
    for (const id of [theirs.assetId, wsImage.assetId, ID]) {
      const res = await put({ logoIconUrl: `/api/public/report-assets/${id}` });
      assert.equal(res.statusCode, 400);
      assert.equal(res.body.error, 'This logo is not one of your uploads. Upload it again.');
    }
    assert.equal(await BrandConfig.countDocuments({}), 0);
  });
});

describe('GET brand', () => {
  it('returns reportBrand and reportsEntitled to every member', async () => {
    await BrandConfig.create({ scopeKey: String(ORG), organizationId: ORG, productName: 'Acme', logoUrl: PATH });
    resolveImpl = async () => ({ org: { _id: ORG }, callerRole: 'member', accessScope: 'assigned' });
    const res = mockRes();
    await brandController.getOrgBrand({ params: { orgId: String(ORG) }, user: { userId: 'u1' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.canEdit, false);
    assert.equal(res.body.reportsEntitled, true);
    assert.equal(res.body.reportBrand.logoUrl, PATH);
    assert.equal(res.body.config, undefined, 'raw config stays management data');
  });

  it('a failed report brand read degrades to null, never a 500', async () => {
    brandService.getReportBrandForOrg = async () => {
      throw new Error('down');
    };
    const res = mockRes();
    await brandController.getOrgBrand({ params: { orgId: String(ORG) }, user: { userId: 'u1' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.reportBrand, null);
  });
});

describe('tenant brand (pre-auth)', () => {
  it('sends an uploaded logo absolute on the tenant host', async () => {
    brandService.resolveBrandByHost = async () => ({ productName: 'Acme', logoUrl: PATH, logoIconUrl: '', isCustom: true });
    const res = mockRes();
    await brandController.getTenantBrand({ query: { host: 'reports.acme.com' }, headers: {} }, res);
    assert.equal(res.body.brand.logoUrl, `https://reports.acme.com${PATH}`);
  });
});

describe('upload access', () => {
  it('a plain member (editor) gets the upload copy and code', async () => {
    resolveImpl = async (req, res, requireOwnerOrAdmin) => {
      assert.notEqual(requireOwnerOrAdmin, true, 'resolved as a member, the brand rule decides');
      return { org: { _id: ORG }, callerRole: 'editor', accessScope: 'all' };
    };
    const res = await upload(png());
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.body, { error: 'Ask an owner or admin to change your logo.', code: 'forbidden' });
    assert.equal(await ReportAsset.countDocuments({}), 0);
  });
});
