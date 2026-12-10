/**
 * Google Analytics 4 routes (GA4 SPEC "Backend API", decisions 1, 2, 5, 6, 9).
 *
 *   connection: status (sites:read), auth-url / disconnect / properties
 *               (org-wide managers);
 *   site link:  GET (sites:read), PUT / DELETE (org-wide managers);
 *   data:       overview, ai-traffic, landing-pages (sites:read).
 *
 * The OAuth callback stays GET /api/gsc/callback (sitesController): it
 * verifies the shared state and hands GA4 states to completeGa4Callback.
 * Errors are `{ error: <plain sentence>, code }`.
 */
const mongoose = require('mongoose');
const Site = require('../models/Site');
const Workspace = require('../models/Workspace');
const Ga4Connection = require('../models/Ga4Connection');
const Ga4SiteLink = require('../models/Ga4SiteLink');
const GscConnection = require('../models/GscConnection');
const ga4Service = require('../services/ga4Service');
const auditService = require('../services/auditService');
const { isOrgWideManager } = require('../middleware/orgWideManage');
const sitesController = require('./sitesController');

const { PROPERTY_ID_RE } = Ga4SiteLink;

// ─── Helpers ───────────────────────────────────────────────────────────────

function ga4ErrorBody(code) {
  return { error: ga4Service.ga4ErrorMessage(code), code };
}

/**
 * Sends the mapped status for a GA4_* coded error. False when not one.
 * GA4_QUOTA also says when to retry (decision 9, V-GA4-BE-8): a Retry-After
 * header and `retryAfter` (seconds) in the body.
 */
function sendGa4Error(res, err) {
  const code = err && typeof err.code === 'string' ? err.code : null;
  if (!code || !ga4Service.GA4_ERROR_STATUS[code]) return false;
  const body = ga4ErrorBody(code);
  if (code === 'GA4_QUOTA') {
    const given = Number(err.retryAfter);
    const retryAfter = Number.isFinite(given) && given > 0 ? Math.ceil(given) : ga4Service.QUOTA_RETRY_AFTER_S;
    res.set('Retry-After', String(retryAfter));
    body.retryAfter = retryAfter;
  }
  res.status(ga4Service.GA4_ERROR_STATUS[code]).json(body);
  return true;
}

function sendServerError(res, label, err, message) {
  console.error(`${label} error:`, err && err.message);
  res.status(500).json({ error: message });
}

/** Same rule as GSC (S7): the OAuth client and a well-formed encryption key. */
function configProblem() {
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) return 'client';
  return GscConnection.encryptionKeyProblem();
}

function sendNotConfigured(res) {
  return res.status(503).json({
    error: 'Google Analytics is not set up on this server.',
    code: 'GA4_NOT_CONFIGURED',
  });
}

/** Same whitelist as Sites (S4): a crafted value is a 400, never a cache miss. */
function readDateRange(req, res) {
  const raw = req.query.dateRange;
  if (raw === undefined || raw === '') return '28d';
  if (typeof raw !== 'string' || !ga4Service.DATE_RANGES.includes(raw)) {
    res.status(400).json({ error: 'dateRange must be one of 7d, 28d, 3m, 6m, 12m.', code: 'INVALID_DATE_RANGE' });
    return null;
  }
  return raw;
}

async function canManageConnectionOf(req) {
  const orgId = req.workspace.organizationId;
  return orgId ? isOrgWideManager(orgId, req.user.userId) : req.workspaceRole === 'owner';
}

/** The site of this workspace, or null after a 400/404. */
async function loadSite(req, res) {
  const id = req.params.siteId;
  if (typeof id !== 'string' || !mongoose.Types.ObjectId.isValid(id)) {
    res.status(400).json({ error: 'Invalid site id' });
    return null;
  }
  const site = await Site.findOne({ _id: id, workspaceId: req.workspace._id })
    .select('_id url label organizationId workspaceId gscPropertyId locked')
    .lean();
  if (!site) {
    res.status(404).json({ error: 'Site not found' });
    return null;
  }
  return site;
}

function linkBody(link) {
  return {
    linked: true,
    propertyId: link.propertyId,
    displayName: link.displayName || null,
    accountName: link.accountName || null,
    accountDisplayName: link.accountDisplayName || null,
    linkedAt: link.linkedAt || null,
  };
}

// ─── Connection ────────────────────────────────────────────────────────────

/** GET /sites/ga4/status. googleEmail only for org-wide managers. */
const getStatus = async (req, res) => {
  try {
    const orgId = req.workspace.organizationId;
    const [conn, canManageConnection] = await Promise.all([
      orgId ? Ga4Connection.findOne({ organizationId: orgId }).lean() : null,
      canManageConnectionOf(req),
    ]);
    const connected = ga4Service.isConnected(conn);
    res.json({
      connected,
      googleEmail: canManageConnection && connected ? conn.googleEmail || null : null,
      needsReconnect: connected && !!conn.needsReconnect,
      reconnectReason: connected && conn.needsReconnect ? conn.needsReconnectReason || 'revoked' : null,
      canManageConnection,
      connectedAt: connected ? conn.connectedAt || null : null,
    });
  } catch (err) {
    sendServerError(res, 'ga4 getStatus', err, 'Failed to check the Google Analytics connection');
  }
};

/** GET /sites/ga4/auth-url[?force=true] (org-wide). */
const getAuthUrl = async (req, res) => {
  try {
    if (configProblem()) return sendNotConfigured(res);
    const orgId = req.workspace.organizationId;
    if (!orgId) return res.status(400).json({ error: 'This workspace has no organization.', code: 'VALIDATION' });
    const force = req.query.force === 'true';
    if (!force) {
      const existing = await Ga4Connection.findOne({ organizationId: orgId }).lean();
      if (ga4Service.isConnected(existing) && !existing.needsReconnect) {
        return res.json({ alreadyConnected: true, googleEmail: existing.googleEmail || null });
      }
    }
    const returnOrigin = await sitesController.resolveReturnOrigin(req, orgId);
    const { authUrl, nonce } = ga4Service.generateAuthUrl(orgId, req.params.workspaceNumber, {
      userId: String(req.user.userId),
      returnOrigin,
    });
    res.json({ authUrl, nonce });
  } catch (err) {
    sendServerError(res, 'ga4 getAuthUrl', err, 'Failed to generate auth URL');
  }
};

/**
 * Callback leg for a verified GA4 state (called by
 * sitesController.handleGscCallback after the state, nonce, user and
 * org-wide checks). Exchange, store, then finish.
 */
async function completeGa4Callback(req, res, code, payload) {
  let result;
  try {
    const exchanged = await ga4Service.exchangeCode(code);
    result = await ga4Service.storeExchangedGrant(payload, exchanged, req.user.userId);
  } catch (err) {
    return sendExchangeError(res, err);
  }
  return finishGa4Connect(req, res, payload, result);
}

function sendExchangeError(res, err) {
  console.error('ga4 callback error:', err && err.message);
  if (err && err.code === 'SCOPE_DENIED') {
    return res.status(403).json({ error: 'Google Analytics permission was not granted.', code: 'SCOPE_DENIED', product: 'ga4' });
  }
  if (err && err.code === 'GSC_BAD_STATE') {
    return res.status(400).json({
      error: 'This Google sign-in link is not valid or has expired. Start the connection again.',
      code: 'GSC_BAD_STATE',
      product: 'ga4',
    });
  }
  return res.status(500).json({ error: 'OAuth exchange failed', code: 'GSC_EXCHANGE_FAILED', product: 'ga4' });
}

/** After the GA4 tokens are stored: revoke a switched-away grant, audit, respond. */
async function finishGa4Connect(req, res, payload, result) {
  const orgId = payload.orgId;
  const googleEmail = (result && result.googleEmail) || null;
  const googleSub = (result && result.googleSub) || null;
  const previous = (result && result.previous) || null;
  const switched = !!previous && (
    (googleSub && previous.googleSub) ? previous.googleSub !== googleSub : previous.googleEmail !== googleEmail
  );
  if (previous) {
    try {
      await ga4Service.revokePreviousGrant(orgId, previous, { googleSub, googleEmail });
    } catch (err) {
      console.error('ga4 callback: revoke of the previous grant failed (non-fatal):', err.message);
    }
  }

  let workspaceId = null;
  try {
    const ws = await Workspace.findOne({ workspaceNumber: Number(payload.workspaceNumber), organizationId: orgId })
      .select('_id').lean();
    workspaceId = ws ? ws._id : null;
  } catch { /* audit detail only */ }
  auditService.record({
    organizationId: orgId,
    workspaceId,
    userId: req.user.userId,
    actorEmail: req.user.email || '',
    action: switched ? 'ga4.switch_account' : 'ga4.connect',
    resource: 'integration',
    meta: {
      googleEmail,
      previousGoogleEmail: previous ? previous.googleEmail || null : null,
      reconnect: !!previous && !switched,
    },
    ip: req.ip || null,
    impersonatedBy: req.user.impersonatedBy || null,
  });

  res.json({ success: true, product: 'ga4', workspaceNumber: payload.workspaceNumber });
}

/** DELETE /sites/ga4/disconnect (org-wide). Links stay; data then answers GA4_NOT_CONNECTED. */
const disconnect = async (req, res) => {
  try {
    const orgId = req.workspace.organizationId;
    const before = await Ga4Connection.findOne({ organizationId: orgId }).select('googleEmail').lean();
    const result = await ga4Service.revokeAndDisconnect(orgId);
    auditService.fromReq(req, {
      action: 'ga4.disconnect',
      resource: 'integration',
      meta: { googleEmail: (before && before.googleEmail) || null, revoked: !!(result && result.revoked) },
    });
    res.json({ connected: false });
  } catch (err) {
    sendServerError(res, 'ga4 disconnect', err, 'Failed to disconnect Google Analytics');
  }
};

/** GET /sites/ga4/properties (org-wide), with suggestions for this workspace's sites. */
const listProperties = async (req, res) => {
  try {
    const orgId = req.workspace.organizationId;
    const fresh = req.query.fresh === '1' || req.query.fresh === 'true';
    const props = await ga4Service.listProperties(orgId, { fresh });
    const sites = await Site.find({ workspaceId: req.workspace._id }).select('_id url').lean();
    const links = sites.length
      ? await Ga4SiteLink.find({ siteId: { $in: sites.map((s) => s._id) }, organizationId: orgId }).select('siteId propertyId').lean()
      : [];
    const linkedByProperty = new Map();
    for (const l of links) {
      if (!linkedByProperty.has(l.propertyId)) linkedByProperty.set(l.propertyId, []);
      linkedByProperty.get(l.propertyId).push(String(l.siteId));
    }
    const properties = props.map((p) => ({
      propertyId: p.propertyId,
      displayName: p.displayName,
      propertyType: p.propertyType || null,
      accountName: p.accountName,
      accountDisplayName: p.accountDisplayName,
      websiteUrls: p.websiteUrls,
      suggestedSiteIds: ga4Service.suggestedSiteIdsFor(p, sites),
      linkedSiteIds: linkedByProperty.get(p.propertyId) || [],
    }));
    res.json({ properties });
  } catch (err) {
    if (sendGa4Error(res, err)) return;
    sendServerError(res, 'ga4 listProperties', err, 'Failed to list Google Analytics properties');
  }
};

// ─── Site link ─────────────────────────────────────────────────────────────

/**
 * GET /sites/:siteId/ga4 (sites:read). The suggestion needs the property
 * list, which only org-wide managers may read (and spend quota on), so other
 * roles get suggestion null.
 */
const getSiteLink = async (req, res) => {
  try {
    const site = await loadSite(req, res);
    if (!site) return;
    const orgId = req.workspace.organizationId;
    const [link, conn, canManageConnection] = await Promise.all([
      // A link saved under another org (the site moved) is not linked here.
      Ga4SiteLink.findOne({ siteId: site._id, organizationId: orgId }).lean(),
      orgId ? Ga4Connection.findOne({ organizationId: orgId }).select('refreshToken needsReconnect').lean() : null,
      canManageConnectionOf(req),
    ]);
    const connected = ga4Service.isConnected(conn);
    const base = { connected, needsReconnect: connected && !!conn.needsReconnect, canManageConnection };
    if (link) return res.json({ ...linkBody(link), suggestion: null, ...base });

    // ?suggest=false skips the property lookup (callers that only need the
    // link, like the AI Tracker card).
    const wantsSuggestion = req.query.suggest !== 'false' && req.query.suggest !== '0';
    let suggestion = null;
    if (wantsSuggestion && connected && !conn.needsReconnect && canManageConnection) {
      try {
        suggestion = ga4Service.suggestPropertyForSite(site, await ga4Service.listProperties(orgId));
      } catch (err) {
        // A suggestion is optional; the picker shows the real error.
        console.warn('ga4 getSiteLink: suggestion skipped:', err && (err.code || err.message));
      }
    }
    res.json({
      linked: false,
      propertyId: null,
      displayName: null,
      accountName: null,
      accountDisplayName: null,
      linkedAt: null,
      suggestion,
      ...base,
    });
  } catch (err) {
    sendServerError(res, 'ga4 getSiteLink', err, 'Failed to load the Google Analytics link');
  }
};

/** PUT /sites/:siteId/ga4 { propertyId } (org-wide). The property must be in the account. */
const linkSite = async (req, res) => {
  try {
    const raw = req.body && req.body.propertyId;
    const propertyId = typeof raw === 'string' ? raw.trim() : '';
    if (!PROPERTY_ID_RE.test(propertyId)) {
      return res.status(400).json({ error: 'propertyId must look like properties/123456.', code: 'VALIDATION' });
    }
    const site = await loadSite(req, res);
    if (!site) return;
    const orgId = req.workspace.organizationId;
    const conn = await Ga4Connection.findOne({ organizationId: orgId }).select('refreshToken needsReconnect').lean();
    if (!ga4Service.isConnected(conn)) return res.status(400).json(ga4ErrorBody('GA4_NOT_CONNECTED'));
    if (conn.needsReconnect) return res.status(409).json(ga4ErrorBody('GA4_REVOKED'));

    const property = await ga4Service.findProperty(orgId, propertyId);
    if (!property) {
      return res.status(400).json({
        error: 'This property is not in the connected Google account.',
        code: 'GA4_PROPERTY_NOT_FOUND',
      });
    }

    // Keyed by site only, so a stale link of another org is overwritten.
    const link = await Ga4SiteLink.findOneAndUpdate(
      { siteId: site._id },
      {
        $set: {
          organizationId: orgId,
          workspaceId: req.workspace._id,
          propertyId: property.propertyId,
          displayName: String(property.displayName || '').slice(0, 300) || null,
          accountName: property.accountName ? String(property.accountName).slice(0, 100) : null,
          accountDisplayName: property.accountDisplayName ? String(property.accountDisplayName).slice(0, 300) : null,
          linkedBy: req.user.userId,
          linkedAt: new Date(),
        },
        $setOnInsert: { siteId: site._id },
      },
      { upsert: true, new: true, runValidators: true }
    ).lean();

    auditService.fromReq(req, {
      action: 'ga4.link',
      resource: 'site',
      resourceId: site._id,
      meta: { propertyId: property.propertyId, displayName: property.displayName || null },
    });
    res.json({ ...linkBody(link), suggestion: null, connected: true, needsReconnect: false, canManageConnection: true });
  } catch (err) {
    if (sendGa4Error(res, err)) return;
    if (err && err.code === 11000) {
      return res.status(409).json({ error: 'This site was linked a moment ago. Reload and try again.', code: 'BUSY' });
    }
    sendServerError(res, 'ga4 linkSite', err, 'Failed to link the Google Analytics property');
  }
};

/** DELETE /sites/:siteId/ga4 (org-wide). */
const unlinkSite = async (req, res) => {
  try {
    const site = await loadSite(req, res);
    if (!site) return;
    // Removes a stale link left by another org too; only this org's link is audited.
    const removed = await Ga4SiteLink.findOneAndDelete({ siteId: site._id }).lean();
    if (removed && String(removed.organizationId) === String(req.workspace.organizationId)) {
      auditService.fromReq(req, {
        action: 'ga4.unlink',
        resource: 'site',
        resourceId: site._id,
        meta: { propertyId: removed.propertyId },
      });
    }
    res.json({ linked: false });
  } catch (err) {
    sendServerError(res, 'ga4 unlinkSite', err, 'Failed to unlink the Google Analytics property');
  }
};

// ─── Data ──────────────────────────────────────────────────────────────────

/**
 * The site and its link, or null after the response was sent. Order: site
 * (404), connection (GA4_NOT_CONNECTED, GA4_REVOKED), link (GA4_NOT_LINKED).
 */
async function loadLinkedSite(req, res) {
  const site = await loadSite(req, res);
  if (!site) return null;
  const orgId = req.workspace.organizationId;
  const conn = orgId
    ? await Ga4Connection.findOne({ organizationId: orgId }).select('refreshToken needsReconnect').lean()
    : null;
  if (!ga4Service.isConnected(conn)) {
    res.status(400).json(ga4ErrorBody('GA4_NOT_CONNECTED'));
    return null;
  }
  if (conn.needsReconnect) {
    res.status(409).json(ga4ErrorBody('GA4_REVOKED'));
    return null;
  }
  // Same rule as Bing and IndexNow: a link saved under another org is not linked.
  const link = await Ga4SiteLink.findOne({ siteId: site._id, organizationId: orgId }).lean();
  if (!link) {
    res.status(409).json(ga4ErrorBody('GA4_NOT_LINKED'));
    return null;
  }
  return { site, link };
}

function dataHandler(label, message, fn) {
  return async (req, res) => {
    try {
      const dateRange = readDateRange(req, res);
      if (!dateRange) return;
      const loaded = await loadLinkedSite(req, res);
      if (!loaded) return;
      const data = await fn(req, res, loaded, dateRange);
      if (data && !res.headersSent) {
        res.json({ propertyId: loaded.link.propertyId, propertyName: loaded.link.displayName || null, ...data });
      }
    } catch (err) {
      if (sendGa4Error(res, err)) return;
      sendServerError(res, label, err, message);
    }
  };
}

const getOverview = dataHandler('ga4 getOverview', 'Failed to load Google Analytics data', (req, res, { link }, dateRange) =>
  ga4Service.getOverview(req.workspace.organizationId, link.propertyId, dateRange));

const getAiTraffic = dataHandler('ga4 getAiTraffic', 'Failed to load AI traffic', (req, res, { link }, dateRange) =>
  ga4Service.getAiTraffic(req.workspace.organizationId, link.propertyId, dateRange));

const getLandingPages = dataHandler('ga4 getLandingPages', 'Failed to load landing pages', async (req, res, { site, link }, dateRange) => {
  const raw = req.query.channel;
  const channel = raw === undefined || raw === '' ? 'all' : raw;
  if (typeof channel !== 'string' || !ga4Service.CHANNELS.includes(channel)) {
    res.status(400).json({ error: 'channel must be one of all, organic, ai.', code: 'VALIDATION' });
    return null;
  }
  return ga4Service.getLandingPages(req.workspace.organizationId, link.propertyId, dateRange, channel, { site });
});

module.exports = {
  getStatus,
  getAuthUrl,
  disconnect,
  listProperties,
  getSiteLink,
  linkSite,
  unlinkSite,
  getOverview,
  getAiTraffic,
  getLandingPages,
  // Called by sitesController (shared /api/gsc/callback and the S13 ticket hop)
  completeGa4Callback,
  finishGa4Connect,
  sendExchangeError,
};
