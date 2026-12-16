/**
 * AI Visits workspace API (aiv/SPEC.md section 6), mounted at /api/workspace
 * by routes/aiVisitsRoutes.js. Every handler runs after authenticateToken,
 * resolveWorkspaceWithRole, requireFeature('aiVisits') and the aiVisits
 * read or manage permission.
 *
 * Every site lookup is { _id: siteId, workspaceId: req.workspace._id }
 * (404 AIV_NOT_FOUND). Errors answer { error, code } (plus quota or
 * retryAfter where they apply) and never 502/504. Responses that carry the
 * server key (create, rotate, install, plugin.zip) are Cache-Control: no-store.
 */

const sites = require('../services/aiVisits/sites');
const query = require('../services/aiVisits/query');
const accessService = require('../services/aiVisits/access');
const checkService = require('../services/aiVisits/check');
const install = require('../services/aiVisits/install');
const auditService = require('../services/auditService');
const { roleHasPermission } = require('../middleware/orgWideManage');

const { AivError } = sites;

// Everything but key material (overview, pages, referrals, access, check).
const READ_SELECT = '-secretHash -secretSealed';

function sendError(res, err, where) {
  if (err instanceof AivError) {
    const extra = err.extra || {};
    if (extra.retryAfter) res.set('Retry-After', String(extra.retryAfter));
    return res.status(err.status).json({ error: err.message, code: err.code, ...extra });
  }
  console.error(`[aiVisits] ${where} failed:`, err && err.stack ? err.stack : err);
  return res.status(500).json({ error: 'Something went wrong. Please try again.', code: 'AIV_ERROR' });
}

const handle = (where, fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    sendError(res, err, where);
  }
};

const noStore = (res) => res.set('Cache-Control', 'no-store, private');

function canManage(req) {
  return roleHasPermission(req.workspaceRole, 'aiVisits', 'manage');
}

function audit(req, action, site, meta = null) {
  auditService.fromReq(req, { action, resourceId: site && site._id, meta: { host: site && site.host, ...(meta || {}) } });
}

const loadSite = (req, select = READ_SELECT) => sites.findSite(req.workspace, req.params.siteId, { select });

// ─── sites ────────────────────────────────────────────────────────────────

/** GET /:wn/ai-visits -> SitesResponse */
const listSites = handle('list', async (req, res) => {
  const manage = await canManage(req);
  if (manage) noStore(res);
  res.json(await sites.listSites(req.workspace, { canManage: manage }));
});

/** POST /:wn/ai-visits { host, label? } -> 201 CreateSiteResponse */
const createSite = handle('create', async (req, res) => {
  const { site, secret } = await sites.createSite({ workspace: req.workspace, userId: req.user && req.user.userId, body: req.body });
  audit(req, 'aiVisits.site_create', site);
  noStore(res);
  res.status(201).json({ site: sites.toSiteDto(site, { canManage: true }), secret });
});

/** PATCH /:wn/ai-visits/:siteId { label?, extraHosts?, enabled? } -> { site } */
const updateSite = handle('update', async (req, res) => {
  const site = await loadSite(req);
  const updated = await sites.updateSite(site, req.body);
  const changed = ['label', 'extraHosts', 'enabled'].filter((k) => req.body && Object.prototype.hasOwnProperty.call(req.body, k));
  audit(req, 'aiVisits.site_update', updated, { changed, enabled: updated.enabled });
  noStore(res);
  res.json({ site: sites.toSiteDto(updated, { canManage: true }) });
});

/** DELETE /:wn/ai-visits/:siteId -> { ok: true } */
const deleteSite = handle('delete', async (req, res) => {
  const site = await loadSite(req, '_id workspaceId organizationId host');
  await sites.deleteSite(site);
  audit(req, 'aiVisits.site_delete', site);
  res.json({ ok: true });
});

/** POST /:wn/ai-visits/:siteId/rotate -> RotateResponse */
const rotateSecret = handle('rotate', async (req, res) => {
  const site = await loadSite(req, '_id workspaceId host');
  const { site: updated, secret } = await sites.rotateSecret(site);
  audit(req, 'aiVisits.key_rotate', updated);
  noStore(res);
  res.json({ site: sites.toSiteDto(updated, { canManage: true }), secret });
});

/** GET /:wn/ai-visits/:siteId/install -> InstallResponse (no-store) */
const getInstall = handle('install', async (req, res) => {
  const site = await loadSite(req, null);
  const body = await install.installFor(site, req.workspace.workspaceNumber);
  noStore(res);
  res.json(body);
});

/** GET /:wn/ai-visits/:siteId/plugin.zip -> application/zip (no-store) */
const getPluginZip = handle('plugin', async (req, res) => {
  const site = await loadSite(req, null);
  const buf = await install.pluginZipFor(site);
  noStore(res);
  res.set('Content-Type', 'application/zip');
  res.set('Content-Disposition', 'attachment; filename="ai-visits-tracker.zip"');
  res.set('Content-Length', String(buf.length));
  res.set('X-Content-Type-Options', 'nosniff');
  res.end(buf);
});

/** POST /:wn/ai-visits/:siteId/check -> CheckResponse */
const runCheck = handle('check', async (req, res) => {
  const site = await loadSite(req, '_id workspaceId host enabled check');
  noStore(res);
  res.json(await checkService.runCheck(site));
});

// ─── data ─────────────────────────────────────────────────────────────────

/** GET /:wn/ai-visits/:siteId/overview?range= -> OverviewResponse (a repeated or non-text range is 400) */
const getOverview = handle('overview', async (req, res) => {
  const range = query.parseRange((req.query || {}).range);
  const site = await loadSite(req);
  res.json(await query.overview(site, { range, canManage: await canManage(req) }));
});

/** GET /:wn/ai-visits/:siteId/pages?... -> PagesResponse */
const getPages = handle('pages', async (req, res) => {
  const site = await loadSite(req, '_id workspaceId host');
  res.json(await query.pages(site, req.query || {}));
});

/** GET /:wn/ai-visits/:siteId/pages.csv?... -> text/csv */
const getPagesCsv = handle('pages.csv', async (req, res) => {
  const site = await loadSite(req, '_id workspaceId host');
  const { filename, csv } = await query.pagesCsv(site, req.query || {});
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${filename}"`);
  res.set('Cache-Control', 'no-store, private');
  res.set('X-Content-Type-Options', 'nosniff');
  res.send(`﻿${csv}`);
});

/**
 * GET /:wn/ai-visits/:siteId/referrals?range= -> ReferralsResponse. The
 * source stamps and first event decide prevComparable (C24); a timeout
 * answers 503 AIV_BUSY through sendError.
 */
const getReferrals = handle('referrals', async (req, res) => {
  const range = query.parseRange((req.query || {}).range);
  const site = await loadSite(req, '_id workspaceId host lastBySource firstBySource firstEventAt lastRefAt');
  res.json(await query.referrals(site, { range }));
});

/** GET /:wn/ai-visits/:siteId/access -> AccessResponse */
const getAccess = handle('access', async (req, res) => {
  const site = await loadSite(req, '_id workspaceId host access accessCheckedAt');
  res.json(await accessService.getAccess(site));
});

/** POST /:wn/ai-visits/:siteId/access/refresh -> AccessResponse (429 inside 10 minutes) */
const refreshAccess = handle('access.refresh', async (req, res) => {
  const site = await loadSite(req, '_id workspaceId host access accessCheckedAt');
  res.json(await accessService.getAccess(site, { force: true }));
});

/** GET /:wn/ai-visits/catalog -> Catalog */
const getCatalog = handle('catalog', async (req, res) => {
  const catalog = sites.aivModule('catalog');
  res.set('Cache-Control', 'private, max-age=300');
  res.json(catalog.publicCatalog());
});

module.exports = {
  listSites,
  createSite,
  updateSite,
  deleteSite,
  rotateSecret,
  getInstall,
  getPluginZip,
  runCheck,
  getOverview,
  getPages,
  getPagesCsv,
  getReferrals,
  getAccess,
  refreshAccess,
  getCatalog,
  _sendError: sendError,
};
