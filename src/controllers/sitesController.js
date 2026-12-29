const mongoose = require('mongoose');
const crypto = require('crypto');
const Site = require('../models/Site');
const GscConnection = require('../models/GscConnection');
const GscPeriodStat = require('../models/GscPeriodStat');
const PendingGscGrant = require('../models/PendingGscGrant');
const Opportunity = require('../models/Opportunity');
const Workspace = require('../models/Workspace');
const gscService = require('../services/gscService');
const tierService = require('../services/tierService');
const auditService = require('../services/auditService');
const { withLock, LockBusyError } = require('../services/orgLock');
const { isOrgWideManager, roleHasPermission } = require('../middleware/orgWideManage');

// ─── Shared helpers ────────────────────────────────────────────────────────

function ensureValidObjectId(res, id, label) {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    res.status(400).json({ error: `Invalid ${label}` });
    return false;
  }
  return true;
}

function handleMongooseError(res, err) {
  if (err instanceof mongoose.Error.ValidationError) {
    res.status(400).json({ error: err.message });
    return true;
  }
  if (err instanceof mongoose.Error.CastError) {
    res.status(400).json({ error: `Invalid ${err.path || 'id'} format` });
    return true;
  }
  return false;
}

/** A request error with a status and a code, thrown inside the create lock. */
class HttpError extends Error {
  constructor(status, message, code, extra) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra || null;
  }
}

function sendHttpError(res, err) {
  if (!(err instanceof HttpError)) return false;
  res.status(err.status).json({ error: err.message, code: err.code, ...(err.extra || {}) });
  return true;
}

// SPEC decision 8: gscService throws these codes; each maps to one status.
// The sentence comes from gscService so every surface says the same thing.
// Next proxies forward { error, code } unchanged.
const GSC_ERROR_STATUS = {
  GSC_NOT_CONNECTED: 400,
  GSC_REVOKED: 409,
  GSC_PROPERTY_FORBIDDEN: 409,
  GSC_QUOTA: 429,
  GSC_UPSTREAM: 502,
  // R4-1 (BE-B): Google refused the server's own OAuth client (invalid_client,
  // unauthorized_client, deleted_client). An ops problem, not the user's grant.
  GSC_SERVER_CONFIG: 502,
};

function gscErrorBody(code) {
  return { error: gscService.gscErrorMessage(code), code };
}

function sendGscError(res, err) {
  const code = err && typeof err.code === 'string' ? err.code : null;
  if (!code || !GSC_ERROR_STATUS[code]) return false;
  res.status(GSC_ERROR_STATUS[code]).json(gscErrorBody(code));
  return true;
}

const SITE_LOCKED_BODY = {
  error: 'Site is locked. Reconnect the matching GSC account.',
  code: 'SITE_LOCKED',
};

// S4: only these ranges exist. Anything else is a 400, so a crafted value can
// neither miss the cache on purpose nor fire extra Google queries.
const DATE_RANGES = ['7d', '28d', '3m', '6m', '12m'];

/** Returns the validated dateRange, or null after sending a 400. */
function readDateRange(req, res) {
  const raw = req.query.dateRange;
  if (raw === undefined || raw === '') return '28d';
  if (typeof raw !== 'string' || !DATE_RANGES.includes(raw)) {
    res.status(400).json({
      error: 'dateRange must be one of 7d, 28d, 3m, 6m, 12m.',
      code: 'INVALID_DATE_RANGE',
    });
    return null;
  }
  return raw;
}

// S7: GSC needs the OAuth client and a well-formed 64-hex encryption key.
function gscConfigProblem() {
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) return 'client';
  return GscConnection.encryptionKeyProblem();
}

function sendNotConfigured(res) {
  return res.status(503).json({
    error: 'Google Search Console is not set up on this server.',
    code: 'GSC_NOT_CONFIGURED',
  });
}

/**
 * GA4 shares this callback (decision 2). When the refused flow is known to be
 * a GA4 one, the body names it (product 'ga4') so the Next route sends the
 * user back with &product=ga4; GSC refusals keep their shape.
 */
function productField(product) {
  return product === 'ga4' ? { product: 'ga4' } : {};
}

function sendBadState(res, product) {
  return res.status(400).json({
    error: 'This Google sign-in link is not valid or has expired. Start the connection again.',
    code: 'GSC_BAD_STATE',
    ...productField(product),
  });
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

function normProp(id) {
  return (id && gscService.normalizePropertyId(String(id))) || '';
}

const isUsableProperty = (p) => !!p && p.permissionLevel !== 'siteUnverifiedUser';

/**
 * S13: the white-label origin this flow started from, when the request came
 * through one of THIS org's verified active tenant domains. Null otherwise.
 * X-Tenant-Host is caller-supplied, so it only counts when it resolves to
 * the same org.
 */
async function resolveReturnOrigin(req, orgId) {
  try {
    const host = String(req.headers['x-tenant-host'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase()
      .split(':')[0];
    if (!host) return null;
    return (await hostBelongsToOrg(host, orgId)) ? `https://${host}` : null;
  } catch (err) {
    console.error('[sites] resolveReturnOrigin failed:', err.message);
    return null;
  }
}

/** True when host is an active white-label domain of orgId. */
async function hostBelongsToOrg(host, orgId) {
  if (!host || !orgId) return false;
  const domainService = require('../services/domainService');
  const hostOrg = await domainService.resolveOrgByHost(host);
  return !!hostOrg && String(hostOrg) === String(orgId);
}

/**
 * Lock every site of the org whose property is not usable in the connected
 * account; unlock the rest. Compares normalised property ids.
 * Returns the ids of the sites that now need a sync (L7b): the ones this call
 * unlocked, and unlocked ones whose last sync failed (a revoked grant, say).
 */
async function relockSitesForProperties(orgId, properties) {
  const usable = new Set(properties.filter(isUsableProperty).map((p) => normProp(p.siteUrl)));
  const sites = await Site.find({ organizationId: orgId }).select('_id gscPropertyId locked syncStatus').lean();
  const unlock = [];
  const lock = [];
  const needSync = [];
  for (const s of sites) {
    if (!usable.has(normProp(s.gscPropertyId))) {
      lock.push(s._id);
      continue;
    }
    unlock.push(s._id);
    if (s.locked || s.syncStatus === 'error') needSync.push(s._id);
  }
  await Promise.all([
    unlock.length ? Site.updateMany({ _id: { $in: unlock } }, { $set: { locked: false } }) : null,
    lock.length ? Site.updateMany({ _id: { $in: lock } }, { $set: { locked: true } }) : null,
  ]);
  return needSync;
}

// Background syncs started by a request run two at a time, so a big org does
// not fire every site's Google queries at once.
const BACKGROUND_SYNC_CONCURRENCY = 2;

/**
 * Fire-and-forget refreshSiteStats for these sites. Never throws. Stops early
 * when Google refuses the grant or rate limits the account (as the sweep does).
 */
function syncInBackground(siteIds, label) {
  const queue = [...siteIds];
  let stopped = false;
  const worker = async () => {
    while (queue.length && !stopped) {
      const id = queue.shift();
      try {
        const result = await gscService.refreshSiteStats(id);
        if (result && result.status === 'failed' && (result.code === 'GSC_REVOKED' || result.code === 'GSC_QUOTA')) {
          stopped = true;
        }
      } catch (err) {
        console.error(`[sites] ${label} sync failed for ${id}:`, err.message);
      }
    }
  };
  for (let i = 0; i < Math.min(BACKGROUND_SYNC_CONCURRENCY, queue.length); i++) worker();
}

/**
 * The sites of `ids` the sweep would sync now: the org stores data, the
 * connection is healthy, and the site is within the plan limit (decision 11).
 * Locked sites are dropped by refreshSiteStats itself.
 */
async function syncableSiteIds(orgId, ids) {
  if (!ids.length) return [];
  const conn = await GscConnection.findOne({ organizationId: orgId }).select('refreshToken persistData needsReconnect').lean();
  if (!gscService.isConnected(conn) || conn.needsReconnect || conn.persistData === false) return [];
  const { config } = await tierService.getOrgTierConfig(orgId);
  if (!config || config.maxSites == null) return ids;
  const all = await Site.find({ organizationId: orgId }).select('_id createdAt').lean();
  const over = gscService.overPlanLimitIds(all, config.maxSites);
  return ids.filter((id) => !over.has(String(id)));
}

/**
 * L6 (SPEC decision 11): add the computed plan fields to sites of one org.
 * overPlanLimit: beyond the org's maxSites, oldest kept (createdAt, then _id).
 * effectiveSyncFrequency: the site's preference capped by the current plan.
 */
async function decorateSites(orgId, sites) {
  if (!sites.length) return sites;
  const { config } = await tierService.getOrgTierConfig(orgId);
  let over = new Set();
  if (config && config.maxSites != null) {
    // Same rule as the sweep (gscService.overPlanLimitIds).
    const all = await Site.find({ organizationId: orgId }).select('_id createdAt').lean();
    over = gscService.overPlanLimitIds(all, config.maxSites);
  }
  return sites.map((s) => ({
    ...s,
    syncErrorCode: s.syncErrorCode || null,
    overPlanLimit: over.has(String(s._id)),
    effectiveSyncFrequency: gscService.effectiveSyncFrequency(s, config || {}),
  }));
}

// ─── OAuth ─────────────────────────────────────────────────────────────────

const getGscAuthUrl = async (req, res) => {
  try {
    // Fail fast when GSC is not configured here (or the key is malformed),
    // before Google issues any token we could not store.
    if (gscConfigProblem()) return sendNotConfigured(res);

    const orgId = req.workspace.organizationId;
    const force = req.query.force === 'true';

    if (!force) {
      const existing = await GscConnection.findOne({ organizationId: orgId }).lean();
      if (gscService.isConnected(existing) && !existing.needsReconnect) {
        return res.json({ alreadyConnected: true, googleEmail: existing.googleEmail || null });
      }
    }

    // S1: the state carries the user and a nonce; the Next proxy keeps the
    // nonce in an httpOnly cookie and relays it to the callback.
    const returnOrigin = await resolveReturnOrigin(req, orgId);
    const { authUrl, nonce } = await gscService.generateAuthUrl(orgId, req.params.workspaceNumber, {
      userId: String(req.user.userId),
      returnOrigin,
    });
    res.json({ authUrl, nonce });
  } catch (err) {
    console.error('getGscAuthUrl error:', err.message);
    res.status(500).json({ error: 'Failed to generate auth URL' });
  }
};

/**
 * GET /api/gsc/callback (authenticateToken only; the org comes from the
 * signed state). SPEC decisions 6 and 7:
 *   1. the state is ours, not expired, bound to this browser (X-GSC-Nonce,
 *      relayed by the Next route from its httpOnly cookie) and to this user;
 *   2. the user is STILL an org-wide manager of the state's org;
 *   3. exchange the code and store the new tokens (persistData kept);
 *   4. only then revoke the previous grant (if the Google account changed and
 *      no other org shares it), and lock/unlock sites by the new property list.
 */
const handleGscCallback = async (req, res) => {
  // S13: a white-label connect arrives with a ticket instead of the code.
  if (req.query.ticket !== undefined) return claimPendingGrant(req, res);

  const { code, state } = req.query;
  if (typeof code !== 'string' || !code || typeof state !== 'string' || !state) {
    return res.status(400).json({ error: 'Missing code or state', code: 'GSC_BAD_STATE' });
  }
  if (gscConfigProblem()) return sendNotConfigured(res);

  const nonce = String(req.get('x-gsc-nonce') || '');
  let payload;
  try {
    payload = await gscService.verifyState(state, { nonce });
  } catch (err) {
    console.warn('handleGscCallback: state rejected:', err.message);
    return sendBadState(res);
  }
  if (
    !payload ||
    !safeEqual(nonce, payload.nonce || '') ||
    String(payload.userId || '') !== String(req.user.userId)
  ) {
    return sendBadState(res, gscService.stateProduct(payload));
  }

  const product = gscService.stateProduct(payload);
  if (!(await ensureStillOrgWideManager(res, payload.orgId, req.user.userId, product))) return;

  // GA4 SPEC decision 2: GA4 shares this callback; its state says product 'ga4'.
  if (product === 'ga4') {
    return require('./ga4Controller').completeGa4Callback(req, res, code, payload);
  }

  let result;
  try {
    result = await gscService.exchangeCodeAndStore(code, payload, req.user.userId);
  } catch (err) {
    return sendExchangeError(res, err);
  }
  return finishConnect(req, res, payload, result);
};

function sendForbiddenOrg(res, product) {
  return res.status(403).json({
    error: product === 'ga4'
      ? 'You can no longer manage Google Analytics for this organization.'
      : 'You can no longer manage Google Search Console for this organization.',
    code: 'GSC_FORBIDDEN_ORG',
    ...productField(product),
  });
}

/** Decision 6: the caller must still be an org-wide manager. Sends 403/500 when not. */
async function ensureStillOrgWideManager(res, orgId, userId, product) {
  try {
    if (await isOrgWideManager(orgId, userId)) return true;
    sendForbiddenOrg(res, product);
  } catch (err) {
    console.error('handleGscCallback: permission check failed:', err.message);
    res.status(500).json({ error: 'Permission check failed' });
  }
  return false;
}

function sendExchangeError(res, err) {
  console.error('handleGscCallback error:', err && err.message);
  if (err && err.code === 'SCOPE_DENIED') {
    return res.status(403).json({ error: 'Search Console permission not granted', code: 'SCOPE_DENIED' });
  }
  return res.status(500).json({ error: 'OAuth exchange failed', code: 'GSC_EXCHANGE_FAILED' });
}

// S13: a pending white-label grant lives 10 minutes; its ticket is 32 bytes hex.
const PENDING_GRANT_TTL_MS = 10 * 60 * 1000;
const TICKET_FORMAT = /^[0-9a-f]{64}$/;

/**
 * Decision 23 revised: the white-label ticket hop is OFF unless the backend
 * env GSC_WHITELABEL_TICKET_HOP is exactly "1" (the frontend has its own
 * flag). While off, POST /api/gsc/hop answers 404 and tickets are refused.
 */
function ticketHopEnabled() {
  return process.env.GSC_WHITELABEL_TICKET_HOP === '1';
}

/**
 * Remove a pending grant that will never be stored (refused, expired or
 * unclaimed ticket) and hand its tokens to gscService.discardExchangedGrant,
 * which revokes at Google only when no org's connection uses that Google
 * account (Google revokes the whole user+app grant). Single use: only the
 * caller that deletes the row discards it. Never throws.
 */
async function discardPendingGrant(id, reason) {
  try {
    const row = await PendingGscGrant.findOneAndDelete({ _id: id }).lean();
    if (!row) return { discarded: false };
    const tokens = JSON.parse(GscConnection.decrypt(row.tokens));
    const result = await gscService.discardExchangedGrant({
      tokens,
      googleEmail: row.googleEmail || null,
      googleSub: row.googleSub || null,
    });
    return { discarded: true, reason, ...(result || {}) };
  } catch (err) {
    console.warn(`[gsc] Could not discard a ${reason} pending grant:`, err.message);
    return { discarded: false };
  }
}

/**
 * Unclaimed tickets: discard every pending grant past its expiry. Run by the
 * cron in index.js (the TTL index is only a backstop, one day later, because
 * a TTL delete cannot revoke). Returns how many were discarded.
 */
async function discardExpiredPendingGrants({ now = new Date(), limit = 100 } = {}) {
  const rows = await PendingGscGrant.find({ expiresAt: { $lte: now } })
    .select('_id')
    .sort({ expiresAt: 1 })
    .limit(limit)
    .lean();
  let discarded = 0;
  for (const r of rows) {
    if ((await discardPendingGrant(r._id, 'unclaimed')).discarded) discarded += 1;
  }
  return discarded;
}

/**
 * GET /api/gsc/callback?ticket=... on the tenant host (S13). Claims the grant
 * POST /api/gsc/hop stored, only for the user who started the flow, from the
 * browser that holds the flow's nonce, while that user is still an org-wide
 * manager and the grant has not expired. Single use. Then the same steps as
 * the normal callback.
 */
async function claimPendingGrant(req, res) {
  const ticket = req.query.ticket;
  if (typeof ticket !== 'string' || !TICKET_FORMAT.test(ticket)) return sendBadState(res);
  if (!ticketHopEnabled()) return sendBadState(res);
  if (gscConfigProblem()) return sendNotConfigured(res);

  const nonce = String(req.get('x-gsc-nonce') || '');
  let pending;
  try {
    pending = await PendingGscGrant.findOne({ ticket }).lean();
  } catch (err) {
    console.error('handleGscCallback: pending grant lookup failed:', err.message);
    return res.status(500).json({ error: 'OAuth exchange failed', code: 'GSC_EXCHANGE_FAILED' });
  }
  if (!pending) return sendBadState(res);
  const payload = pending.statePayload || {};
  // The parked state's product, so every refusal below can name GA4.
  const product = gscService.stateProduct(payload);
  const expired = !(pending.expiresAt instanceof Date && pending.expiresAt.getTime() > Date.now());
  if (
    expired ||
    !payload.orgId ||
    !safeEqual(nonce, payload.nonce || '') ||
    String(payload.userId || '') !== String(req.user.userId)
  ) {
    // A refused or expired ticket is burned: the grant is discarded (revoked
    // only when no connection shares the Google account), never left behind.
    await discardPendingGrant(pending._id, expired ? 'expired' : 'refused');
    return sendBadState(res, product);
  }

  let allowed;
  try {
    allowed = await isOrgWideManager(payload.orgId, req.user.userId);
  } catch (err) {
    console.error('handleGscCallback: permission check failed:', err.message);
    return res.status(500).json({ error: 'Permission check failed' });
  }
  if (!allowed) {
    await discardPendingGrant(pending._id, 'refused');
    return sendForbiddenOrg(res, product);
  }

  // GA4 SPEC decision 2: a parked GA4 grant is stored as a GA4 connection.
  const isGa4 = product === 'ga4';
  let result;
  let exchanged = null;
  try {
    // Single use: only the request that deletes the row goes on.
    const claimed = await PendingGscGrant.findOneAndDelete({
      _id: pending._id,
      expiresAt: { $gt: new Date() },
    }).lean();
    if (!claimed) return sendBadState(res, product);
    const tokens = JSON.parse(GscConnection.decrypt(claimed.tokens));
    exchanged = { tokens, googleEmail: claimed.googleEmail || null, googleSub: claimed.googleSub || null };
    result = isGa4
      ? await require('../services/ga4Service').storeExchangedGrant(payload, exchanged, req.user.userId)
      : await gscService.storeExchangedGrant(payload, exchanged, req.user.userId);
  } catch (err) {
    // The row is gone and nothing was stored: discard the grant (a stored
    // connection on the same account makes discardExchangedGrant keep it).
    if (exchanged) await gscService.discardExchangedGrant(exchanged);
    return isGa4 ? require('./ga4Controller').sendExchangeError(res, err) : sendExchangeError(res, err);
  }
  if (isGa4) return require('./ga4Controller').finishGa4Connect(req, res, payload, result);
  return finishConnect(req, res, payload, result);
}

/** HMAC + expiry checked (no nonce: the hop runs without the tenant cookie). */
async function readSignedStatePayload(state) {
  const returnOrigin = await gscService.decodeStateOrigin(state);
  const json = JSON.parse(Buffer.from(state.split('.')[0], 'base64url').toString('utf8'));
  return {
    orgId: String(json.orgId),
    workspaceNumber: json.workspaceNumber ?? null,
    userId: json.userId ? String(json.userId) : null,
    nonce: json.nonce,
    exp: json.exp,
    returnOrigin: returnOrigin || null,
    product: gscService.stateProduct(json),
  };
}

/**
 * POST /api/gsc/hop { code, state } (no auth). S13: Google sends every
 * connect back to the platform host, but a white-label user's session lives
 * on the tenant host. The platform callback route exchanges the code HERE and
 * gets back a single-use ticket; only the ticket goes to the tenant URL, never
 * the code. Requires a valid, unexpired state that started on a tenant domain
 * which is still an active domain of the state's org.
 */
const gscHop = async (req, res) => {
  if (!ticketHopEnabled()) return res.status(404).json({ error: 'Not found' });
  const { code, state } = req.body || {};
  if (typeof code !== 'string' || !code || code.length > 2048 || typeof state !== 'string' || !state) {
    return res.status(400).json({ error: 'Missing code or state', code: 'GSC_BAD_STATE' });
  }
  if (gscConfigProblem()) return sendNotConfigured(res);

  let payload;
  try {
    payload = await readSignedStatePayload(state);
  } catch (err) {
    console.warn('gscHop: state rejected:', err.message);
    return sendBadState(res);
  }
  if (!payload.returnOrigin || !payload.userId || typeof payload.nonce !== 'string') return sendBadState(res);
  let originHost = null;
  try {
    const u = new URL(payload.returnOrigin);
    if (u.protocol === 'https:' && !u.pathname.replace(/\/$/, '') && !u.search) originHost = u.hostname.toLowerCase();
  } catch { /* checked below */ }
  try {
    if (!originHost || !(await hostBelongsToOrg(originHost, payload.orgId))) return sendBadState(res);
  } catch (err) {
    console.error('gscHop: domain check failed:', err.message);
    return res.status(500).json({ error: 'OAuth exchange failed', code: 'GSC_EXCHANGE_FAILED' });
  }

  // GA4 SPEC decision 2: a GA4 state is exchanged for the GA4 scope.
  const isGa4 = payload.product === 'ga4';
  let exchanged;
  try {
    exchanged = isGa4
      ? await require('../services/ga4Service').exchangeCode(code)
      : await gscService.exchangeCode(code);
  } catch (err) {
    return isGa4 ? require('./ga4Controller').sendExchangeError(res, err) : sendExchangeError(res, err);
  }

  try {
    const ticket = crypto.randomBytes(32).toString('hex');
    await PendingGscGrant.create({
      ticket,
      statePayload: payload,
      tokens: GscConnection.encrypt(JSON.stringify(exchanged.tokens)),
      googleEmail: exchanged.googleEmail || null,
      googleSub: exchanged.googleSub || null,
      expiresAt: new Date(Date.now() + PENDING_GRANT_TTL_MS),
    });
    res.json({ ticket, returnOrigin: payload.returnOrigin, workspaceNumber: payload.workspaceNumber });
  } catch (err) {
    console.error('gscHop: could not save the pending grant:', err.message);
    // Never stored anywhere: discard it (shared-account rule in gscService).
    await gscService.discardExchangedGrant(exchanged);
    res.status(500).json({ error: 'OAuth exchange failed', code: 'GSC_EXCHANGE_FAILED' });
  }
};

/**
 * After the new tokens are stored (normal callback or claimed ticket): revoke
 * the previous grant when the account changed, relock sites by the new
 * property list, sync what was unlocked, audit, respond.
 */
async function finishConnect(req, res, payload, result) {
  const orgId = payload.orgId;
  const googleEmail = (result && result.googleEmail) || null;
  const googleSub = (result && result.googleSub) || null;
  const previous = (result && result.previous) || null;
  const switched = !!previous && (
    (googleSub && previous.googleSub) ? previous.googleSub !== googleSub : previous.googleEmail !== googleEmail
  );

  // The new tokens are stored. Everything below is best-effort: a failure
  // here must not show the user a false "exchange failed".
  if (previous) {
    try {
      await gscService.revokePreviousGrant(orgId, previous, { googleSub, googleEmail });
    } catch (err) {
      console.error('handleGscCallback: revoke of the previous grant failed (non-fatal):', err.message);
    }
  }

  let properties = [];
  try {
    properties = await gscService.listProperties(orgId, { fresh: true });
    const needSync = await relockSitesForProperties(orgId, properties);
    // L7b: sites this connect unlocked (or that failed on the old grant)
    // sync now instead of waiting for the next daily sweep. Only when the
    // org stores data; over-limit sites stay unsynced.
    syncInBackground(await syncableSiteIds(orgId, needSync), 'Reconnect');
  } catch (propErr) {
    console.error('handleGscCallback: post-exchange cleanup failed (non-fatal):', propErr.message);
  }

  let workspaceId = null;
  try {
    const ws = await Workspace.findOne({
      workspaceNumber: Number(payload.workspaceNumber),
      organizationId: orgId,
    }).select('_id').lean();
    workspaceId = ws ? ws._id : null;
  } catch { /* audit detail only */ }
  auditService.record({
    organizationId: orgId,
    workspaceId,
    userId: req.user.userId,
    actorEmail: req.user.email || '',
    action: switched ? 'gsc.switch_account' : 'gsc.connect',
    resource: 'integration',
    meta: {
      googleEmail,
      previousGoogleEmail: previous ? previous.googleEmail || null : null,
      reconnect: !!previous && !switched,
    },
    ip: req.ip || null,
    impersonatedBy: req.user.impersonatedBy || null,
  });

  res.json({ success: true, product: 'gsc', properties, workspaceNumber: payload.workspaceNumber });
}

/**
 * GET /api/gsc/state-origin?state= (no auth: the browser may not have a
 * session on the platform host). S13, SPEC decision 23: tells the Next
 * callback route on APP_URL whether this flow started on a white-label
 * domain, so it can hop there to finish with the tenant's cookies. Only the
 * HMAC (and expiry) is checked here; the callback does the full check.
 */
const getStateOrigin = async (req, res) => {
  const { state } = req.query;
  if (typeof state !== 'string' || !state) return sendBadState(res);
  try {
    const returnOrigin = await gscService.decodeStateOrigin(state);
    // The signature is valid, so the payload is ours: read its workspace
    // number for the redirect (U14). Same encoding as gscService's state.
    let workspaceNumber = null;
    let product = 'gsc';
    try {
      const json = JSON.parse(Buffer.from(state.split('.')[0], 'base64url').toString('utf8'));
      if (json && /^\d+$/.test(String(json.workspaceNumber))) workspaceNumber = String(json.workspaceNumber);
      product = gscService.stateProduct(json);
    } catch { /* optional */ }
    // GA4 SPEC decision 2: only a GA4 flow says so, so the Next route can send
    // its errors with &product=ga4. GSC answers keep their shape.
    res.json({ returnOrigin: returnOrigin || null, workspaceNumber, ...(product === 'ga4' ? { product } : {}) });
  } catch (err) {
    return sendBadState(res);
  }
};

/**
 * GET /sites/gsc/properties (org-wide managers only). SPEC decision 10: each
 * property says whether it can be added (usable) and where it is already
 * added, so the modal can disable taken and unverified rows (U6, U7).
 */
const listProperties = async (req, res) => {
  try {
    const orgId = req.workspace.organizationId;
    const fresh = req.query.fresh === '1' || req.query.fresh === 'true';
    const props = await gscService.listProperties(orgId, { fresh });

    const sites = await Site.find({ organizationId: orgId }).select('gscPropertyId workspaceId').lean();
    const wsIds = [...new Set(sites.map((s) => String(s.workspaceId)))];
    const workspaces = wsIds.length
      ? await Workspace.find({ _id: { $in: wsIds } }).select('_id workspaceNumber name').lean()
      : [];
    const wsById = new Map(workspaces.map((w) => [String(w._id), w]));
    const siteByProp = new Map(sites.map((s) => [normProp(s.gscPropertyId), s]));
    const here = String(req.workspace._id);

    const properties = props.map((p) => {
      const site = siteByProp.get(normProp(p.siteUrl));
      const ws = site ? wsById.get(String(site.workspaceId)) : null;
      return {
        siteUrl: p.siteUrl,
        permissionLevel: p.permissionLevel,
        usable: isUsableProperty(p),
        addedInWorkspace: ws ? ws.workspaceNumber : null,
        addedInWorkspaceName: ws ? ws.name || null : null,
        addedHere: !!site && String(site.workspaceId) === here,
      };
    });
    res.json({ properties });
  } catch (err) {
    if (sendGscError(res, err)) return;
    console.error('listProperties error:', err.message);
    res.status(500).json({ error: 'Failed to list properties' });
  }
};

/** SPEC decision 9. googleEmail only for org-wide managers (S5). */
const getConnectionStatus = async (req, res) => {
  try {
    const orgId = req.workspace.organizationId;
    const [conn, canManageConnection, canManageSites] = await Promise.all([
      GscConnection.findOne({ organizationId: orgId }).lean(),
      orgId ? isOrgWideManager(orgId, req.user.userId) : Promise.resolve(req.workspaceRole === 'owner'),
      roleHasPermission(req.workspaceRole, 'sites', 'manage'),
    ]);
    const connected = gscService.isConnected(conn);
    res.json({
      connected,
      googleEmail: canManageConnection && connected ? conn.googleEmail || null : null,
      persistData: conn ? conn.persistData !== false : true,
      needsReconnect: connected && !!conn.needsReconnect,
      reconnectReason: connected && conn.needsReconnect ? conn.needsReconnectReason || 'revoked' : null,
      canManageConnection,
      canManageSites,
    });
  } catch (err) {
    console.error('getConnectionStatus error:', err.message);
    res.status(500).json({ error: 'Failed to check connection status' });
  }
};

const disconnectGsc = async (req, res) => {
  try {
    const orgId = req.workspace.organizationId;
    const before = await GscConnection.findOne({ organizationId: orgId }).select('googleEmail').lean();
    // Unsets the token fields (persistData kept) and skips the Google revoke
    // when another org shares the same Google account (SPEC decisions 4, 7).
    await gscService.revokeAndDisconnect(orgId);
    // Lock all sites — they become read-only placeholders until reconnect
    await Site.updateMany({ organizationId: orgId }, { $set: { locked: true } });
    auditService.fromReq(req, {
      action: 'gsc.disconnect',
      resource: 'integration',
      meta: { googleEmail: (before && before.googleEmail) || null },
    });
    res.json({ message: 'GSC disconnected', connected: false });
  } catch (err) {
    console.error('disconnectGsc error:', err.message);
    res.status(500).json({ error: 'Failed to disconnect GSC' });
  }
};

/**
 * PATCH /sites/gsc/persist-data: the ONLY place the org's storage preference
 * changes (SPEC decision 4). OFF purges every stored GSC metric of the org
 * (decision 5); ON starts a fresh sync of the unlocked sites.
 */
const updatePersistData = async (req, res) => {
  try {
    const orgId = req.workspace.organizationId;
    const { persistData } = req.body || {};
    if (typeof persistData !== 'boolean') {
      return res.status(400).json({ error: 'persistData must be a boolean' });
    }

    const before = await GscConnection.findOne({ organizationId: orgId }).lean();
    const previous = before ? before.persistData !== false : true;

    // Upsert: the preference may be chosen before the first connect, and the
    // row outlives a disconnect, so it is never lost.
    const conn = await GscConnection.findOneAndUpdate(
      { organizationId: orgId },
      { $set: { persistData } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();

    let purged = null;
    let purgeFailed = false;
    if (!persistData) {
      gscService.invalidateOrgCache(orgId);
      // Snapshots, monthly rows, Opportunity metrics, ContentOutcome GSC
      // fields and site sync errors of every workspace of the org (C3).
      // Lazy require: gscPurge loads the consumer models.
      const { purgeOrgGscData } = require('../services/gscPurge');
      try {
        purged = await purgeOrgGscData(orgId);
      } catch (err) {
        if (err && err.code !== 'GSC_PURGE_FAILED') throw err;
        console.error('updatePersistData: purge incomplete:', err.message);
        purgeFailed = true;
      }
    }

    if (persistData && !previous && gscService.isConnected(conn) && !conn.needsReconnect) {
      // Same sites the sweep would sync: unlocked and within the plan (L6).
      const unlocked = await Site.find({ organizationId: orgId, locked: { $ne: true } }).select('_id').lean();
      syncInBackground(await syncableSiteIds(orgId, unlocked.map((s) => s._id)), 'Re-enable');
    }

    // Audited even when the purge is incomplete: the preference did change.
    if (previous !== persistData) {
      auditService.fromReq(req, {
        action: 'gsc.persist_data',
        resource: 'integration',
        meta: { from: previous, to: persistData, purged: purged || null, purgeFailed },
      });
    }

    if (purgeFailed) {
      // Storage is off already; sending false again retries the purge.
      return res.status(500).json({
        error: 'Storage is off, but some stored data could not be deleted. Please try again.',
        code: 'GSC_PURGE_FAILED',
      });
    }
    res.json({ persistData });
  } catch (err) {
    console.error('updatePersistData error:', err.message);
    res.status(500).json({ error: 'Failed to update persist data preference' });
  }
};

// ─── Site CRUD ─────────────────────────────────────────────────────────────

const LABEL_MAX = 100;

/**
 * POST /sites (org-wide managers only). SPEC decisions 2, 3, 4, 11, 12:
 *   - the property must be in the connected account's live list (cached
 *     5 min) and verified; url and type are derived from it, never trusted;
 *   - one workspace per property per org; the duplicate check runs before
 *     the plan limit, both under the per-org lock with the insert;
 *   - body.persistData is ignored (only PATCH /gsc/persist-data changes it);
 *   - syncFrequency stores the preference ('daily' unless weekly was chosen
 *     on a plan that allows daily), the plan cap is applied when syncing.
 */
const createSite = async (req, res) => {
  try {
    const body = req.body || {};
    const { gscPropertyId, label, syncFrequency } = body;
    if (typeof gscPropertyId !== 'string' || !gscPropertyId.trim()) {
      return res.status(400).json({ error: 'gscPropertyId is required', code: 'VALIDATION' });
    }
    if (label != null && typeof label !== 'string') {
      return res.status(400).json({ error: 'Label must be text.', code: 'VALIDATION' });
    }
    const cleanLabel = typeof label === 'string' ? label.trim() : '';
    if (cleanLabel.length > LABEL_MAX) {
      return res.status(400).json({ error: `Label must be ${LABEL_MAX} characters or fewer.`, code: 'VALIDATION' });
    }
    if (syncFrequency != null && syncFrequency !== 'daily' && syncFrequency !== 'weekly') {
      return res.status(400).json({ error: 'syncFrequency must be daily or weekly.', code: 'VALIDATION' });
    }

    const orgId = req.workspace.organizationId;
    const conn = await GscConnection.findOne({ organizationId: orgId }).lean();
    if (!gscService.isConnected(conn)) {
      return res.status(400).json(gscErrorBody('GSC_NOT_CONNECTED'));
    }
    if (conn.needsReconnect) {
      return res.status(409).json(gscErrorBody('GSC_REVOKED'));
    }

    const wanted = normProp(gscPropertyId.trim());
    const properties = await gscService.listProperties(orgId);
    const property = wanted ? properties.find((p) => normProp(p.siteUrl) === wanted) : null;
    if (!property) {
      return res.status(400).json({
        error: 'This property is not in the connected Google account.',
        code: 'GSC_PROPERTY_NOT_FOUND',
      });
    }
    if (!isUsableProperty(property)) {
      return res.status(400).json({
        error: 'Verify this property in Search Console first.',
        code: 'GSC_PROPERTY_UNVERIFIED',
      });
    }

    const propertyId = property.siteUrl;
    const url = gscService.propertyToSiteUrl(propertyId);
    if (!url) {
      return res.status(400).json({ error: 'This property cannot be added as a site.', code: 'VALIDATION' });
    }
    const finalLabel = (cleanLabel || url).slice(0, LABEL_MAX);

    const config = (await tierService.getOrgTierConfig(orgId)).config || {};
    const planAllowsDaily = (config.sitesSyncFrequency || 'weekly') === 'daily';
    const preference = syncFrequency === 'weekly' && planAllowsDaily ? 'weekly' : 'daily';

    const site = await withLock(`sites-create:${orgId}`, async () => {
      // U6: the duplicate check runs first, so a taken property says where
      // it is instead of hitting the plan limit.
      const orgSites = await Site.find({ organizationId: orgId }).select('_id gscPropertyId workspaceId').lean();
      const dup = orgSites.find((s) => normProp(s.gscPropertyId) === wanted);
      if (dup) {
        const sameWs = String(dup.workspaceId) === String(req.workspace._id);
        const ws = sameWs ? req.workspace : await Workspace.findById(dup.workspaceId).select('workspaceNumber name').lean();
        const where = sameWs ? 'this workspace' : `the workspace "${(ws && ws.name) || 'another workspace'}"`;
        throw new HttpError(409, `This property is already added in ${where}.`, 'SITE_EXISTS', {
          workspaceNumber: ws ? ws.workspaceNumber : null,
        });
      }
      if (config.maxSites != null && orgSites.length >= config.maxSites) {
        throw new HttpError(
          429,
          `Site limit reached (${config.maxSites}). Upgrade your plan to add more sites.`,
          'QUOTA_EXCEEDED'
        );
      }
      return Site.create({
        organizationId: orgId,
        workspaceId: req.workspace._id,
        url,
        label: finalLabel,
        gscPropertyId: propertyId,
        gscPropertyType: gscService.propertyTypeOf(propertyId),
        syncFrequency: preference,
        verified: true,
      });
    });

    auditService.fromReq(req, {
      action: 'site.create',
      resource: 'site',
      resourceId: site._id,
      meta: { url, gscPropertyId: propertyId, label: finalLabel },
    });

    // First sync only when the org stores data (re-read: the toggle may
    // have changed while this request ran).
    const fresh = await GscConnection.findOne({ organizationId: orgId }).select('persistData').lean();
    if (!fresh || fresh.persistData !== false) {
      gscService.refreshSiteStats(site._id).catch((err) => {
        console.error('[sites] Initial stats refresh failed:', err.message);
      });
    }

    const [decorated] = await decorateSites(orgId, [site.toObject()]);
    res.status(201).json({ site: decorated });
  } catch (err) {
    if (sendHttpError(res, err)) return;
    if (err instanceof LockBusyError) {
      return res.status(409).json({
        error: 'Another site is being added right now. Try again in a moment.',
        code: 'BUSY',
      });
    }
    // U9: a racing insert past the check hits the unique index: same 409.
    if (err && err.code === 11000) {
      // The legacy unique {organizationId, url} index (until the migration
      // drops it) can also fire when a Domain and a URL-prefix property
      // share an address.
      const byUrl = !!(err.keyPattern && err.keyPattern.url);
      return res.status(409).json({
        error: byUrl ? 'A site with this address is already added.' : 'This property is already added.',
        code: 'SITE_EXISTS',
      });
    }
    if (sendGscError(res, err)) return;
    if (handleMongooseError(res, err)) return;
    console.error('createSite error:', err.message);
    res.status(500).json({ error: 'Failed to create site' });
  }
};

const listSites = async (req, res) => {
  try {
    const sites = await Site.find({ workspaceId: req.workspace._id })
      .sort({ createdAt: -1 })
      .lean();
    res.json({ sites: await decorateSites(req.workspace.organizationId, sites) });
  } catch (err) {
    console.error('listSites error:', err.message);
    res.status(500).json({ error: 'Failed to list sites' });
  }
};

const getSite = async (req, res) => {
  try {
    if (!ensureValidObjectId(res, req.params.siteId, 'site id')) return;
    const site = await Site.findOne({
      _id: req.params.siteId,
      workspaceId: req.workspace._id,
    }).lean();
    if (!site) return res.status(404).json({ error: 'Site not found' });
    const [decorated] = await decorateSites(req.workspace.organizationId, [site]);
    res.json({ site: decorated });
  } catch (err) {
    if (handleMongooseError(res, err)) return;
    console.error('getSite error:', err.message);
    res.status(500).json({ error: 'Failed to get site' });
  }
};

// L3: locked sites can be deleted too (that frees the plan slot), by anyone
// with sites:manage in this workspace.
const deleteSite = async (req, res) => {
  try {
    if (!ensureValidObjectId(res, req.params.siteId, 'site id')) return;
    const site = await Site.findOneAndDelete({
      _id: req.params.siteId,
      workspaceId: req.workspace._id,
    });
    if (!site) return res.status(404).json({ error: 'Site not found' });
    // Phase 2: per-month period rows are keyed by siteId — remove with the site
    await GscPeriodStat.deleteMany({ siteId: site._id });

    const lastSite = (await Site.countDocuments({ workspaceId: site.workspaceId })) === 0;
    const conn = await GscConnection.findOne({ organizationId: site.organizationId }).select('persistData').lean();
    const storageOn = !conn || conn.persistData !== false;

    // L10: this site's open GSC opportunities leave the reports (expired, so
    // a re-added site starts fresh). Legacy rows without a siteId go with the
    // workspace's last site. Applied, dismissed and recovered rows stay.
    try {
      await Opportunity.updateMany(
        {
          workspaceId: site.workspaceId,
          source: { $in: ['gsc_striking', 'gsc_decay'] },
          status: 'open',
          siteId: lastSite ? { $in: [site._id, null] } : site._id,
        },
        { $set: { status: 'expired', expiredAt: new Date() } }
      );
    } catch (err) {
      console.error('deleteSite: expiring GSC opportunities failed:', err.message);
    }

    // With storage ON the workspace's GSC history stays (ContentOutcome GSC
    // fields, drafts' strikingSnapshot.positionAtStart), so removing and
    // re-adding the only site keeps movement checks and reports (L10).
    // With storage OFF nothing may be kept: the last site's purge stays (C3).
    if (lastSite && !storageOn) {
      try {
        const { purgeWorkspaceGscData } = require('../services/gscPurge');
        await purgeWorkspaceGscData(site.workspaceId);
      } catch (err) {
        // The site is gone either way; the leftovers are only stale numbers.
        console.error('deleteSite: workspace GSC purge incomplete:', err.message);
      }
    }
    // GA4 / Bing links and IndexNow rows of this site (ints SPEC decision 12). Never throws.
    await require('../services/integrationsPurge').deleteSiteIntegrations(site._id);
    auditService.fromReq(req, {
      action: 'site.delete',
      resource: 'site',
      resourceId: site._id,
      meta: { url: site.url, gscPropertyId: site.gscPropertyId, locked: !!site.locked },
    });
    res.json({ message: 'Site disconnected' });
  } catch (err) {
    if (handleMongooseError(res, err)) return;
    console.error('deleteSite error:', err.message);
    res.status(500).json({ error: 'Failed to delete site' });
  }
};

// L9: a manual Refresh at most once per 5 minutes per site.
const REFRESH_MIN_INTERVAL_MS = 5 * 60 * 1000;

/**
 * POST /sites/:siteId/refresh (sites:manage in this workspace). L9: retry a
 * failed sync, or fetch fresh numbers, without waiting for the daily sweep.
 * Refuses the cases the sweep would skip. Marks the site 'syncing', answers
 * 202 and runs refreshSiteStats in the background.
 */
const refreshSite = async (req, res) => {
  try {
    if (!ensureValidObjectId(res, req.params.siteId, 'site id')) return;
    const site = await Site.findOne({ _id: req.params.siteId, workspaceId: req.workspace._id })
      .select('_id organizationId createdAt locked syncStatus')
      .lean();
    if (!site) return res.status(404).json({ error: 'Site not found' });
    if (site.locked) return res.status(403).json(SITE_LOCKED_BODY);

    const orgId = req.workspace.organizationId;
    const conn = await GscConnection.findOne({ organizationId: orgId })
      .select('refreshToken persistData needsReconnect')
      .lean();
    if (!gscService.isConnected(conn)) return res.status(400).json(gscErrorBody('GSC_NOT_CONNECTED'));
    if (conn.needsReconnect) return res.status(409).json(gscErrorBody('GSC_REVOKED'));
    if (conn.persistData === false) {
      return res.status(409).json({
        error: 'Data storage is off, so there is nothing to refresh. Live numbers load when you open the site.',
        code: 'STORAGE_OFF',
      });
    }

    const { config } = await tierService.getOrgTierConfig(orgId);
    if (config && config.maxSites != null) {
      const all = await Site.find({ organizationId: orgId }).select('_id createdAt').lean();
      if (gscService.overPlanLimitIds(all, config.maxSites).has(String(site._id))) {
        return res.status(409).json({
          error: 'This site is over your plan limit, so it does not sync. Upgrade your plan or remove another site.',
          code: 'OVER_PLAN_LIMIT',
        });
      }
    }

    // Atomic: two quick clicks (or two servers) cannot both start a refresh.
    const now = new Date();
    const claimed = await Site.findOneAndUpdate(
      {
        _id: site._id,
        $or: [
          { lastManualRefreshAt: null },
          { lastManualRefreshAt: { $lte: new Date(now.getTime() - REFRESH_MIN_INTERVAL_MS) } },
        ],
      },
      { $set: { lastManualRefreshAt: now, syncStatus: 'syncing' } },
      { new: true }
    ).select('_id').lean();
    if (!claimed) {
      const latest = await Site.findById(site._id).select('lastManualRefreshAt').lean();
      if (!latest) return res.status(404).json({ error: 'Site not found' });
      const last = latest.lastManualRefreshAt ? new Date(latest.lastManualRefreshAt).getTime() : now.getTime();
      const retryAfter = Math.max(1, Math.ceil((last + REFRESH_MIN_INTERVAL_MS - now.getTime()) / 1000));
      const minutes = Math.ceil(retryAfter / 60);
      res.set('Retry-After', String(retryAfter));
      return res.status(429).json({
        error: `This site was refreshed a moment ago. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
        code: 'REFRESH_TOO_SOON',
        retryAfter,
      });
    }

    auditService.fromReq(req, { action: 'site.refresh', resource: 'site', resourceId: site._id });

    const previousStatus = site.syncStatus === 'syncing' ? 'idle' : site.syncStatus || 'idle';
    Promise.resolve()
      .then(() => gscService.refreshSiteStats(site._id))
      .then(async (result) => {
        // refreshSiteStats can skip before it touches syncStatus (the
        // connection changed meanwhile); do not leave the card on Syncing.
        if (result && result.status === 'skipped') {
          await Site.updateOne({ _id: site._id, syncStatus: 'syncing' }, { $set: { syncStatus: previousStatus } });
        }
      })
      .catch((err) => {
        console.error('[sites] Manual refresh failed:', err.message);
      });

    res.status(202).json({ syncStatus: 'syncing' });
  } catch (err) {
    if (handleMongooseError(res, err)) return;
    console.error('refreshSite error:', err.message);
    res.status(500).json({ error: 'Failed to refresh the site' });
  }
};

// ─── Data endpoints ────────────────────────────────────────────────────────

/** The unlocked site of this workspace, or null after sending 404/403. */
async function loadUnlockedSite(req, res) {
  if (!ensureValidObjectId(res, req.params.siteId, 'site id')) return null;
  const site = await Site.findOne({ _id: req.params.siteId, workspaceId: req.workspace._id });
  if (!site) {
    res.status(404).json({ error: 'Site not found' });
    return null;
  }
  if (site.locked) {
    res.status(403).json(SITE_LOCKED_BODY);
    return null;
  }
  return site;
}

function sendDataError(res, err, label, message) {
  if (sendGscError(res, err)) return;
  if (handleMongooseError(res, err)) return;
  console.error(`${label} error:`, err.message);
  res.status(500).json({ error: message });
}

const getOverview = async (req, res) => {
  try {
    const dateRange = readDateRange(req, res);
    if (!dateRange) return;
    const site = await loadUnlockedSite(req, res);
    if (!site) return;
    const data = await gscService.getOverviewData(
      req.workspace.organizationId,
      site.gscPropertyId,
      dateRange
    );
    res.json(data);
  } catch (err) {
    sendDataError(res, err, 'getOverview', 'Failed to fetch overview data');
  }
};

const getDeclining = async (req, res) => {
  try {
    const site = await loadUnlockedSite(req, res);
    if (!site) return;
    const data = await gscService.getDecliningPages(
      req.workspace.organizationId,
      site.gscPropertyId
    );
    res.json(data);
  } catch (err) {
    sendDataError(res, err, 'getDeclining', 'Failed to fetch declining pages');
  }
};

const getTopPages = async (req, res) => {
  try {
    const dateRange = readDateRange(req, res);
    if (!dateRange) return;
    const site = await loadUnlockedSite(req, res);
    if (!site) return;
    const data = await gscService.getTopPages(
      req.workspace.organizationId,
      site.gscPropertyId,
      dateRange
    );
    res.json(data);
  } catch (err) {
    sendDataError(res, err, 'getTopPages', 'Failed to fetch top pages');
  }
};

const getStrikingDistance = async (req, res) => {
  try {
    const dateRange = readDateRange(req, res);
    if (!dateRange) return;
    const site = await loadUnlockedSite(req, res);
    if (!site) return;
    // S4: skipping the cache costs Google quota, so only managers may.
    const wantsFresh = req.query.fresh === '1' || req.query.fresh === 'true';
    const fresh = wantsFresh && (await roleHasPermission(req.workspaceRole, 'sites', 'manage'));
    const data = await gscService.getStrikingDistance(
      req.workspace.organizationId,
      site.gscPropertyId,
      { dateRange, fresh },
    );
    res.json(data);
  } catch (err) {
    sendDataError(res, err, 'getStrikingDistance', 'Failed to fetch striking-distance keywords');
  }
};

module.exports = {
  getGscAuthUrl,
  handleGscCallback,
  gscHop,
  discardExpiredPendingGrants,
  getStateOrigin,
  listProperties,
  getConnectionStatus,
  disconnectGsc,
  updatePersistData,
  createSite,
  listSites,
  getSite,
  deleteSite,
  refreshSite,
  getOverview,
  getDeclining,
  getTopPages,
  getStrikingDistance,
  // Shared with ga4Controller (same white-label origin rule)
  resolveReturnOrigin,
  // exported for tests
  DATE_RANGES,
  GSC_ERROR_STATUS,
};
