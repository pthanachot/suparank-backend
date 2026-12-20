/**
 * White-label brand endpoints (Phase 5).
 *
 *   GET  /api/org/organizations/:orgId/brand        any org member (display)
 *        { brand, entitled, canEdit, reportsEntitled, reportBrand } (+ hasConfig,
 *        config for editors). SPEC-ASSETS: reportBrand (the Pro report brand)
 *        lets the editor show the brand the client sees.
 *   PUT  /api/org/organizations/:orgId/brand        owner/admin + entitlement
 *   POST /api/org/organizations/:orgId/brand/logo?field=logoUrl|logoIconUrl&name=
 *        raw PNG/JPEG/WebP body <= 5 MB, same checks as PUT. Stores a brand
 *        ReportAsset and saves its path in the field.
 *        -> 200 { brand, reportBrand, url, config, entitled }
 *        errors { error, code }: bad_image, too_large, bad_field, forbidden,
 *        plan_required, brand_asset_cap
 *   GET  /api/tenant/brand?host=                    public (pre-auth branding)
 *   GET  /api/admin/brand-configs                   platform admin
 *   PUT  /api/admin/brand-configs/platform          platform default brand
 *   PUT  /api/admin/brand-configs/:orgId            platform admin override
 *        (response { config, applied }: applied = entitled && flag live)
 */

const express = require('express');
const BrandConfig = require('../models/BrandConfig');
const Organization = require('../models/Organization');
const brandService = require('../services/brandService');
const brandLogoService = require('../services/brandLogoService');
const reportAssetService = require('../services/reportAssetService');
const auditService = require('../services/auditService');
const adminAudit = require('../services/adminAuditService');
const AUDIT = require('../services/adminAuditActions');
const { resolveOrgWithAccess } = require('./orgMemberController');

/**
 * BRD-8 / DOM-14: brand URLs may not point at a tenant custom domain the
 * way they may not point at a platform host. Image URLs there would make
 * every member's browser send cookie-carrying requests to the app API, and
 * legal pages there redirect to /login. Needs a Domain lookup, so it runs
 * here rather than in the sync validator. Fails closed.
 *
 * R4-5 / D24: only hosts that actually route count. That is a row in a
 * claimed status (any org), or any row of this org. Another org's pending,
 * unverified claim never blocks this org's links.
 * Returns null, or { status, error }.
 */
async function _customDomainUrlError(patch, organizationId) {
  const hosts = brandService.urlHostnames(patch);
  if (hosts.size === 0) return null;
  try {
    const Domain = require('../models/Domain');
    const claimed = Array.isArray(Domain.CLAIMED_STATUSES)
      ? Domain.CLAIMED_STATUSES
      : ['pending_ssl', 'active', 'failed', 'suspended', 'removing'];
    const scope = [{ status: { $in: claimed } }];
    if (organizationId) scope.push({ organizationId });
    const rows = await Domain.find({ hostname: { $in: [...hosts] }, $or: scope }).select('hostname').lean();
    const tenantHosts = new Set((rows || []).map((r) => String(r.hostname || '').toLowerCase()).filter(Boolean));
    const error = brandService.checkUrlsAgainstHosts(patch, tenantHosts);
    return error ? { status: 400, error } : null;
  } catch (err) {
    console.error('Brand URL host check failed:', err.message);
    return { status: 503, error: 'We could not check your links. Try again in a moment.' };
  }
}

/** Owner, or an admin whose accessScope is not 'assigned'. */
function _canEditBrand(callerRole, accessScope) {
  if (callerRole === 'owner') return true;
  return callerRole === 'admin' && accessScope !== 'assigned';
}

// ─── GET ORG BRAND ───────────────────────────────────────────────

const getOrgBrand = async (req, res) => {
  try {
    const result = await resolveOrgWithAccess(req, res);
    if (!result) return;
    const { org, callerRole, accessScope } = result;

    const { brand, entitled, hasConfig, config } = await brandService.getBrandForOrg(org._id);

    // canEdit mirrors updateOrgBrand's role rule: the owner, or an admin
    // whose access is not limited to assigned workspaces. The Branding page
    // shows a read-only view when it is false.
    const canEdit = _canEditBrand(callerRole, accessScope);
    // brand carries isCustom, so read-only viewers can tell a custom brand
    // from the platform one without the raw overrides.
    const payload = { brand, entitled, canEdit };
    // SPEC-ASSETS (FE-UP-2 / BE-1): the editor shows the brand the client
    // sees. A Pro org's report brand (name, logo, colour) is display data,
    // so every member gets it, like the public report page does.
    payload.reportsEntitled = await brandService.isBrandedReportsEntitled(org._id).catch(() => false);
    payload.reportBrand = await brandService.getReportBrandForOrg(org._id).catch(() => null);
    // Raw override values (for the settings form) are management data
    if (canEdit) {
      payload.hasConfig = hasConfig;
      payload.config = config;
    }
    res.json(payload);
  } catch (error) {
    console.error('Get org brand error:', error);
    res.status(500).json({ error: 'Failed to load brand settings' });
  }
};

// ─── UPDATE ORG BRAND ────────────────────────────────────────────

const updateOrgBrand = async (req, res) => {
  try {
    const result = await resolveOrgWithAccess(req, res, true);
    if (!result) return;
    const { org, callerRole, accessScope } = result;

    // Scoped admins manage their assigned workspaces, not org identity
    if (!_canEditBrand(callerRole, accessScope)) {
      return res.status(403).json({ error: 'You do not have access to brand settings' });
    }

    // P7: Pro (custom.brandedReports) may set the report brand fields only
    // (name, logo, colour); the rest of white-label stays Agency.
    let body = req.body;
    if (!(await brandService.isWhiteLabelEntitled(org._id))) {
      if (!(await brandService.isBrandedReportsEntitled(org._id))) {
        return res.status(403).json({
          error: 'Branded client reports start on the Pro plan',
          code: 'UPGRADE_REQUIRED',
        });
      }
      const extra = Object.keys(body || {}).filter((k) => !brandService.REPORT_BRAND_FIELDS.includes(k));
      if (extra.length > 0) {
        return res.status(403).json({
          error: 'Your plan can set the report name, logo and colour. Full white-label requires the Agency plan.',
          code: 'UPGRADE_REQUIRED',
          fields: extra,
        });
      }
      body = Object.fromEntries(Object.entries(body || {}).filter(([k]) => brandService.REPORT_BRAND_FIELDS.includes(k)));
    }

    // D7: org docs take absolute https URLs only (max 2048 characters).
    const validated = brandService.validateBrandPatch(body, { scope: 'org' });
    if (!validated.ok) {
      return res.status(400).json({ error: validated.error });
    }

    const urlError = await _customDomainUrlError(validated.patch, org._id);
    if (urlError) return res.status(urlError.status).json({ error: urlError.error });

    // SPEC-ASSETS: an uploaded-logo path must be a brand upload of THIS org.
    const pathError = await brandLogoService.brandPathError(validated.patch, org._id);
    if (pathError) return res.status(pathError.status).json({ error: pathError.error });

    // Phase 10 legal invariant + D6, enforced at the WRITE site: while any
    // domain is live (active/pending_ssl), the org cannot clear its product
    // name or legal URLs. A tenant login page must always name the agency
    // and link the agency's own pages.
    if (
      validated.patch.termsUrl === '' ||
      validated.patch.privacyUrl === '' ||
      validated.patch.productName === ''
    ) {
      const Domain = require('../models/Domain');
      const liveDomain = await Domain.exists({
        organizationId: org._id,
        status: { $in: ['active', 'pending_ssl'] },
      });
      if (liveDomain) {
        return res.status(400).json({
          error:
            'A product name and Terms of Service and Privacy Policy URLs are required while a custom domain is connected. Remove the domain first.',
        });
      }
    }

    const doc = await brandService.updateBrand(org._id, validated.patch);
    const { brand } = await brandService.getBrandForOrg(org._id);

    auditService.record({
      organizationId: org._id,
      userId: req.user.userId,
      actorEmail: req.user.email,
      impersonatedBy: req.user?.impersonatedBy || null,
      action: 'brand.update',
      resourceId: org._id,
      meta: { changed: Object.keys(validated.patch) },
      ip: req.ip,
    });

    res.json({ brand, config: doc, entitled: true, reportBrand: await brandService.getReportBrandForOrg(org._id).catch(() => null) });
  } catch (error) {
    console.error('Update org brand error:', error);
    res.status(500).json({ error: 'Failed to update brand settings' });
  }
};

// ─── UPLOAD ORG LOGO (SPEC-ASSETS) ───────────────────────────────

const _rawLogo = express.raw({ type: reportAssetService.MIME_TYPES, limit: reportAssetService.ASSET_MAX_BYTES });

/** The first string value of a query parameter, else undefined. */
function _queryString(v) {
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && typeof v[0] === 'string') return v[0];
  return undefined;
}

/**
 * Body parser for the logo upload: the raw bytes of a PNG, JPEG or WebP, at
 * most 5 MB. Over the limit answers 413 too_large (JSON); a body of another
 * type or a broken body answers 400 bad_image. Runs AFTER the access checks
 * (uploadOrgBrandLogo calls it), so a caller who may not upload is refused
 * before any byte is read.
 */
function _readLogoBody(req, res) {
  return new Promise((resolve) => {
    _rawLogo(req, res, (err) => {
      if (!err) return resolve(true);
      if (err.type === 'entity.too.large' || err.status === 413) {
        res.status(413).json({ error: reportAssetService.MESSAGES.too_large, code: 'too_large' });
      } else {
        res.status(400).json({ error: reportAssetService.MESSAGES.bad_image, code: 'bad_image' });
      }
      return resolve(false);
    });
  });
}

const uploadOrgBrandLogo = async (req, res) => {
  try {
    const field = _queryString(req.query?.field) || 'logoUrl';
    if (!brandLogoService.LOGO_FIELDS.includes(field)) {
      return res.status(400).json({ error: brandLogoService.MESSAGES.bad_field, code: 'bad_field' });
    }

    // Any member resolves (so the refusal carries the upload's own copy and
    // code); _canEditBrand is the same rule PUT applies: the owner, or an
    // admin whose access is not limited to assigned workspaces.
    const result = await resolveOrgWithAccess(req, res);
    if (!result) return;
    const { org, callerRole, accessScope } = result;
    if (!_canEditBrand(callerRole, accessScope)) {
      return res.status(403).json({ error: 'Ask an owner or admin to change your logo.', code: 'forbidden' });
    }
    // Same plan rule as PUT: Pro (branded reports) or Agency (white-label).
    // logoUrl and logoIconUrl are report brand fields, so Pro may set both.
    const whiteLabel = await brandService.isWhiteLabelEntitled(org._id);
    if (!whiteLabel && !(await brandService.isBrandedReportsEntitled(org._id))) {
      return res.status(403).json({ error: 'Your own logo starts on the Pro plan.', code: 'plan_required' });
    }

    // Already parsed (a test, or another raw parser): use it as is.
    if (!Buffer.isBuffer(req.body) && !(await _readLogoBody(req, res))) return;
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(400).json({ error: reportAssetService.MESSAGES.bad_image, code: 'bad_image' });
    }

    const asset = await brandLogoService.storeBrandLogo({
      organizationId: org._id,
      userId: req.user?.userId || null,
      bytes: req.body,
      name: _queryString(req.query?.name),
    });

    let doc;
    try {
      doc = await brandService.updateBrand(org._id, { [field]: asset.url });
    } catch (err) {
      await brandLogoService.discardBrandLogo(org._id, asset.id);
      throw err;
    }
    const { brand } = await brandService.getBrandForOrg(org._id);

    auditService.record({
      organizationId: org._id,
      userId: req.user.userId,
      actorEmail: req.user.email,
      impersonatedBy: req.user?.impersonatedBy || null,
      action: 'brand.update',
      resourceId: org._id,
      meta: { changed: [field], upload: { assetId: asset.id, mime: asset.mime, size: asset.size, width: asset.width, height: asset.height } },
      ip: req.ip,
    });

    res.json({
      brand,
      reportBrand: await brandService.getReportBrandForOrg(org._id).catch(() => null),
      url: asset.url,
      asset,
      config: doc,
      entitled: whiteLabel,
    });
  } catch (error) {
    if (error && error.status && error.code) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    console.error('Upload org logo error:', error && error.message);
    res.status(500).json({ error: 'Could not save the logo. Try again.' });
  }
};

// ─── PUBLIC TENANT BRAND (pre-auth) ──────────────────────────────
// The login page must render the tenant's brand before anyone is
// authenticated. Display fields only. Hosts resolve through the Phase 8
// Domain model (active custom domains); unknown hosts → platform brand.

const getTenantBrand = async (req, res) => {
  try {
    const host = String(req.query.host || req.headers.host || '');
    let brand = await brandService.resolveBrandByHost(host);
    // SPEC-ASSETS: an uploaded logo is a same-origin path. Pre-auth pages
    // keep https links only, so send it absolute on the tenant's own host.
    if (brand && brand.isCustom) brand = brandService.withAbsoluteLogos(brand, brandService.originForHost(host));
    res.set('Cache-Control', 'public, max-age=300');
    res.json({ brand });
  } catch (error) {
    console.error('Tenant brand error:', error);
    res.status(500).json({ error: 'Failed to resolve brand' });
  }
};

// GET /api/tenant/resolve?host= — brand PLUS the resolved orgId, which the
// frontend needs to pin the session to the tenant org on custom domains.
// orgId is display-safe (it's in every org-scoped URL already).

const resolveTenant = async (req, res) => {
  const domainService = require('../services/domainService');
  try {
    const host = String(req.query.host || req.headers.host || '');
    // Strict lookups (review R5-3): a lookup ERROR must never read as "no
    // tenant", or a DB blip shows a live agency domain the hard D5 "not
    // available" page and caches it.
    let orgId = await domainService.resolveOrgByHost(host, { strict: true });
    // D5: a custom domain resolves only while its org is white-label
    // entitled (tier or winding_down grace). Otherwise the host is
    // unresolved and the frontend shows its neutral "not available" page.
    if (orgId && !(await brandService.isWhiteLabelEntitled(orgId, { strict: true }))) orgId = null;
    const brand = orgId
      ? brandService.withAbsoluteLogos((await brandService.getBrandForOrg(orgId)).brand, brandService.originForHost(host))
      : await brandService.getPlatformBrand();
    res.set('Cache-Control', 'public, max-age=300');
    res.json({ orgId: orgId ? String(orgId) : null, brand });
  } catch (error) {
    const lookupFailed = domainService.isTenantLookupError(error) || error instanceof brandService.BrandLookupError;
    console.error('Tenant resolve error:', error.message);
    res.set('Cache-Control', 'no-store');
    if (lookupFailed) {
      res.set('Retry-After', '5');
      return res.status(503).json({ error: 'We could not check this address. Try again.', code: 'TENANT_LOOKUP_FAILED' });
    }
    res.status(500).json({ error: 'Failed to resolve tenant' });
  }
};

// ─── ADMIN: LIST + OVERRIDE ──────────────────────────────────────

const adminListBrandConfigs = async (req, res) => {
  try {
    const configs = await BrandConfig.find({}).sort({ updatedAt: -1 }).lean();
    const orgIds = configs.map((c) => c.organizationId).filter(Boolean);
    const orgs = await Organization.find({ _id: { $in: orgIds } })
      .select('name slug ownerId')
      .lean();
    const orgMap = Object.fromEntries(orgs.map((o) => [o._id.toString(), o]));
    res.json({
      configs: configs.map((c) => ({
        ...c,
        organization: c.organizationId ? orgMap[c.organizationId.toString()] || null : null,
        isPlatformDefault: c.scopeKey === 'platform',
      })),
    });
  } catch (error) {
    console.error('Admin list brand configs error:', error);
    res.status(500).json({ error: 'Failed to list brand configs' });
  }
};

// PUT /api/admin/brand-configs/:orgId  ('platform' as orgId edits the
// platform-default brand). No entitlement check — this is the operator.
const adminUpdateBrandConfig = async (req, res) => {
  try {
    const { orgId } = req.params;
    let organizationId = null;
    if (orgId !== 'platform') {
      const org = await Organization.findById(orgId).select('_id').lean();
      if (!org) return res.status(404).json({ error: 'Organization not found' });
      organizationId = org._id;
    }

    // D7: org docs take absolute https URLs only; the platform doc may also
    // use same-site paths (its defaults are '/terms' and '/privacy').
    const validated = brandService.validateBrandPatch(req.body, {
      scope: organizationId ? 'org' : 'platform',
    });
    if (!validated.ok) {
      return res.status(400).json({ error: validated.error });
    }
    if (organizationId) {
      const urlError = await _customDomainUrlError(validated.patch, organizationId);
      if (urlError) return res.status(urlError.status).json({ error: urlError.error });
      const pathError = await brandLogoService.brandPathError(validated.patch, organizationId);
      if (pathError) return res.status(pathError.status).json({ error: pathError.error });
    }

    const doc = await brandService.updateBrand(organizationId, validated.patch);

    if (organizationId) {
      auditService.record({
        organizationId,
        userId: req.user.userId,
        actorEmail: req.user.email,
        action: 'brand.update',
        resourceId: organizationId,
        meta: { changed: Object.keys(validated.patch), byPlatformAdmin: true },
        ip: req.ip,
      });
    }

    adminAudit.fromReq(req, { action: AUDIT.BRAND_UPDATE, targetType: 'brand', targetId: orgId, meta: { changed: Object.keys(validated.patch) } });

    // BRD-17: tell the operator whether an org override is actually in
    // effect (the org is white-label entitled, D5, and the whiteLabel flag
    // is live). The config is saved either way. The platform doc always
    // applies. A failed lookup reports applied: null (unknown).
    let applied = true;
    if (organizationId) {
      try {
        const resolved = await brandService.getBrandForOrg(organizationId, { strict: true });
        // A degraded strict answer is certain about the brand, not about
        // whether the overrides apply (R4-3): report unknown.
        applied = resolved.degraded ? null : Boolean(resolved.applied);
      } catch (err) {
        console.error('Admin brand applied check failed:', err.message);
        applied = null;
      }
    }
    res.json({ config: doc, applied });
  } catch (error) {
    console.error('Admin update brand config error:', error);
    res.status(500).json({ error: 'Failed to update brand config' });
  }
};

module.exports = {
  getOrgBrand,
  updateOrgBrand,
  uploadOrgBrandLogo,
  getTenantBrand,
  resolveTenant,
  adminListBrandConfigs,
  adminUpdateBrandConfig,
};
