'use strict';

/**
 * IndexNow routes of a Site (ints/SPEC.md "Backend API", IndexNow).
 *
 * All run after authenticateToken + resolveWorkspaceWithRole +
 * requireFeature('sites') + requirePermission (routes/indexNowRoutes.js):
 * reading needs sites:read, everything else sites:manage in this workspace.
 * The site must belong to this workspace (404 otherwise). A locked site can
 * be read and its set-up removed, nothing else (403 SITE_LOCKED).
 *
 * Errors are JSON { error: <plain sentence>, code, retryAfter? } with the
 * statuses of SPEC decision 9 (indexNowService.ERROR_STATUS).
 */

const mongoose = require('mongoose');
const Site = require('../models/Site');
const indexNowService = require('../services/indexNowService');
const auditService = require('../services/auditService');
const { roleHasPermission } = require('../middleware/orgWideManage');

const { IndexNowError } = indexNowService;

const SITE_LOCKED_BODY = {
  error: 'Site is locked. Reconnect the matching GSC account.',
  code: 'SITE_LOCKED',
};

function sendError(res, err, label, fallback) {
  if (err instanceof IndexNowError) {
    const extra = err.extra || {};
    if (extra.retryAfter) res.set('Retry-After', String(extra.retryAfter));
    return res.status(err.status).json({ error: err.message, code: err.code, ...extra });
  }
  if (err instanceof mongoose.Error.CastError) {
    return res.status(400).json({ error: `Invalid ${err.path || 'id'} format` });
  }
  console.error(`${label} error:`, err && err.message);
  return res.status(500).json({ error: fallback });
}

/** The site of this workspace, or null after sending 400/404/403. */
async function loadSite(req, res, { allowLocked = false } = {}) {
  const id = req.params.siteId;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    res.status(400).json({ error: 'Invalid site id' });
    return null;
  }
  const site = await Site.findOne({ _id: id, workspaceId: req.workspace._id })
    .select('_id url organizationId workspaceId locked')
    .lean();
  if (!site) {
    res.status(404).json({ error: 'Site not found' });
    return null;
  }
  if (site.locked && !allowLocked) {
    res.status(403).json(SITE_LOCKED_BODY);
    return null;
  }
  return site;
}

function canManage(req) {
  return roleHasPermission(req.workspaceRole, 'sites', 'manage');
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
}

/** GET /:wn/sites/:siteId/indexnow (sites:read). */
const getStatus = async (req, res) => {
  try {
    const site = await loadSite(req, res, { allowLocked: true });
    if (!site) return;
    const view = await indexNowService.statusView(site, { canManage: await canManage(req) });
    res.json(view);
  } catch (err) {
    sendError(res, err, 'indexnow.getStatus', 'Failed to load IndexNow settings');
  }
};

/** POST /:wn/sites/:siteId/indexnow/setup (sites:manage). Body { host? }. */
const setup = async (req, res) => {
  try {
    const body = req.body == null ? {} : req.body;
    if (!isPlainObject(body)) return res.status(400).json({ error: 'Send a JSON object.', code: 'INVALID_INPUT' });
    if (body.host !== undefined && body.host !== null && typeof body.host !== 'string') {
      return res.status(400).json({ error: 'host must be a string.', code: 'INVALID_INPUT' });
    }
    const site = await loadSite(req, res);
    if (!site) return;
    const { created } = await indexNowService.setupSite(site, {
      requestedHost: body.host == null || body.host === '' ? null : body.host,
      userId: req.user && req.user.userId,
    });
    if (created) {
      auditService.fromReq(req, { action: 'indexnow.setup', resource: 'site', resourceId: site._id, meta: { url: site.url } });
    }
    const view = await indexNowService.statusView(site, { canManage: true });
    res.status(created ? 201 : 200).json(view);
  } catch (err) {
    sendError(res, err, 'indexnow.setup', 'Failed to set up IndexNow');
  }
};

/** POST /:wn/sites/:siteId/indexnow/verify (sites:manage). */
const verify = async (req, res) => {
  try {
    const site = await loadSite(req, res);
    if (!site) return;
    const result = await indexNowService.verifySite(site);
    auditService.fromReq(req, {
      action: 'indexnow.verify',
      resource: 'site',
      resourceId: site._id,
      meta: { ok: !!result.ok, code: result.code || null },
    });
    res.json(result);
  } catch (err) {
    sendError(res, err, 'indexnow.verify', 'Failed to check the key file');
  }
};

/** PATCH /:wn/sites/:siteId/indexnow (sites:manage). Body { autoSubmit: { published?, sitemap? } }. */
const updateSettings = async (req, res) => {
  try {
    const body = req.body;
    const bad = () => res.status(400).json({
      error: 'Send autoSubmit with published and/or sitemap set to true or false.',
      code: 'INVALID_INPUT',
    });
    if (!isPlainObject(body) || !isPlainObject(body.autoSubmit)) return bad();
    const keys = Object.keys(body.autoSubmit);
    if (!keys.length || keys.some((k) => !['published', 'sitemap'].includes(k))) return bad();
    if (keys.some((k) => typeof body.autoSubmit[k] !== 'boolean')) return bad();
    if (Object.keys(body).some((k) => k !== 'autoSubmit')) return bad();

    const site = await loadSite(req, res);
    if (!site) return;
    const autoSubmit = {};
    for (const k of keys) autoSubmit[k] = body.autoSubmit[k];
    await indexNowService.updateAutoSubmit(site, autoSubmit);
    auditService.fromReq(req, { action: 'indexnow.settings', resource: 'site', resourceId: site._id, meta: { autoSubmit } });
    res.json(await indexNowService.statusView(site, { canManage: true }));
  } catch (err) {
    sendError(res, err, 'indexnow.updateSettings', 'Failed to save IndexNow settings');
  }
};

/** POST /:wn/sites/:siteId/indexnow/submit (sites:manage). Body { urls: string[], channel? }. */
const submit = async (req, res) => {
  try {
    const body = req.body;
    if (!isPlainObject(body) || !Array.isArray(body.urls)) {
      return res.status(400).json({ error: 'Send a list of web addresses.', code: 'INDEXNOW_BAD_URLS', rejected: [] });
    }
    if (body.channel !== undefined && typeof body.channel !== 'string') {
      return res.status(400).json({ error: "channel must be 'auto', 'indexnow' or 'bing'.", code: 'INVALID_INPUT' });
    }
    const site = await loadSite(req, res);
    if (!site) return;
    const out = await indexNowService.submitManual(site, body.urls, {
      channel: body.channel || 'auto',
      userId: req.user && req.user.userId,
    });
    auditService.fromReq(req, {
      action: 'indexnow.submit',
      resource: 'site',
      resourceId: site._id,
      meta: { channel: out.channel, accepted: out.accepted, rejected: out.rejectedCount },
    });
    res.status(202).json(out);
  } catch (err) {
    sendError(res, err, 'indexnow.submit', 'Failed to send the addresses');
  }
};

/** GET /:wn/sites/:siteId/indexnow/submissions?limit=20 (sites:read). */
const listSubmissions = async (req, res) => {
  try {
    let limit = 20;
    const raw = req.query.limit;
    if (raw !== undefined && raw !== '') {
      if (typeof raw !== 'string' || !/^\d{1,3}$/.test(raw) || Number(raw) < 1 || Number(raw) > 100) {
        return res.status(400).json({ error: 'limit must be a whole number from 1 to 100.', code: 'INVALID_INPUT' });
      }
      limit = Number(raw);
    }
    const site = await loadSite(req, res, { allowLocked: true });
    if (!site) return;
    res.json({ submissions: await indexNowService.listSubmissions(site, { limit }) });
  } catch (err) {
    sendError(res, err, 'indexnow.listSubmissions', 'Failed to load IndexNow submissions');
  }
};

/** DELETE /:wn/sites/:siteId/indexnow (sites:manage). Removes the key and stops automatic sending. */
const remove = async (req, res) => {
  try {
    const site = await loadSite(req, res, { allowLocked: true });
    if (!site) return;
    const { removed } = await indexNowService.removeSite(site);
    if (removed) auditService.fromReq(req, { action: 'indexnow.delete', resource: 'site', resourceId: site._id, meta: { url: site.url } });
    res.json({ setUp: false, removed });
  } catch (err) {
    sendError(res, err, 'indexnow.remove', 'Failed to remove IndexNow');
  }
};

module.exports = {
  getStatus,
  setup,
  verify,
  updateSettings,
  submit,
  listSubmissions,
  remove,
};
