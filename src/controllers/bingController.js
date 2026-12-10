/**
 * Bing Webmaster Tools routes (ints/SPEC.md "Backend API", Bing).
 *
 * Connection (one per org: a Microsoft OAuth grant when BING_CLIENT_ID /
 * BING_CLIENT_SECRET are set, else or by choice an API key) and site links are
 * org-wide actions (requireOrgWideManage in the routes); reading data needs
 * sites:read. The OAuth callback (GET /api/bing/callback, mounted in index.js)
 * is authenticateToken only, like the GSC one: the org comes from the signed
 * state, and the caller must still be an org-wide manager of it.
 * Errors: { error: <plain sentence>, code } with the decision-9 statuses;
 * BING_QUOTA also sends retryAfter and a Retry-After header.
 */

const mongoose = require('mongoose');
const Site = require('../models/Site');
const BingConnection = require('../models/BingConnection');
const BingSiteLink = require('../models/BingSiteLink');
const GscConnection = require('../models/GscConnection');
const bingService = require('../services/bingService');
const bingOAuth = require('../services/bingOAuth');
const auditService = require('../services/auditService');
const { isOrgWideManager, roleHasPermission } = require('../middleware/orgWideManage');

// ─── helpers ──────────────────────────────────────────────────────────────

const DATE_RANGES = ['7d', '28d', '3m', '6m', '12m'];

/** The validated dateRange (default 28d), or null after sending a 400. */
function readDateRange(req, res, fallback = '28d') {
  const raw = req.query.dateRange;
  if (raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'string' || !DATE_RANGES.includes(raw)) {
    res.status(400).json({ error: 'dateRange must be one of 7d, 28d, 3m, 6m, 12m.', code: 'INVALID_DATE_RANGE' });
    return null;
  }
  return raw;
}

function bingBody(code) {
  return { error: bingService.bingErrorMessage(code), code };
}

/** Send a BING_* error; false when err is not one. */
function sendBingError(res, err) {
  const code = err && typeof err.code === 'string' ? err.code : null;
  const status = code && bingService.BING_ERROR_STATUS[code];
  if (!status) return false;
  const body = bingBody(code);
  if (code === 'BING_QUOTA') {
    const retryAfter = Number(err.retryAfter) > 0 ? Number(err.retryAfter) : 60;
    res.set('Retry-After', String(retryAfter));
    body.retryAfter = retryAfter;
  }
  res.status(status).json(body);
  return true;
}

function sendServerError(res, err, label, message) {
  if (sendBingError(res, err)) return;
  console.error(`[bing] ${label} error:`, err && err.message);
  res.status(500).json({ error: message });
}

function sendNotConfigured(res) {
  return res.status(503).json({
    error: 'Bing Webmaster Tools is not set up on this server.',
    code: 'BING_NOT_CONFIGURED',
  });
}

const isFresh = (req) => req.query.fresh === '1' || req.query.fresh === 'true';

async function canManageConnectionFor(req) {
  const orgId = req.workspace.organizationId;
  return orgId ? isOrgWideManager(orgId, req.user.userId) : req.workspaceRole === 'owner';
}

/** The site of this workspace, or null after sending 400/404. */
async function loadSite(req, res) {
  const { siteId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(siteId)) {
    res.status(400).json({ error: 'Invalid site id' });
    return null;
  }
  const site = await Site.findOne({ _id: siteId, workspaceId: req.workspace._id })
    .select('_id url organizationId workspaceId gscPropertyId')
    .lean();
  if (!site) {
    res.status(404).json({ error: 'Site not found' });
    return null;
  }
  return site;
}

/** Site + its Bing link for data endpoints, or null after sending the error. */
async function loadLinkedSite(req, res) {
  const site = await loadSite(req, res);
  if (!site) return null;
  const orgId = req.workspace.organizationId;
  const conn = await bingService.getConnection(orgId);
  if (!bingService.isConnected(conn)) {
    res.status(400).json(bingBody('BING_NOT_CONNECTED'));
    return null;
  }
  const link = await bingService.getSiteLink(site._id, orgId);
  if (!link) {
    res.status(409).json(bingBody('BING_NOT_LINKED'));
    return null;
  }
  return { site, link, orgId };
}

// API keys are 32 hex characters today; accept a little wider, never anything
// that could carry a URL or query syntax.
const API_KEY_RE = /^[A-Za-z0-9_-]{16,128}$/;
const BING_SITE_URL_MAX = 2048;

// A key check is a call to Bing on the org's behalf: at most 10 tries per org
// per 10 minutes, so this route cannot be used to test many keys.
const KEY_TRY_WINDOW_MS = 10 * 60 * 1000;
const KEY_TRY_MAX = 10;
const keyTries = new Map();

/** Seconds to wait, or 0 when this org may try a key now (and records the try). */
function keyTryWait(orgId, now = Date.now()) {
  const id = String(orgId);
  const recent = (keyTries.get(id) || []).filter((t) => now - t < KEY_TRY_WINDOW_MS);
  if (recent.length >= KEY_TRY_MAX) {
    keyTries.set(id, recent);
    return Math.max(1, Math.ceil((recent[0] + KEY_TRY_WINDOW_MS - now) / 1000));
  }
  recent.push(now);
  keyTries.delete(id);
  keyTries.set(id, recent);
  while (keyTries.size > 5000) keyTries.delete(keyTries.keys().next().value);
  return 0;
}

// ─── connection ───────────────────────────────────────────────────────────

/** GET /sites/bing/status (sites:read). */
const getStatus = async (req, res) => {
  try {
    const orgId = req.workspace.organizationId;
    const [conn, canManageConnection, canManageSites] = await Promise.all([
      bingService.getConnection(orgId),
      canManageConnectionFor(req),
      roleHasPermission(req.workspaceRole, 'sites', 'manage'),
    ]);
    const connected = bingService.isConnected(conn);
    const authType = connected ? bingService.authTypeOf(conn) : null;
    res.json({
      connected,
      authType,
      // OAuth can be offered on this server (client id + secret + encryption key).
      oauthAvailable: bingOAuth.isOAuthAvailable(),
      needsReconnect: connected && !!conn.needsReconnect,
      reconnectReason: connected && conn.needsReconnect
        ? conn.needsReconnectReason || (authType === 'oauth' ? 'revoked' : 'invalid_key')
        : null,
      sitesCount: connected ? conn.sitesCount || 0 : 0,
      connectedAt: connected ? conn.connectedAt || null : null,
      // Only managers see which key is saved (its last 4 characters).
      keyHint: connected && authType === 'apikey' && canManageConnection ? conn.keyHint || null : null,
      // The Microsoft account behind the grant is an org-wide manager's detail too.
      microsoftAccount: connected && authType === 'oauth' && canManageConnection ? conn.microsoftAccount || null : null,
      canManageConnection,
      canManageSites,
    });
  } catch (err) {
    sendServerError(res, err, 'getStatus', 'Failed to check the Bing connection');
  }
};

/** PUT /sites/bing/connection { apiKey } (org-wide). Validates with GetUserSites. */
const saveConnection = async (req, res) => {
  try {
    if (GscConnection.encryptionKeyProblem()) return sendNotConfigured(res);
    const raw = req.body ? req.body.apiKey : undefined;
    const apiKey = typeof raw === 'string' ? raw.trim() : '';
    if (!apiKey || !API_KEY_RE.test(apiKey)) {
      return res.status(400).json({
        error: 'Paste the API key from Bing Webmaster Tools (Settings, API access). It has only letters and numbers.',
        code: 'BING_BAD_KEY_FORMAT',
      });
    }
    const orgId = req.workspace.organizationId;
    if (!orgId) {
      return res.status(400).json({ error: 'This workspace has no organization.', code: 'BING_NO_ORG' });
    }
    const wait = keyTryWait(orgId);
    if (wait) {
      res.set('Retry-After', String(wait));
      return res.status(429).json({
        error: 'Too many API keys were tried. Wait a few minutes and try again.',
        code: 'BING_TOO_MANY_TRIES',
        retryAfter: wait,
      });
    }

    let sites;
    try {
      sites = await bingService.listSitesWithKey(apiKey);
    } catch (err) {
      if (err && err.code === 'BING_INVALID_KEY') {
        // The saved key (if any) is left as it was.
        return res.status(409).json({
          error: 'Bing did not accept this API key. Check it in Bing Webmaster Tools and try again.',
          code: 'BING_INVALID_KEY',
        });
      }
      throw err;
    }

    const before = await BingConnection.findOne({ organizationId: orgId })
      .select('authType apiKey refreshToken connectedAt').lean();
    const wasOAuth = !!before && bingService.authTypeOf(before) === 'oauth' && !!before.refreshToken;
    let sameKey = false;
    if (before && before.apiKey && !wasOAuth) {
      try {
        sameKey = GscConnection.decrypt(before.apiKey) === apiKey;
      } catch {
        sameKey = false;
      }
    }
    const now = new Date();
    await BingConnection.findOneAndUpdate(
      { organizationId: orgId },
      {
        $set: {
          authType: 'apikey',
          apiKey: bingService.encryptKey(apiKey),
          keyHint: apiKey.slice(-4),
          // Switching from OAuth: the grant is dropped only now that the key works.
          accessToken: null,
          refreshToken: null,
          tokenExpiresAt: null,
          scope: null,
          microsoftAccount: null,
          connectedBy: req.user.userId,
          connectedAt: sameKey && before.connectedAt ? before.connectedAt : now,
          lastValidatedAt: now,
          sitesCount: sites.length,
          needsReconnect: false,
          needsReconnectAt: null,
          needsReconnectReason: null,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    bingService.invalidateOrgCache(orgId);
    auditService.fromReq(req, {
      action: wasOAuth
        ? 'bing.switch_to_key'
        : before && before.apiKey ? (sameKey ? 'bing.reconnect' : 'bing.switch_key') : 'bing.connect',
      resource: 'integration',
      meta: { sitesCount: sites.length },
    });
    res.json({ connected: true, sitesCount: sites.length });
  } catch (err) {
    sendServerError(res, err, 'saveConnection', 'Failed to save the Bing API key');
  }
};

/** DELETE /sites/bing/connection (org-wide). Links stay; data answers BING_NOT_CONNECTED. */
const deleteConnection = async (req, res) => {
  try {
    const orgId = req.workspace.organizationId;
    const r = await BingConnection.deleteOne({ organizationId: orgId });
    bingService.invalidateOrgCache(orgId);
    if (r && r.deletedCount) {
      auditService.fromReq(req, { action: 'bing.disconnect', resource: 'integration' });
    }
    res.json({ connected: false });
  } catch (err) {
    sendServerError(res, err, 'deleteConnection', 'Failed to disconnect Bing');
  }
};

/** GET /sites/bing/sites (org-wide): the account's sites + suggested SupaRank sites of this workspace. */
const listSites = async (req, res) => {
  try {
    const orgId = req.workspace.organizationId;
    const [bingSites, wsSites] = await Promise.all([
      bingService.listUserSites(orgId, { fresh: isFresh(req) }),
      Site.find({ workspaceId: req.workspace._id }).select('_id url').lean(),
    ]);
    const links = wsSites.length
      ? await BingSiteLink.find({ siteId: { $in: wsSites.map((s) => s._id) }, organizationId: orgId })
        .select('siteId bingSiteUrl').lean()
      : [];
    const sites = bingSites.map((b) => {
      const host = bingService.hostKey(b.siteUrl);
      return {
        siteUrl: b.siteUrl,
        isVerified: b.isVerified,
        suggestedSiteIds: host
          ? wsSites.filter((s) => bingService.hostKey(s.url) === host).map((s) => String(s._id))
          : [],
        linkedSiteIds: links
          .filter((l) => bingService.sameBingSiteUrl(l.bingSiteUrl, b.siteUrl))
          .map((l) => String(l.siteId)),
      };
    });
    res.json({ sites });
  } catch (err) {
    sendServerError(res, err, 'listSites', 'Failed to list Bing sites');
  }
};

// ─── Microsoft OAuth ──────────────────────────────────────────────────────

function sendOAuthNotConfigured(res) {
  return res.status(503).json({
    error: 'Signing in with Microsoft is not set up on this server. Use an API key instead.',
    code: 'BING_OAUTH_NOT_CONFIGURED',
  });
}

function sendBadState(res) {
  return res.status(400).json({
    error: 'This Microsoft sign-in link is not valid or has expired. Start the connection again.',
    code: 'BING_BAD_STATE',
  });
}

/** true / false when both accounts are known, null when either is unknown. Pure. */
function microsoftAccountChanged(previous, next) {
  const a = typeof previous === 'string' ? previous.trim().toLowerCase() : '';
  const b = typeof next === 'string' ? next.trim().toLowerCase() : '';
  if (!a || !b) return null;
  return a !== b;
}

/** How many of the org's site links name a Bing site missing from `sites`. Never throws. */
async function countUnmatchedLinks(orgId, sites) {
  try {
    const links = await BingSiteLink.find({ organizationId: orgId }).select('bingSiteUrl').lean();
    const list = Array.isArray(sites) ? sites : [];
    return links.filter((l) => !list.some((b) => bingService.sameBingSiteUrl(l.bingSiteUrl, b.siteUrl))).length;
  } catch (err) {
    console.warn('[bing] OAuth callback: link check failed:', err && err.message);
    return null;
  }
}

/**
 * GET /sites/bing/auth-url (org-wide) -> { authUrl, nonce }. The Next proxy
 * moves the nonce into the httpOnly bing_oauth_nonce cookie and strips it.
 * Also used to switch an API-key connection to OAuth, or to reconnect.
 */
const getAuthUrl = async (req, res) => {
  try {
    if (!bingOAuth.isOAuthAvailable()) return sendOAuthNotConfigured(res);
    const orgId = req.workspace.organizationId;
    if (!orgId) {
      return res.status(400).json({ error: 'This workspace has no organization.', code: 'BING_NO_ORG' });
    }
    const { authUrl, nonce } = bingOAuth.generateAuthUrl(orgId, req.params.workspaceNumber, {
      userId: String(req.user.userId),
    });
    res.json({ authUrl, nonce });
  } catch (err) {
    console.error('[bing] getAuthUrl error:', err && err.message);
    res.status(500).json({ error: 'Failed to start the Microsoft sign-in' });
  }
};

/**
 * GET /api/bing/callback?code&state (authenticateToken only).
 *   1. the state is ours, product 'bing', not expired, bound to this browser
 *      (X-Bing-Nonce from the bing_oauth_nonce cookie) and to this user;
 *   2. the user is STILL an org-wide manager of the state's org;
 *   3. exchange the code, then check the new token with GetUserSites;
 *   4. only then replace the stored credential (API key or older grant).
 * -> { success: true, product: 'bing', workspaceNumber } or { error, code }.
 */
const handleOAuthCallback = async (req, res) => {
  const { code, state } = req.query;
  if (typeof req.query.error === 'string' && req.query.error) {
    return res.status(403).json({
      error: 'The Microsoft sign-in was cancelled or not allowed. Start the connection again.',
      code: 'BING_OAUTH_DENIED',
    });
  }
  if (typeof code !== 'string' || !code || typeof state !== 'string' || !state) {
    return sendBadState(res);
  }
  if (!bingOAuth.isOAuthAvailable()) return sendOAuthNotConfigured(res);

  const nonce = String(req.get('x-bing-nonce') || '');
  let payload;
  try {
    payload = bingOAuth.verifyState(state, { nonce });
  } catch (err) {
    console.warn('[bing] OAuth callback: state rejected:', err && err.reason);
    return sendBadState(res);
  }
  if (String(payload.userId) !== String(req.user.userId)) return sendBadState(res);

  const orgId = payload.orgId;
  try {
    if (!(await isOrgWideManager(orgId, req.user.userId))) {
      return res.status(403).json({
        error: 'You can no longer manage Bing Webmaster Tools for this organization.',
        code: 'BING_FORBIDDEN_ORG',
      });
    }
  } catch (err) {
    console.error('[bing] OAuth callback: permission check failed:', err && err.message);
    return res.status(500).json({ error: 'Permission check failed' });
  }

  try {
    let tokens;
    try {
      tokens = await bingOAuth.exchangeCode(code);
    } catch (err) {
      if (err && err.code === 'BING_UPSTREAM') return sendBingError(res, err);
      return res.status(400).json({
        error: 'Bing did not finish the Microsoft sign-in. Start the connection again.',
        code: 'BING_OAUTH_EXCHANGE_FAILED',
      });
    }
    if (!tokens.refreshToken) {
      // Without a refresh token the connection would stop working within an hour.
      console.warn('[bing] OAuth callback: token answer had no refresh token');
      return res.status(400).json({
        error: 'Bing did not finish the Microsoft sign-in. Start the connection again.',
        code: 'BING_OAUTH_EXCHANGE_FAILED',
      });
    }

    let sites;
    try {
      sites = await bingService.listSitesWithToken(tokens.accessToken);
    } catch (err) {
      if (bingService.isAuthError(err)) {
        // The stored credential (if any) is left as it was.
        return res.status(409).json({
          error: 'Bing did not accept this Microsoft sign-in. Check the account in Bing Webmaster Tools and try again.',
          code: 'BING_REVOKED',
        });
      }
      throw err;
    }

    const before = await BingConnection.findOne({ organizationId: orgId })
      .select('authType apiKey refreshToken connectedAt microsoftAccount').lean();
    const hadOAuth = !!before && bingService.authTypeOf(before) === 'oauth' && !!before.refreshToken;
    const hadKey = !!before && !hadOAuth && !!before.apiKey;
    // RIG: "Switch Microsoft account" (user A -> user B). true / false when
    // Bing named both accounts, null when it cannot be told.
    const accountChanged = hadOAuth ? microsoftAccountChanged(before.microsoftAccount, tokens.microsoftAccount) : null;
    const now = new Date();
    // Every credential field is overwritten below, so the previous grant's
    // access and refresh tokens (or the API key) are gone from our database.
    // Microsoft offers no API to revoke a Bing Webmaster grant: the old user
    // can remove the app's access in their Microsoft account settings.
    await BingConnection.findOneAndUpdate(
      { organizationId: orgId },
      {
        $set: {
          authType: 'oauth',
          accessToken: bingService.encryptKey(tokens.accessToken),
          refreshToken: bingService.encryptKey(tokens.refreshToken),
          tokenExpiresAt: tokens.expiresAt,
          scope: tokens.scope || bingOAuth.BING_SCOPE,
          microsoftAccount: tokens.microsoftAccount || null,
          // Switching from a key: the key is dropped only now that OAuth works.
          apiKey: null,
          keyHint: null,
          connectedBy: req.user.userId,
          // Same account reconnecting keeps its date; another account is a
          // new connection.
          connectedAt: hadOAuth && accountChanged !== true && before.connectedAt ? before.connectedAt : now,
          lastValidatedAt: now,
          sitesCount: sites.length,
          needsReconnect: false,
          needsReconnectAt: null,
          needsReconnectReason: null,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    bingService.invalidateOrgCache(orgId);
    // Links to Bing sites the new credential does not list (RIG): kept, since
    // the account may get access later, but counted for the audit trail. The
    // site panel already shows them as not verified for managers.
    const unmatchedLinks = before ? await countUnmatchedLinks(orgId, sites) : 0;
    let action = 'bing.connect_oauth';
    if (hadKey) action = 'bing.switch_to_oauth';
    else if (hadOAuth) action = accountChanged === true ? 'bing.switch_oauth_account' : 'bing.reconnect_oauth';
    auditService.record({
      organizationId: orgId,
      workspaceId: null,
      userId: req.user.userId,
      actorEmail: req.user.email || '',
      action,
      resource: 'integration',
      meta: {
        sitesCount: sites.length,
        // What the new grant replaced; its tokens or key were overwritten.
        replacedCredential: hadOAuth ? 'oauth' : hadKey ? 'apikey' : null,
        accountChanged,
        unmatchedLinks,
      },
      ip: req.ip || null,
      impersonatedBy: req.user.impersonatedBy || null,
    });
    res.json({ success: true, product: 'bing', workspaceNumber: payload.workspaceNumber ?? null });
  } catch (err) {
    sendServerError(res, err, 'handleOAuthCallback', 'Failed to connect Bing');
  }
};

// ─── site link ────────────────────────────────────────────────────────────

/**
 * GET /sites/:siteId/bing (sites:read). Only an org-wide manager's request
 * asks Bing for the account's sites (isVerified, suggestion), like GA4: a
 * read-only caller gets the stored link with isVerified and suggestion null,
 * so opening a site never spends the org's Bing calls or shows sites of the
 * org's Bing account.
 */
const getSiteLink = async (req, res) => {
  try {
    const site = await loadSite(req, res);
    if (!site) return;
    const orgId = req.workspace.organizationId;
    const [conn, link, canManageConnection] = await Promise.all([
      bingService.getConnection(orgId),
      bingService.getSiteLink(site._id, orgId),
      canManageConnectionFor(req),
    ]);
    const connected = bingService.isConnected(conn);
    const out = {
      connected,
      needsReconnect: connected && !!conn.needsReconnect,
      linked: !!link,
      bingSiteUrl: link ? link.bingSiteUrl : null,
      linkedAt: link ? link.linkedAt || null : null,
      isVerified: null,
      suggestion: null,
    };
    if (connected && !conn.needsReconnect && canManageConnection) {
      // Best effort: the link itself comes from our database.
      try {
        const bingSites = await bingService.listUserSites(orgId);
        if (link) {
          const match = bingSites.find((b) => bingService.sameBingSiteUrl(b.siteUrl, link.bingSiteUrl));
          out.isVerified = match ? match.isVerified : false;
        } else {
          const [best] = bingService.matchSites(bingSites, site.url);
          out.suggestion = best ? { bingSiteUrl: best.siteUrl, isVerified: best.isVerified } : null;
        }
      } catch (err) {
        if (bingService.isAuthError(err)) out.needsReconnect = true;
        else if (!(err && err.code)) throw err;
      }
    }
    res.json(out);
  } catch (err) {
    sendServerError(res, err, 'getSiteLink', 'Failed to load the Bing link');
  }
};

/** PUT /sites/:siteId/bing { bingSiteUrl } (org-wide). The site must be verified in the account. */
const linkSite = async (req, res) => {
  try {
    const raw = req.body ? req.body.bingSiteUrl : undefined;
    const wanted = typeof raw === 'string' ? raw.trim() : '';
    if (!wanted || wanted.length > BING_SITE_URL_MAX || !/^https?:\/\//i.test(wanted)) {
      return res.status(400).json({ error: 'Choose a site from your Bing Webmaster Tools account.', code: 'BING_BAD_SITE' });
    }
    const site = await loadSite(req, res);
    if (!site) return;
    const orgId = req.workspace.organizationId;

    // Always the live list: the site must be in THIS account right now.
    const bingSites = await bingService.listUserSites(orgId, { fresh: true });
    const match = bingSites.find((b) => bingService.sameBingSiteUrl(b.siteUrl, wanted));
    if (!match) {
      return res.status(400).json({
        error: 'This site is not in your Bing Webmaster Tools account. Add it in Bing first.',
        code: 'BING_SITE_NOT_FOUND',
      });
    }
    if (!match.isVerified) {
      return res.status(409).json({
        error: 'Verify this site in Bing Webmaster Tools first, then link it here.',
        code: 'BING_SITE_NOT_VERIFIED',
      });
    }

    const link = await BingSiteLink.findOneAndUpdate(
      { siteId: site._id },
      {
        $set: {
          organizationId: orgId,
          workspaceId: site.workspaceId,
          bingSiteUrl: match.siteUrl,
          linkedBy: req.user.userId,
          linkedAt: new Date(),
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();
    auditService.fromReq(req, {
      action: 'bing.link_site',
      resource: 'site',
      resourceId: site._id,
      meta: { bingSiteUrl: match.siteUrl },
    });
    res.json({
      linked: true,
      bingSiteUrl: link.bingSiteUrl,
      linkedAt: link.linkedAt,
      isVerified: true,
    });
  } catch (err) {
    sendServerError(res, err, 'linkSite', 'Failed to link the Bing site');
  }
};

/** DELETE /sites/:siteId/bing (org-wide). */
const unlinkSite = async (req, res) => {
  try {
    const site = await loadSite(req, res);
    if (!site) return;
    const r = await BingSiteLink.deleteOne({ siteId: site._id });
    if (r && r.deletedCount) {
      auditService.fromReq(req, { action: 'bing.unlink_site', resource: 'site', resourceId: site._id });
    }
    res.json({ linked: false });
  } catch (err) {
    sendServerError(res, err, 'unlinkSite', 'Failed to unlink the Bing site');
  }
};

// ─── data ─────────────────────────────────────────────────────────────────

const getOverview = async (req, res) => {
  try {
    const dateRange = readDateRange(req, res);
    if (!dateRange) return;
    const ctx = await loadLinkedSite(req, res);
    if (!ctx) return;
    res.json(await bingService.getOverview(ctx.orgId, ctx.link.bingSiteUrl, dateRange));
  } catch (err) {
    sendServerError(res, err, 'getOverview', 'Failed to load Bing data');
  }
};

const getQueries = async (req, res) => {
  try {
    const dateRange = readDateRange(req, res);
    if (!dateRange) return;
    const ctx = await loadLinkedSite(req, res);
    if (!ctx) return;
    res.json(await bingService.getTopQueries(ctx.orgId, ctx.link.bingSiteUrl, dateRange));
  } catch (err) {
    sendServerError(res, err, 'getQueries', 'Failed to load Bing queries');
  }
};

const getPages = async (req, res) => {
  try {
    const dateRange = readDateRange(req, res);
    if (!dateRange) return;
    const ctx = await loadLinkedSite(req, res);
    if (!ctx) return;
    res.json(await bingService.getTopPages(ctx.orgId, ctx.link.bingSiteUrl, dateRange));
  } catch (err) {
    sendServerError(res, err, 'getPages', 'Failed to load Bing pages');
  }
};

const getCrawl = async (req, res) => {
  try {
    // Optional: Bing returns about 6 months; without dateRange all of it.
    let dateRange = null;
    if (req.query.dateRange !== undefined && req.query.dateRange !== '') {
      dateRange = readDateRange(req, res);
      if (!dateRange) return;
    }
    const ctx = await loadLinkedSite(req, res);
    if (!ctx) return;
    res.json(await bingService.getCrawl(ctx.orgId, ctx.link.bingSiteUrl, dateRange));
  } catch (err) {
    sendServerError(res, err, 'getCrawl', 'Failed to load Bing crawl data');
  }
};

const getQuota = async (req, res) => {
  try {
    const ctx = await loadLinkedSite(req, res);
    if (!ctx) return;
    res.json(await bingService.getUrlSubmissionQuota(ctx.orgId, ctx.link.bingSiteUrl));
  } catch (err) {
    sendServerError(res, err, 'getQuota', 'Failed to load the Bing submission quota');
  }
};

module.exports = {
  getStatus,
  getAuthUrl,
  handleOAuthCallback,
  saveConnection,
  deleteConnection,
  listSites,
  getSiteLink,
  linkSite,
  unlinkSite,
  getOverview,
  getQueries,
  getPages,
  getCrawl,
  getQuota,
  // exported for tests
  API_KEY_RE,
  _keyTries: keyTries,
};
