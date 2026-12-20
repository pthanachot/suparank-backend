/**
 * Agency logo uploads (SPEC-ASSETS, Dec 20, lane BRAND).
 *
 * An org's logo or square icon can be uploaded instead of pasted as an
 * https link. The file is stored as a ReportAsset of kind 'brand':
 *
 *   workspaceId    null (it belongs to the org, never to one workspace)
 *   organizationId the org
 *   kind           'brand' (never listed in a workspace library, never
 *                  purged, deleted with the org)
 *
 * and BrandConfig[field] gets the same-origin path
 * `/api/public/report-assets/<assetId>` (relative, so it works on every
 * tenant host and in dev over http). brandService accepts exactly that path
 * form for logoUrl and logoIconUrl; the controller checks the asset is a
 * brand asset of THAT org before a save.
 *
 * Cap: 20 brand assets per org. A new upload past the cap first deletes the
 * oldest brand uploads nothing uses any more (not the current logo, icon or
 * favicon, not used by a report or template of the org). Old logos are kept
 * up to the cap so emails that were already sent keep their image.
 *
 * Every error carries { status, code } and plain copy the UI shows as is.
 */

const mongoose = require('mongoose');
const ReportAsset = require('../models/ReportAsset');
const BrandConfig = require('../models/BrandConfig');
const Workspace = require('../models/Workspace');
const reportAssetService = require('./reportAssetService');
const brandService = require('./brandService');

const BRAND_ASSETS_PER_ORG = 20;
/** BrandConfig fields an upload may set. */
const LOGO_FIELDS = Object.freeze(['logoUrl', 'logoIconUrl']);

const MESSAGES = {
  bad_field: 'Choose the logo or the icon.',
  brand_asset_cap: `Your organization has ${BRAND_ASSETS_PER_ORG} logo uploads in use. Try again later.`,
  not_brand_asset: 'This logo is not one of your uploads. Upload it again.',
};

function _error(status, code, message = MESSAGES[code]) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function _isId(v) {
  return mongoose.isObjectIdOrHexString(v);
}

/** The asset id of a brand logo path (exact `/api/public/report-assets/<id>`), else null. */
function assetIdOfBrandPath(value) {
  if (!brandService.isBrandAssetPath(value)) return null;
  return value.trim().slice(brandService.BRAND_ASSET_PREFIX.length);
}

/** How many brand assets the org stores. */
function countBrandAssets(organizationId) {
  return ReportAsset.countDocuments({ organizationId, kind: 'brand' });
}

/** The asset ids the org's brand config points at now (logo, icon, favicon). */
async function _inUseByBrand(organizationId) {
  const row = await BrandConfig.findOne({ scopeKey: BrandConfig.scopeKeyFor(organizationId) })
    .select('logoUrl logoIconUrl faviconUrl')
    .lean();
  const ids = new Set();
  for (const f of ['logoUrl', 'logoIconUrl', 'faviconUrl']) {
    const id = row ? assetIdOfBrandPath(row[f]) : null;
    if (id) ids.add(id);
  }
  return ids;
}

/**
 * Delete the oldest brand uploads nothing uses until the org is below the
 * cap by `room`. Returns how many were deleted. Never throws on the
 * reference scan: a failed scan deletes nothing (keeping is the safe side).
 */
async function pruneUnused(organizationId, { room = 1 } = {}) {
  const count = await countBrandAssets(organizationId);
  const excess = count - (BRAND_ASSETS_PER_ORG - room);
  if (excess <= 0) return 0;
  const rows = await ReportAsset.find({ organizationId, kind: 'brand' })
    .select('assetId createdAt')
    .sort({ createdAt: 1, _id: 1 })
    .lean();
  const keep = await _inUseByBrand(organizationId);
  let candidates = rows.map((r) => r.assetId).filter((id) => !keep.has(id));
  if (candidates.length === 0) return 0;
  try {
    const workspaces = await Workspace.find({ organizationId }).select('_id').lean();
    const used = await reportAssetService.referencedAssetIds(candidates, {
      workspaceIds: workspaces.map((w) => w._id),
      organizationId,
    });
    candidates = candidates.filter((id) => !used.has(id));
  } catch (err) {
    console.error('[brand-logo] reference scan failed, nothing pruned:', err.message);
    return 0;
  }
  const doomed = candidates.slice(0, excess);
  if (doomed.length === 0) return 0;
  const res = await ReportAsset.deleteMany({ organizationId, kind: 'brand', assetId: { $in: doomed } });
  return res.deletedCount || 0;
}

/**
 * Check and store an uploaded logo for an org. Does NOT change the brand:
 * the caller saves the returned path (so a failed save can delete it).
 * Returns the API shape of the asset ({ id, url, name, mime, size, width, height, kind }).
 * Throws 400 bad_image, 413 too_large, 409 brand_asset_cap.
 */
async function storeBrandLogo({ organizationId, userId = null, bytes, name } = {}) {
  if (!organizationId || !_isId(organizationId)) throw _error(400, 'bad_field', 'Organization not found');
  // Trust the bytes, not the declared type (BE-3): any PNG, JPEG or WebP.
  const info = reportAssetService.checkImage(bytes, null);
  if ((await countBrandAssets(organizationId)) >= BRAND_ASSETS_PER_ORG) {
    await pruneUnused(organizationId, { room: 1 });
    if ((await countBrandAssets(organizationId)) >= BRAND_ASSETS_PER_ORG) throw _error(409, 'brand_asset_cap');
  }
  const created = await ReportAsset.create({
    assetId: reportAssetService.newAssetId(),
    workspaceId: null,
    organizationId,
    kind: 'brand',
    mime: info.mime,
    bytes,
    size: bytes.length,
    width: info.width,
    height: info.height,
    name: reportAssetService.cleanName(name, 'Logo'),
    figma: null,
    createdBy: userId && _isId(userId) ? userId : null,
    hiddenAt: null,
  });
  // The count and the insert are not atomic: count again once it landed.
  if ((await countBrandAssets(organizationId)) > BRAND_ASSETS_PER_ORG) {
    await ReportAsset.deleteOne({ _id: created._id });
    throw _error(409, 'brand_asset_cap');
  }
  return reportAssetService.serializeAsset(created.toObject());
}

/** Undo a store whose brand save failed. Never throws. */
async function discardBrandLogo(organizationId, assetId) {
  try {
    await ReportAsset.deleteOne({ organizationId, kind: 'brand', assetId });
  } catch (err) {
    console.error('[brand-logo] could not discard an unsaved logo:', err.message);
  }
}

/**
 * { status, error } when a brand patch points a logo field at an asset path
 * that is not a brand asset of `organizationId`, else null. Fails closed
 * (503 when the check itself fails).
 */
async function brandPathError(patch, organizationId) {
  const ids = [];
  for (const field of ['logoUrl', 'logoIconUrl', 'faviconUrl']) {
    const v = patch && patch[field];
    if (typeof v !== 'string' || !v) continue;
    const id = assetIdOfBrandPath(v);
    if (id) ids.push(id);
  }
  if (ids.length === 0) return null;
  try {
    const found = await ReportAsset.find({ assetId: { $in: ids }, organizationId, kind: 'brand' })
      .select('assetId')
      .lean();
    const have = new Set(found.map((r) => r.assetId));
    return ids.every((id) => have.has(id)) ? null : { status: 400, error: MESSAGES.not_brand_asset };
  } catch (err) {
    console.error('[brand-logo] brand asset check failed:', err.message);
    return { status: 503, error: 'We could not check your logo. Try again in a moment.' };
  }
}

module.exports = {
  BRAND_ASSETS_PER_ORG,
  LOGO_FIELDS,
  MESSAGES,
  assetIdOfBrandPath,
  countBrandAssets,
  pruneUnused,
  storeBrandLogo,
  discardBrandLogo,
  brandPathError,
};
