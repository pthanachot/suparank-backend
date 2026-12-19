/**
 * Publish connections (pub/SPEC.md D3, D5, D6, D15, D19, sections 4 and 5).
 *
 * A connection is one client site of one workspace. Every way in follows the
 * Bing rule: the provider must accept the credential (adapter.verify or the
 * OAuth exchange) BEFORE anything is stored, and a refused credential never
 * replaces a working one. Credentials are sealed as one encrypted blob
 * (credentials.js) and never leave this module unsealed except inside an
 * adapter context.
 *
 * adapterContext(conn) is what every adapter call goes through:
 *   - opens the credentials (an unreadable blob flags the connection);
 *   - refreshes an expiring token (tokenExpiresAt within 60 s) once per
 *     connection at a time, and saves it with a compare-and-set on the old
 *     sealed blob, so a reconnect that happened meanwhile is never
 *     overwritten (bingService.oauthAccessToken);
 *   - after PUBLISH_AUTH_FAILED, refreshes once more and retries once;
 *   - marks the connection needs_reconnect only while the credential that
 *     failed is still the stored one, and tells the workspace managers once.
 *
 * Adapters receive `conn` as a plain object whose `credentials` is the
 * OPENED credentials object (and ctx.credentials, the same object). They
 * must never log it.
 *
 * Nothing here logs a credential, a token, an OAuth code or a request body.
 */

const mongoose = require('mongoose');
const PublishConnection = require('../../models/PublishConnection');
const PublishRecord = require('../../models/PublishRecord');
const PublishJob = require('../../models/PublishJob');
const Workspace = require('../../models/Workspace');
const FeatureFlag = require('../../models/FeatureFlag');
const { encryptionKeyProblem } = require('../../models/GscConnection');
const { appUrl } = require('../../config/appUrl');
const auditService = require('../auditService');
const { withLock, LockBusyError } = require('../orgLock');
const { resolveWorkspaceRole, isOutsideTenant } = require('../../middleware/permissions');
const { clientLockBlocks } = require('../clientBilling');
const { roleHasPermission } = require('../../middleware/orgWideManage');
const registry = require('./providers');
const credentials = require('./credentials');
const oauthState = require('./oauthState');
const presenters = require('./presenters');
const { PublishError, CODES, isPublishError, displayName, scrubSecrets } = require('./errors');

const MAX_CONNECTIONS_PER_WORKSPACE = 10;
// A credential check is a call to the provider on the org's behalf: at most
// 10 per org per 10 minutes, so these routes cannot test many keys (Bing rule).
const TRY_WINDOW_MS = 10 * 60 * 1000;
const TRY_MAX = 10;
// Test connection and Refresh call the customer's site on demand with the
// stored credential. A few per connection (or record) in a short window, so
// a loop cannot replay a refused sign-in into a site's login lockout or WAF.
const SITE_CALL_LIMITS = Object.freeze({
  test: {
    max: 5,
    windowMs: 10 * 60 * 1000,
    message: 'This site was tested several times in the last few minutes. Wait a few minutes, then test it again.',
  },
  refresh: {
    max: 1,
    windowMs: 15 * 1000,
    message: 'The status was checked a moment ago. Wait a few seconds, then try again.',
  },
});
const DESTINATIONS_TTL_MS = 10 * 60 * 1000;
// ?refresh=1 inside this window answers from the cache (no provider call).
const DESTINATIONS_MIN_REFRESH_MS = 15 * 1000;
const MAX_DESTINATION_ITEMS = 500;
const REFRESH_MARGIN_MS = 60 * 1000;
const MAX_FIELD_CHARS = 4096;
const MAX_SITE_INPUT_CHARS = 900; // fits the signed state's `extra`
const REVOKE_TIMEOUT_MS = 15 * 1000;

// WordPress "Authorize Application" (SPEC section 4).
const WP_APP_NAME = 'SupaRank';
const WP_APP_ID = '4f6b3a52-9a0e-4d2b-8c1e-5b7f2d9e6a31';
// Pricing launch S2 (white-label leak): the application password WordPress
// stores is named after the product the person sees. A white-labelled org
// gets its own product name; when the brand cannot be read we use a neutral
// name, since the org may be a tenant.
const WP_APP_NAME_NEUTRAL = 'Content publisher';
const WP_APP_NAME_MAX = 60;

/** The application-password name for this org (never throws). */
async function wordpressAppName(orgId) {
  try {
    // Security review: strict mode throws on any lookup failure that could
    // change the answer (the default mode answered "not white-labelled" with
    // degraded: true, and 'SupaRank' landed in a tenant's WordPress).
    const { brand, applied, degraded } = await require('../brandService').getBrandForOrg(orgId, { strict: true });
    if (degraded) return WP_APP_NAME_NEUTRAL;
    if (!applied) return WP_APP_NAME;
    const name = String((brand && brand.productName) || '').replace(/\s+/g, ' ').trim().slice(0, WP_APP_NAME_MAX).trim();
    return name || WP_APP_NAME_NEUTRAL;
  } catch {
    return WP_APP_NAME_NEUTRAL;
  }
}

// Settings a manager may change (restRoot is discovered, never edited).
const EDITABLE_SETTINGS = [
  'defaultMode', 'defaultCategoryIds', 'defaultTagIds', 'defaultAuthorId',
  'featuredFromFirstImage', 'uploadImages', 'collectionId', 'fieldMap', 'blogId', 'memberId',
];
// Settings a reconnect may set from the adapter's discovery. Facts about the
// site (where its REST API and admin live, the Webflow site and its region)
// always follow it; the others only fill an empty value (never undo a choice).
const DISCOVERED_ALWAYS = ['restRoot', 'adminUrl', 'siteId', 'shortName', 'region', 'localePrefix'];

// Webflow field map keys (adapter buildFieldMap) and the field types each accepts.
const WEBFLOW_FIELD_KEYS = Object.freeze({
  body: ['RichText'],
  summary: ['PlainText', 'RichText'],
  seoTitle: ['PlainText'],
  metaDescription: ['PlainText'],
  mainImage: ['Image'],
  mainImageAlt: ['PlainText'],
  publishDate: ['DateTime'],
});

const DESTINATION_KEYS = ['categories', 'tags', 'authors', 'blogs', 'collections', 'fields', 'members'];

const defaultDeps = { now: () => Date.now() };
let deps = { ...defaultDeps };

const tries = new Map();          // orgId -> [ms]
const siteCalls = new Map();      // `test:<connectionId>` | `refresh:<recordId>` -> [ms]
const destinationsCache = new Map(); // connectionId -> { at, value }
const refreshing = new Map();     // `${connectionId}:${sealed}` -> Promise

// ─── small helpers ────────────────────────────────────────────────────────

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const plainObject = (v) => (isObject(v) ? { ...v } : {});

function validDate(v) {
  if (v == null || v === '') return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

function hostOf(url) {
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(String(url)) ? String(url) : `https://${url}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function notFound(message = 'This connection was not found.') {
  return new PublishError(CODES.NOT_FOUND, message);
}

function badState(reason) {
  const err = new PublishError(CODES.BAD_STATE, undefined, { detail: { reason } });
  err.reason = reason;
  return err;
}

/** 503 before any provider call when the server cannot seal credentials. */
function ensureConfigured() {
  if (encryptionKeyProblem()) {
    throw new PublishError(CODES.NOT_CONFIGURED, undefined, { detail: { reason: 'encryption_key' } });
  }
}

function requireOrg(workspace) {
  if (!workspace || !workspace.organizationId) {
    // Rare legacy workspaces: a connection row is scoped to an organization.
    throw new PublishError(CODES.NO_ORG);
  }
  return workspace.organizationId;
}

function requireAdapter(provider) {
  const adapter = registry.getAdapter(provider);
  if (!adapter) {
    throw new PublishError(CODES.NOT_CONFIGURED, `${displayName(provider) || 'This platform'} is not available on this server yet.`);
  }
  return adapter;
}

function isAvailable(method) {
  try {
    return typeof method.available === 'function' ? method.available() === true : method.available !== false;
  } catch {
    return false;
  }
}

function bareCtx() {
  return {
    connectionId: null,
    log: () => {},
    markRemoteWrite: async () => {},
    saveCredentials: async () => false,
    now: () => deps.now(),
  };
}

// ─── per-org try throttle (copy of bingController.keyTryWait) ─────────────

/**
 * Sliding window: seconds to wait for `key` in `map` (at most `max` calls per
 * `windowMs`), or 0 when it may go now (and records the call).
 */
function windowWait(map, key, max, windowMs, now = deps.now()) {
  const recent = (map.get(key) || []).filter((t) => now - t < windowMs);
  if (recent.length >= max) {
    map.set(key, recent);
    return Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000));
  }
  recent.push(now);
  map.delete(key);
  map.set(key, recent);
  while (map.size > 5000) map.delete(map.keys().next().value);
  return 0;
}

/** Seconds to wait, or 0 when this org may try now (and records the try). */
function tryWait(orgId, now = deps.now()) {
  return windowWait(tries, String(orgId), TRY_MAX, TRY_WINDOW_MS, now);
}

function assertTryAllowed(orgId) {
  const wait = tryWait(orgId);
  if (wait) throw new PublishError(CODES.TOO_MANY_TRIES, undefined, { retryAfter: wait });
}

/**
 * kind 'test' (per connection) or 'refresh' (per record): throws 429
 * PUBLISH_TOO_MANY_TRIES with retryAfter when the site was asked too often.
 */
function assertSiteCallAllowed(kind, id) {
  const limit = SITE_CALL_LIMITS[kind];
  if (!limit) return;
  const wait = windowWait(siteCalls, `${kind}:${id}`, limit.max, limit.windowMs);
  if (wait) throw new PublishError(CODES.TOO_MANY_TRIES, limit.message, { retryAfter: wait });
}

// ─── input checks ─────────────────────────────────────────────────────────

/** The adapter's paste method `methodId`, or a plain refusal. */
function pasteMethod(adapter, methodId) {
  const method = (adapter.authMethods || []).find((m) => m && m.id === methodId);
  if (!method || method.kind !== 'paste') {
    throw new PublishError(CODES.INVALID_CREDENTIALS_FORMAT, 'Choose a way to connect that this platform supports.');
  }
  if (!isAvailable(method)) {
    throw new PublishError(CODES.NOT_CONFIGURED, 'This way to connect is not set up on this server. Choose another one.');
  }
  return method;
}

/** Only the method's own fields, trimmed strings. Unknown names are dropped. */
function cleanFields(method, fields) {
  const out = {};
  const src = isObject(fields) ? fields : {};
  for (const f of method.fields || []) {
    if (!f || !f.name || !Object.prototype.hasOwnProperty.call(src, f.name)) continue;
    const v = src[f.name];
    if (v == null) continue;
    if (typeof v !== 'string' || v.length > MAX_FIELD_CHARS) throw new PublishError(CODES.INVALID_CREDENTIALS_FORMAT);
    const s = v.trim();
    if (s) out[f.name] = s;
  }
  if (!Object.keys(out).length) throw new PublishError(CODES.INVALID_CREDENTIALS_FORMAT);
  return out;
}

/** keyHint from the first secret field the person filled in. */
function hintFor(method, fields) {
  const secret = (method.fields || []).find((f) => f && f.secret && fields[f.name]);
  return secret ? credentials.hint(fields[secret.name]) : null;
}

/** The adapter's verify/exchange answer, shape-checked. */
function normalizeVerified(provider, v) {
  if (!isObject(v) || !isObject(v.credentials)) {
    throw new PublishError(CODES.UNEXPECTED_RESPONSE, undefined, { provider, retryable: false });
  }
  const siteKey = v.siteKey == null ? '' : String(v.siteKey).trim();
  if (!siteKey) throw new PublishError(CODES.UNEXPECTED_RESPONSE, undefined, { provider, retryable: false });
  return {
    siteUrl: typeof v.siteUrl === 'string' && v.siteUrl.trim() ? v.siteUrl.trim().slice(0, 2048) : null,
    siteKey: siteKey.slice(0, 500),
    name: typeof v.name === 'string' ? v.name.trim().slice(0, 120) : '',
    account: plainObject(v.account),
    credentials: v.credentials,
    settings: plainObject(v.settings),
    detected: plainObject(v.detected),
    scopes: Array.isArray(v.scopes) ? v.scopes.filter((s) => s != null).map(String).slice(0, 50) : [],
    tokenExpiresAt: validDate(v.tokenExpiresAt),
  };
}

function connectionName(name, verified, provider) {
  const pick = [name, verified.name, hostOf(verified.siteUrl || ''), displayName(provider)]
    .find((s) => typeof s === 'string' && s.trim());
  return String(pick || 'Site').trim().slice(0, 120);
}

function withoutCredentials(doc) {
  if (!doc) return doc;
  const out = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
  delete out.credentials;
  return out;
}

function auditFor(actor, workspace, { action, resourceId, meta }) {
  auditService.record({
    organizationId: workspace.organizationId,
    workspaceId: workspace._id,
    userId: actor && actor.userId ? actor.userId : null,
    actorEmail: (actor && actor.email) || '',
    action,
    resource: 'integration',
    resourceId,
    meta,
    ip: (actor && actor.ip) || null,
    impersonatedBy: (actor && actor.impersonatedBy) || null,
  });
}

// ─── loading ──────────────────────────────────────────────────────────────

async function loadConnection(workspaceId, connectionId, { withCredentials = false } = {}) {
  if (!mongoose.Types.ObjectId.isValid(String(connectionId))) throw notFound();
  const q = PublishConnection.findOne({ _id: connectionId, workspaceId });
  if (withCredentials) q.select('+credentials');
  const conn = await q.lean();
  if (!conn) throw notFound();
  return conn;
}

/** { published, drafts, failed } per connection id (records of the workspace). */
async function recordCounts(workspaceId, connectionIds) {
  const out = new Map();
  if (!connectionIds.length) return out;
  const rows = await PublishRecord.aggregate([
    { $match: { workspaceId: new mongoose.Types.ObjectId(String(workspaceId)), connectionId: { $in: connectionIds } } },
    {
      $group: {
        _id: '$connectionId',
        published: { $sum: { $cond: [{ $eq: ['$remoteStatus', 'published'] }, 1, 0] } },
        drafts: { $sum: { $cond: [{ $in: ['$remoteStatus', ['draft', 'scheduled']] }, 1, 0] } },
        failed: { $sum: { $cond: [{ $ne: [{ $ifNull: ['$lastError.code', null] }, null] }, 1, 0] } },
      },
    },
  ]);
  for (const r of rows) out.set(String(r._id), { published: r.published, drafts: r.drafts, failed: r.failed });
  return out;
}

/** ConnectionViews of a workspace, oldest first. */
async function listConnections(workspace, { canManage = false } = {}) {
  const conns = await PublishConnection.find({ workspaceId: workspace._id }).sort({ createdAt: 1, _id: 1 }).lean();
  const counts = await recordCounts(workspace._id, conns.map((c) => c._id));
  return conns.map((c) => presenters.connectionView(c, { canManage, counts: counts.get(String(c._id)) }));
}

async function connectionView(conn, { canManage = false } = {}) {
  const counts = await recordCounts(conn.workspaceId, [conn._id]);
  return presenters.connectionView(conn, { canManage, counts: counts.get(String(conn._id)) });
}

async function getConnection(workspace, connectionId) {
  return loadConnection(workspace._id, connectionId);
}

// ─── storing a verified credential ────────────────────────────────────────

/** Workspace still has room for one more connection (D3). */
async function assertRoom(workspaceId) {
  const n = await PublishConnection.countDocuments({ workspaceId });
  if (n >= MAX_CONNECTIONS_PER_WORKSPACE) throw new PublishError(CODES.CONNECTION_LIMIT);
}

function healthOk(now) {
  return { status: 'ok', checkedAt: now, lastOkAt: now, consecutiveFailures: 0, code: null, message: null };
}

/** A new connection row. Count and insert run one at a time per workspace. */
async function storeNew({ workspace, userId, provider, method, name, verified, keyHint }) {
  const sealed = credentials.seal(verified.credentials);
  const now = new Date(deps.now());
  try {
    return await withLock(`publish-connections:${workspace._id}`, async () => {
      if (await PublishConnection.exists({ workspaceId: workspace._id, provider, siteKey: verified.siteKey })) {
        throw new PublishError(CODES.CONNECTION_EXISTS);
      }
      await assertRoom(workspace._id);
      let doc;
      try {
        doc = await PublishConnection.create({
          organizationId: workspace.organizationId,
          workspaceId: workspace._id,
          provider,
          name: connectionName(name, verified, provider),
          siteUrl: verified.siteUrl,
          siteKey: verified.siteKey,
          authMethod: method,
          credentials: sealed,
          keyHint: keyHint || null,
          tokenExpiresAt: verified.tokenExpiresAt,
          scopes: verified.scopes,
          account: verified.account,
          settings: verified.settings,
          detected: verified.detected,
          status: 'connected',
          health: healthOk(now),
          connectedBy: userId || null,
          connectedAt: now,
        });
      } catch (err) {
        if (err && err.code === 11000) throw new PublishError(CODES.CONNECTION_EXISTS);
        throw err;
      }
      return withoutCredentials(doc);
    }, { ttlMs: 15000, waitMs: 10000 });
  } catch (err) {
    if (err instanceof LockBusyError) {
      throw new PublishError(CODES.TOO_MANY_TRIES, 'Another site is being connected right now. Try again in a moment.', { retryAfter: 5 });
    }
    throw err;
  }
}

/** New credentials for an existing connection (reconnect). Clears the reconnect flag. */
async function storeReplacement(conn, { method, verified, keyHint, userId }) {
  const sealed = credentials.seal(verified.credentials);
  const now = new Date(deps.now());
  const settings = { ...plainObject(conn.settings) };
  for (const [key, value] of Object.entries(verified.settings)) {
    const empty = settings[key] == null || settings[key] === '';
    if (DISCOVERED_ALWAYS.includes(key) || empty) settings[key] = value;
  }
  const $set = {
    authMethod: method,
    credentials: sealed,
    keyHint: keyHint || null,
    tokenExpiresAt: verified.tokenExpiresAt,
    scopes: verified.scopes,
    settings,
    detected: { ...plainObject(conn.detected), ...verified.detected },
    status: 'connected',
    statusReason: null,
    needsReconnectAt: null,
    health: healthOk(now),
    connectedBy: userId || conn.connectedBy || null,
  };
  if (verified.siteUrl) $set.siteUrl = verified.siteUrl;
  if (Object.keys(verified.account).length) $set.account = verified.account;
  await PublishConnection.updateOne({ _id: conn._id }, { $set });
  forgetConnection(conn._id);
  return PublishConnection.findById(conn._id).lean();
}

/** OAuth and WordPress authorize: a new connection, or new credentials for the same site. */
async function storeVerified({ workspace, userId, provider, method, verified, keyHint }) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const existing = await PublishConnection.findOne({ workspaceId: workspace._id, provider, siteKey: verified.siteKey }).lean();
    if (existing) {
      return { conn: await storeReplacement(existing, { method, verified, keyHint, userId }), created: false };
    }
    try {
      return { conn: await storeNew({ workspace, userId, provider, method, name: null, verified, keyHint }), created: true };
    } catch (err) {
      // Created by a parallel callback a moment ago: replace it instead.
      if (!(isPublishError(err) && err.code === CODES.CONNECTION_EXISTS) || attempt > 0) throw err;
    }
  }
  throw new PublishError(CODES.CONNECTION_EXISTS);
}

// ─── paste methods: create, reconnect ─────────────────────────────────────

/**
 * POST /connections. Checks the input, the room and the per-org tries, then
 * asks the provider (adapter.verify) and stores only an accepted credential.
 */
async function createConnection({ workspace, actor, provider, method, name, fields }) {
  ensureConfigured();
  const orgId = requireOrg(workspace);
  const adapter = requireAdapter(provider);
  const m = pasteMethod(adapter, method);
  const clean = cleanFields(m, fields);
  await assertRoom(workspace._id);
  assertTryAllowed(orgId);
  const verified = normalizeVerified(provider, await adapter.verify({ method, fields: clean }, bareCtx()));
  const conn = await storeNew({
    workspace, userId: actor && actor.userId, provider, method, name, verified, keyHint: hintFor(m, clean),
  });
  auditFor(actor, workspace, {
    action: 'publish.connect', resourceId: conn._id, meta: { provider, method, site: hostOf(conn.siteUrl || '') || null },
  });
  return conn;
}

/** PUT /connections/:id/credentials. The old credential stays until the new one works. */
async function replaceCredentials({ workspace, actor, connectionId, method, fields }) {
  ensureConfigured();
  const orgId = requireOrg(workspace);
  const conn = await loadConnection(workspace._id, connectionId);
  const adapter = requireAdapter(conn.provider);
  const m = pasteMethod(adapter, method);
  const clean = cleanFields(m, fields);
  assertTryAllowed(orgId);
  const verified = normalizeVerified(conn.provider, await adapter.verify({ method, fields: clean }, bareCtx()));
  if (verified.siteKey !== conn.siteKey) {
    // Re-pointing a connection would send updates to posts of another site.
    throw new PublishError(CODES.INVALID_CREDENTIALS_FORMAT, 'These details are for another site. Add that site as a new connection.');
  }
  const updated = await storeReplacement(conn, { method, verified, keyHint: hintFor(m, clean), userId: actor && actor.userId });
  auditFor(actor, workspace, { action: 'publish.reconnect', resourceId: conn._id, meta: { provider: conn.provider, method } });
  return withoutCredentials(updated);
}

// ─── settings, delete ─────────────────────────────────────────────────────

function settingValue(key, value) {
  if (key === 'defaultCategoryIds' || key === 'defaultTagIds') {
    return (Array.isArray(value) ? value : []).map((v) => String(v).trim()).filter(Boolean).slice(0, 100);
  }
  if (key === 'featuredFromFirstImage' || key === 'uploadImages') return value === true;
  if (key === 'defaultMode') return value === 'publish' ? 'publish' : 'draft';
  if (key === 'fieldMap') {
    if (!isObject(value)) return null;
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 50)) if (typeof v === 'string') out[String(k).slice(0, 100)] = v.slice(0, 200);
    return out;
  }
  return value == null || value === '' ? null : String(value).trim().slice(0, 200);
}

const WEBFLOW_FIELD_WORDS = Object.freeze({
  body: 'post body',
  summary: 'summary',
  seoTitle: 'SEO title',
  metaDescription: 'meta description',
  mainImage: 'main image',
  mainImageAlt: 'image alt text',
  publishDate: 'publish date',
});

function webflowFieldError(message) {
  return new PublishError(CODES.VALIDATION, message, { provider: 'webflow' });
}

/**
 * A PATCH fieldMap of slugs ({ body: 'post-body', summary: '' ...}) as the
 * adapter's map of { id, slug, type, displayName } refs. A full replace: a
 * key that is missing or empty is not mapped. The body is required.
 */
function webflowFieldMapFromSlugs(input, fields) {
  const src = isObject(input) ? input : {};
  const bySlug = new Map(fields.map((f) => [f.slug, f]));
  const out = {};
  for (const [key, types] of Object.entries(WEBFLOW_FIELD_KEYS)) {
    const raw = src[key];
    const slug = (typeof raw === 'string' ? raw : (isObject(raw) && typeof raw.slug === 'string' ? raw.slug : '')).trim();
    if (!slug) { out[key] = null; continue; }
    const f = bySlug.get(slug);
    if (!f || f.slug === 'name' || f.slug === 'slug') {
      throw webflowFieldError(`The field "${slug.slice(0, 60)}" is not in this Webflow collection. Pick another field.`);
    }
    const label = String(f.displayName || f.name || f.slug).slice(0, 60);
    if (!types.includes(f.type)) {
      throw webflowFieldError(`The Webflow field "${label}" cannot hold the ${WEBFLOW_FIELD_WORDS[key]}. Pick another field.`);
    }
    out[key] = { id: f.id ? String(f.id) : null, slug: f.slug, type: f.type, displayName: label };
  }
  if (!out.body) throw webflowFieldError('Pick the Webflow field for the post body.');
  const used = Object.values(out).filter(Boolean).map((r) => r.slug);
  if (new Set(used).size !== used.length) throw webflowFieldError('Each Webflow field can hold one part of the post. Pick different fields.');
  return out;
}

/**
 * Webflow settings after a PATCH of collectionId and/or fieldMap. Another
 * collection gets a field map built by the adapter (buildFieldMap) from its
 * fields; a fieldMap of slugs replaces the map (null rebuilds it). Asks
 * Webflow for the collection's fields. Resolves the settings to $set, or
 * null when nothing changes.
 */
async function webflowCollectionSettings(conn, patch) {
  const current = plainObject(conn.settings);
  const nextId = patch.collectionId !== undefined ? settingValue('collectionId', patch.collectionId) : (current.collectionId || null);
  const collectionChanged = String(nextId || '') !== String(current.collectionId || '');
  if (!collectionChanged && patch.fieldMap === undefined) return null;
  if (!nextId) throw webflowFieldError('Pick the Webflow collection for posts.');
  if (conn.status === 'needs_reconnect') throw new PublishError(CODES.NOT_CONNECTED);
  const adapter = requireAdapter('webflow');
  const build = adapter._internals && typeof adapter._internals.buildFieldMap === 'function' ? adapter._internals.buildFieldMap : null;
  if (typeof adapter.listDestinations !== 'function') throw new PublishError(CODES.NOT_CONFIGURED);
  // The adapter lists the site's collections and the fields of settings.collectionId.
  const ctx = await adapterContext({ ...conn, settings: { ...current, collectionId: nextId } }, { adapter });
  let dest;
  try {
    dest = await ctx.run((c, cx) => adapter.listDestinations(c, cx));
  } catch (err) {
    if (isPublishError(err) && err.code === CODES.NOT_FOUND) {
      throw webflowFieldError('This collection is not on the Webflow site. Pick another collection.');
    }
    throw err;
  }
  const collections = Array.isArray(dest && dest.collections) ? dest.collections : [];
  const collection = collections.find((c) => c && String(c.id) === String(nextId));
  if (!collection) throw webflowFieldError('This collection is not on the Webflow site. Pick another collection.');
  const fields = (Array.isArray(dest.fields) ? dest.fields : [])
    .filter((f) => f && typeof f.slug === 'string' && typeof f.type === 'string');
  let fieldMap;
  if (patch.fieldMap !== undefined && patch.fieldMap !== null) {
    fieldMap = webflowFieldMapFromSlugs(patch.fieldMap, fields);
  } else {
    fieldMap = build ? build(fields) : null;
    if (!fieldMap) throw webflowFieldError('This Webflow collection has no rich text field for the post body. Pick another collection.');
  }
  return {
    collectionId: String(nextId),
    collectionSlug: typeof collection.slug === 'string' && collection.slug ? collection.slug : null,
    collectionName: typeof collection.name === 'string' && collection.name ? collection.name.slice(0, 200) : null,
    fieldMap,
  };
}

/** PATCH /connections/:id { name?, settings?, editorsCanPublish? } (whitelisted). */
async function updateConnection({ workspace, actor, connectionId, patch = {} }) {
  const conn = await loadConnection(workspace._id, connectionId);
  const $set = {};
  const changed = [];
  if (typeof patch.name === 'string' && patch.name.trim()) {
    $set.name = patch.name.trim().slice(0, 120);
    changed.push('name');
  }
  if (typeof patch.editorsCanPublish === 'boolean') {
    $set.editorsCanPublish = patch.editorsCanPublish;
    changed.push('editorsCanPublish');
  }
  if (isObject(patch.settings)) {
    // Webflow: the collection and its field map are checked against the site.
    const webflowFields = conn.provider === 'webflow' && (patch.settings.collectionId !== undefined || patch.settings.fieldMap !== undefined);
    for (const key of EDITABLE_SETTINGS) {
      if (patch.settings[key] === undefined) continue;
      if (webflowFields && (key === 'collectionId' || key === 'fieldMap')) continue;
      $set[`settings.${key}`] = settingValue(key, patch.settings[key]);
      changed.push(`settings.${key}`);
    }
    if (webflowFields) {
      const wf = await webflowCollectionSettings(conn, patch.settings);
      if (wf) {
        for (const [k, v] of Object.entries(wf)) $set[`settings.${k}`] = v;
        if (String(wf.collectionId) !== String((conn.settings && conn.settings.collectionId) || '')) changed.push('settings.collectionId');
        changed.push('settings.fieldMap');
      }
    }
  }
  if (!changed.length) return conn;
  await PublishConnection.updateOne({ _id: conn._id }, { $set });
  if (changed.some((k) => k === 'settings.collectionId' || k === 'settings.blogId')) destinationsCache.delete(String(conn._id));
  auditFor(actor, workspace, {
    action: 'publish.settings', resourceId: conn._id, meta: { provider: conn.provider, changed, editorsCanPublish: $set.editorsCanPublish },
  });
  return PublishConnection.findById(conn._id).lean();
}

/** Cancels the connection's queued and running jobs. A running job stops at its next fenced write. */
async function cancelJobsOfConnection(connectionId, note) {
  const jobs = await PublishJob.find({ connectionId, state: { $in: ['queued', 'running'] } }).lean();
  const canceled = [];
  const at = new Date(deps.now());
  for (const job of jobs) {
    const r = await PublishJob.updateOne(
      { _id: job._id, state: job.state, runId: job.runId == null ? null : job.runId },
      {
        $set: { state: 'canceled', finishedAt: at },
        $push: { steps: { $each: [{ at, step: 'canceled', ok: true, note }], $slice: -PublishJob.MAX_STEPS } },
      },
    );
    if (r.modifiedCount) canceled.push(job);
  }
  for (const job of canceled) {
    try {
      await require('./publishService').afterCancel(job);
    } catch (err) {
      console.error(`[publish] restoring the article after a canceled job failed: ${scrubSecrets(err && err.message)}`);
    }
  }
  return canceled;
}

/**
 * HubSpot: uninstalling the app revokes EVERY token of the portal, so it is
 * only asked for when no other connection (in any workspace or organization)
 * uses the same portal.
 */
async function isLastConnectionOfPortal(conn) {
  const portalId = conn && conn.account && conn.account.hubspotPortalId;
  if (portalId == null || portalId === '') return false;
  const ids = [String(portalId)];
  if (/^\d+$/.test(String(portalId))) ids.push(Number(portalId));
  const others = await PublishConnection.countDocuments({
    _id: { $ne: conn._id }, provider: 'hubspot', 'account.hubspotPortalId': { $in: ids },
  });
  return others === 0;
}

/** Best effort revoke at the provider. Never throws. true / false / null (nothing to revoke). */
async function revokeQuietly(conn) {
  const adapter = registry.getAdapter(conn.provider);
  if (!adapter || typeof adapter.revoke !== 'function') return null;
  try {
    // An unreadable credential has nothing to revoke, and must not raise a
    // reconnect notice for a site that is being removed.
    credentials.open(conn.credentials);
  } catch {
    return false;
  }
  try {
    const ctx = await adapterContext(conn, { adapter });
    if (conn.provider === 'hubspot') ctx.uninstallApp = await isLastConnectionOfPortal(conn);
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), REVOKE_TIMEOUT_MS); });
    if (timer && timer.unref) timer.unref();
    const out = await Promise.race([Promise.resolve(adapter.revoke(ctx.connection, ctx)).then(() => true), timeout]);
    clearTimeout(timer);
    return out === true;
  } catch {
    return false;
  }
}

/**
 * DELETE /connections/:id: jobs canceled, provider revoke (best effort),
 * the row deleted, its records kept as history with connectionDeleted.
 */
async function deleteConnection({ workspace, actor, connectionId }) {
  const conn = await loadConnection(workspace._id, connectionId, { withCredentials: true });
  const canceled = await cancelJobsOfConnection(conn._id, 'The site was disconnected.');
  const revoked = await revokeQuietly(conn);
  await PublishConnection.deleteOne({ _id: conn._id, workspaceId: workspace._id });
  await PublishRecord.updateMany({ connectionId: conn._id }, { $set: { connectionDeleted: true } });
  forgetConnection(conn._id);
  auditFor(actor, workspace, {
    action: 'publish.disconnect', resourceId: conn._id, meta: { provider: conn.provider, revoked, canceledJobs: canceled.length },
  });
  return { revoked, canceledJobs: canceled.length };
}

/** POST /connections/:id/test: a health check now, persisted (healthService). */
async function testConnection({ workspace, connectionId }) {
  const conn = await loadConnection(workspace._id, connectionId, { withCredentials: true });
  assertSiteCallAllowed('test', conn._id);
  const check = await require('./healthService').checkConnection(conn);
  const fresh = await PublishConnection.findById(conn._id).lean();
  return { connection: fresh, check };
}

// ─── destinations ─────────────────────────────────────────────────────────

function cleanItems(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const item of list) {
    if (!item || item.id == null) continue;
    // Webflow fields carry displayName, Wix terms a label.
    const name = [item.name, item.displayName, item.label].find((v) => typeof v === 'string' && v.trim());
    const view = { id: String(item.id).slice(0, 200), name: String(name == null ? item.id : name).slice(0, 200) };
    if (typeof item.slug === 'string') view.slug = item.slug.slice(0, 200);
    if (typeof item.type === 'string') view.type = item.type.slice(0, 60);
    out.push(view);
    if (out.length >= MAX_DESTINATION_ITEMS) break;
  }
  return out;
}

/** Ids and names only, every key present (null = this platform has none). */
function cleanDestinations(raw) {
  const src = isObject(raw) ? raw : {};
  const out = {};
  for (const key of DESTINATION_KEYS) out[key] = cleanItems(src[key]);
  return out;
}

/** GET /connections/:id/destinations (10 min in-memory cache, ?refresh=1). */
async function getDestinations({ workspace, connectionId, refresh = false }) {
  const conn = await loadConnection(workspace._id, connectionId, { withCredentials: true });
  if (conn.status === 'needs_reconnect') throw new PublishError(CODES.NOT_CONNECTED);
  const key = String(conn._id);
  const now = deps.now();
  const hit = destinationsCache.get(key);
  if (hit && now - hit.at < DESTINATIONS_TTL_MS && (!refresh || now - hit.at < DESTINATIONS_MIN_REFRESH_MS)) {
    return hit.value;
  }
  const adapter = requireAdapter(conn.provider);
  let destinations;
  if (typeof adapter.listDestinations === 'function') {
    const ctx = await adapterContext(conn, { adapter });
    destinations = cleanDestinations(await ctx.run((c, cx) => adapter.listDestinations(c, cx)));
  } else {
    destinations = cleanDestinations({});
  }
  const value = { destinations, fetchedAt: new Date(now) };
  destinationsCache.set(key, { at: now, value });
  while (destinationsCache.size > 2000) destinationsCache.delete(destinationsCache.keys().next().value);
  return value;
}

function forgetConnection(connectionId) {
  const key = String(connectionId);
  destinationsCache.delete(key);
  for (const k of refreshing.keys()) if (k.startsWith(`${key}:`)) refreshing.delete(k);
}

// ─── adapter context: open, refresh, retry, reconnect flag ────────────────

function isAuthError(err) {
  return isPublishError(err) && err.code === CODES.AUTH_FAILED;
}

/**
 * The provider refused the credential `failingSealed`: needs_reconnect, but
 * only while that exact blob is still stored (a newer credential is never
 * flagged). Notifies the workspace managers once per transition (D15).
 * Resolves true when this call flipped the connection.
 */
async function markNeedsReconnect(connectionId, failingSealed, reason = 'auth_failed') {
  if (typeof failingSealed !== 'string' || !failingSealed) return false;
  let conn;
  try {
    conn = await PublishConnection.findOneAndUpdate(
      { _id: connectionId, credentials: failingSealed, status: { $ne: 'needs_reconnect' } },
      { $set: { status: 'needs_reconnect', statusReason: String(reason || 'auth_failed').slice(0, 60), needsReconnectAt: new Date(deps.now()) } },
      { new: true },
    ).lean();
  } catch (err) {
    console.error(`[publish] marking needs_reconnect failed: ${scrubSecrets(err && err.message)}`);
    return false;
  }
  if (!conn) return false;
  destinationsCache.delete(String(connectionId));
  try {
    await require('./healthService').notifyConnectionBroken(conn, { kind: 'reconnect' });
  } catch (err) {
    console.error(`[publish] reconnect notice failed: ${scrubSecrets(err && err.message)}`);
  }
  return true;
}

function reasonOf(err) {
  return (err && (err.reason || (err.detail && err.detail.reason))) || 'auth_failed';
}

/**
 * Saves credentials an adapter changed mid-call (a rotated token), with a
 * compare-and-set on the blob this context holds. Whatever the save did,
 * this context uses the new credentials from now on.
 */
async function saveContextCredentials(ctx, next, opts = {}) {
  if (!isObject(next)) return false;
  // Some adapters keep the expiry inside the credentials object.
  const tokenExpiresAt = opts.tokenExpiresAt !== undefined ? opts.tokenExpiresAt : next.tokenExpiresAt;
  const sealed = credentials.seal(next);
  const $set = { credentials: sealed };
  if (tokenExpiresAt !== undefined) $set.tokenExpiresAt = validDate(tokenExpiresAt);
  let saved = false;
  try {
    const r = await PublishConnection.updateOne({ _id: ctx.connectionId, credentials: ctx.sealed }, { $set });
    saved = r.modifiedCount > 0;
  } catch (err) {
    console.error(`[publish] saving refreshed credentials failed: ${scrubSecrets(err && err.message)}`);
  }
  ctx.sealed = sealed;
  ctx.credentials = next;
  ctx.connection.credentials = next;
  if (tokenExpiresAt !== undefined) {
    ctx.tokenExpiresAt = validDate(tokenExpiresAt);
    ctx.connection.tokenExpiresAt = ctx.tokenExpiresAt;
  }
  return saved;
}

/**
 * Refresh the token through adapter.refreshCredentials, one refresh per
 * connection and credential at a time. Not forced: only when tokenExpiresAt
 * is within 60 s. Resolves true when the context now holds new credentials.
 */
async function refreshIfNeeded(adapter, ctx, { force = false } = {}) {
  if (typeof adapter.refreshCredentials !== 'function') return false;
  if (!force) {
    const exp = ctx.tokenExpiresAt ? new Date(ctx.tokenExpiresAt).getTime() : null;
    if (!exp || exp - deps.now() > REFRESH_MARGIN_MS) return false;
  }
  const key = `${ctx.connectionId}:${ctx.sealed}`;
  let pending = refreshing.get(key);
  if (!pending) {
    const oldSealed = ctx.sealed;
    pending = (async () => {
      const out = await adapter.refreshCredentials(ctx.connection, ctx);
      if (!out || !isObject(out.credentials)) {
        throw new PublishError(CODES.UNEXPECTED_RESPONSE, undefined, { provider: ctx.provider, retryable: false });
      }
      // The whole credentials object is kept (a rotated refresh token rides in it).
      const sealed = credentials.seal(out.credentials);
      const tokenExpiresAt = validDate(out.tokenExpiresAt);
      const $set = { credentials: sealed, tokenExpiresAt };
      if (Array.isArray(out.scopes) && out.scopes.length) $set.scopes = out.scopes.filter((s) => s != null).map(String).slice(0, 50);
      try {
        // Compare-and-set: a reconnect stored since then is never overwritten.
        await PublishConnection.updateOne({ _id: ctx.connectionId, credentials: oldSealed }, { $set });
      } catch (err) {
        console.error(`[publish] saving the refreshed token failed: ${scrubSecrets(err && err.message)}`);
      }
      return { credentials: out.credentials, tokenExpiresAt, sealed };
    })();
    refreshing.set(key, pending);
    pending.finally(() => { if (refreshing.get(key) === pending) refreshing.delete(key); }).catch(() => {});
  }
  const fresh = await pending;
  ctx.sealed = fresh.sealed;
  ctx.credentials = fresh.credentials;
  ctx.tokenExpiresAt = fresh.tokenExpiresAt;
  ctx.connection.credentials = fresh.credentials;
  ctx.connection.tokenExpiresAt = fresh.tokenExpiresAt;
  return true;
}

/**
 * One adapter call `fn(conn, ctx)` with the refresh and retry rules. A
 * refused credential (after the one forced refresh, when the adapter can
 * refresh) marks needs_reconnect while it is still the stored one.
 */
async function runWithAuth(adapter, ctx, fn) {
  try {
    await refreshIfNeeded(adapter, ctx);
  } catch (err) {
    if (isAuthError(err)) {
      await markNeedsReconnect(ctx.connectionId, ctx.sealed, reasonOf(err));
      throw err;
    }
    // A failed early refresh is not fatal while the token still works.
    const exp = ctx.tokenExpiresAt ? new Date(ctx.tokenExpiresAt).getTime() : 0;
    if (exp <= deps.now()) throw err;
  }
  try {
    return await fn(ctx.connection, ctx);
  } catch (err) {
    if (!isAuthError(err)) throw err;
    if (typeof adapter.refreshCredentials !== 'function') {
      await markNeedsReconnect(ctx.connectionId, ctx.sealed, reasonOf(err));
      throw err;
    }
    ctx.log('auth_retry', 'The site refused the sign-in. Refreshing it once.');
    try {
      await refreshIfNeeded(adapter, ctx, { force: true });
    } catch (refreshErr) {
      if (isAuthError(refreshErr)) await markNeedsReconnect(ctx.connectionId, ctx.sealed, reasonOf(refreshErr));
      throw refreshErr;
    }
  }
  try {
    return await fn(ctx.connection, ctx);
  } catch (err) {
    if (isAuthError(err)) await markNeedsReconnect(ctx.connectionId, ctx.sealed, reasonOf(err));
    throw err;
  }
}

/**
 * The context for adapter calls on `conn` (a lean connection, ideally with
 * +credentials). opts: { adapter, log(step, note), markRemoteWrite() }.
 * Returns ctx = { connectionId, provider, connection, credentials, log,
 * markRemoteWrite, saveCredentials, now, run(fn) } where run(fn) calls
 * fn(connection, ctx) under the refresh / retry / reconnect rules.
 */
async function adapterContext(conn, { adapter, log, markRemoteWrite } = {}) {
  if (!conn || !conn._id) throw notFound();
  const a = adapter || requireAdapter(conn.provider);
  let sealed = conn.credentials;
  if (typeof sealed !== 'string') {
    const row = await PublishConnection.findById(conn._id).select('+credentials').lean();
    if (!row) throw notFound();
    sealed = row.credentials;
  }
  let opened;
  try {
    opened = credentials.open(sealed);
  } catch (err) {
    // An unreadable blob cannot recover by itself; a server key problem is ours.
    if (isAuthError(err)) await markNeedsReconnect(conn._id, sealed, 'unreadable');
    throw err;
  }
  const connection = { ...conn, credentials: opened };
  const ctx = {
    connectionId: String(conn._id),
    provider: conn.provider,
    connection,
    credentials: opened,
    sealed,
    tokenExpiresAt: conn.tokenExpiresAt || null,
    log: (step, note) => {
      try { if (typeof log === 'function') log(String(step), note == null ? null : scrubSecrets(String(note)).slice(0, 300)); } catch { /* never throws */ }
    },
    // The runner marks the write itself right before upsertPost / goLive and
    // stops there when the run lost its job. This copy is for adapters, some
    // of which call it without awaiting: it never rejects (an unhandled
    // rejection would end the process).
    markRemoteWrite: () => Promise.resolve()
      .then(() => (typeof markRemoteWrite === 'function' ? markRemoteWrite() : undefined))
      .catch(() => undefined),
    saveCredentials: (next, opts) => saveContextCredentials(ctx, next, opts),
    now: () => deps.now(),
    run: (fn) => runWithAuth(a, ctx, fn),
  };
  return ctx;
}

// ─── OAuth (Webflow, Shopify, HubSpot, Wix when configured) ───────────────

function redirectUri() {
  return `${appUrl()}/api/publish/oauth/callback`;
}

function oauthAdapter(provider) {
  const adapter = registry.getAdapter(provider);
  let ok = false;
  try {
    ok = !!(adapter && adapter.oauth && typeof adapter.oauth.available === 'function' && adapter.oauth.available() === true);
  } catch {
    ok = false;
  }
  if (!ok) {
    throw new PublishError(CODES.NOT_CONFIGURED, `Signing in with ${displayName(provider) || 'this platform'} is not set up on this server. Choose another way to connect.`);
  }
  return adapter;
}

const SHOP_RE = /^[a-z0-9][a-z0-9-]{0,60}\.myshopify\.com$/;

/** 'My Store', 'my-store', 'https://my-store.myshopify.com/admin' -> 'my-store.myshopify.com' (or null). */
function normalizeShop(input) {
  let s = String(input || '').trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/^https?:\/\//, '').split(/[/?#]/)[0];
  if (!s.includes('.')) s = `${s}.myshopify.com`;
  return SHOP_RE.test(s) ? s : null;
}

const WEBFLOW_SITE_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;

/**
 * GET /connections/oauth/:provider/auth-url?shop=&siteId= -> { authUrl, nonce }
 * shop: Shopify store. siteId: the Webflow site to connect when the sign-in
 * covers several (signed into the state, handed to exchange as query.siteId).
 */
async function beginOAuth({ workspace, actor, provider, shop, siteId }) {
  ensureConfigured();
  const orgId = requireOrg(workspace);
  const adapter = oauthAdapter(provider);
  const extra = {};
  if (provider === 'shopify') {
    const shopDomain = normalizeShop(shop);
    if (!shopDomain) throw new PublishError(CODES.INVALID_SITE_URL, 'Enter the store address that ends in .myshopify.com.');
    extra.shop = shopDomain;
  }
  if (provider === 'webflow' && siteId != null && String(siteId).trim()) {
    const id = String(siteId).trim();
    if (!WEBFLOW_SITE_ID_RE.test(id)) throw new PublishError(CODES.INVALID_CREDENTIALS_FORMAT, 'The Webflow site ID does not look right. Copy it from the site settings.');
    extra.siteId = id;
  }
  const shopDomain = extra.shop || null;
  const { state, nonce } = oauthState.createState({
    orgId,
    workspaceNumber: workspace.workspaceNumber,
    userId: actor.userId,
    provider,
    extra: Object.keys(extra).length ? extra : null,
  });
  const authUrl = adapter.oauth.authUrl({ state, redirectUri: redirectUri(), shop: shopDomain });
  if (typeof authUrl !== 'string' || !/^https?:\/\//i.test(authUrl)) {
    throw new PublishError(CODES.UNEXPECTED_RESPONSE, undefined, { provider, retryable: false });
  }
  return { authUrl, nonce };
}

/** The provider named inside a state, unverified (verifyState checks the signature over it). */
function peekProvider(state) {
  try {
    const head = String(state || '').split('.')[0];
    const payload = JSON.parse(Buffer.from(head, 'base64url').toString('utf8'));
    return registry.isProviderId(payload && payload.provider) ? payload.provider : null;
  } catch {
    return null;
  }
}

/**
 * The state's workspace, after re-checking that this user may still manage
 * Publish there (role, lock, feature flag). Throws PublishError.
 */
async function assertCanStillManage(payload, user) {
  const forbidden = () => new PublishError(CODES.FORBIDDEN, 'You can no longer manage publishing in this workspace.', { status: 403 });
  const workspace = await Workspace.findOne({ workspaceNumber: Number(payload.workspaceNumber) });
  if (!workspace || String(workspace.organizationId || '') !== String(payload.orgId)) throw forbidden();
  if (workspace.locked) throw forbidden();
  // wl-fix D11: a session pinned to an agency's domain never acts in another org.
  const tenantOrgId = user.tenantOrgId || null;
  if (isOutsideTenant(workspace.organizationId, tenantOrgId)) throw forbidden();
  const role = await resolveWorkspaceRole(workspace, user.userId, { tenantOrgId });
  // wl-fix D27: a client-billing lock blocks only the external client role, never the agency's staff.
  if (!role || clientLockBlocks(workspace, role)) throw forbidden();
  if (!(await roleHasPermission(role, 'publish', 'manage'))) throw forbidden();
  const flag = await FeatureFlag.findOne({ key: 'publish' }).select('enabled implemented').lean();
  if (!flag || !flag.enabled || !flag.implemented) throw new PublishError(CODES.NOT_CONFIGURED);
  return workspace;
}

function verifyFlowState(state, { nonce, provider, user }) {
  let payload;
  try {
    payload = oauthState.verifyState(state, { nonce, provider });
  } catch (err) {
    console.warn(`[publish] callback state refused: ${(err && err.reason) || 'invalid'}`);
    throw err;
  }
  if (String(payload.userId) !== String(user.userId)) throw badState('user');
  return payload;
}

/**
 * POST /api/publish/oauth/callback { code, state, shop?, hmacQuery?, provider? }
 * with X-Publish-Nonce. The provider comes from the signed state.
 */
async function completeOAuth({ actor, nonce, body = {} }) {
  const provider = peekProvider(body.state);
  if (!provider || provider === 'wordpress' || (body.provider && body.provider !== provider)) throw badState('provider');
  const payload = verifyFlowState(body.state, { nonce, provider, user: actor });
  return withFlow(payload, async () => {
    const adapter = oauthAdapter(provider);
    ensureConfigured();
    const workspace = await assertCanStillManage(payload, actor);
    const shop = payload.extra && typeof payload.extra.shop === 'string' ? payload.extra.shop : null;
    if (provider === 'shopify' && (!shop || (body.shop && normalizeShop(body.shop) !== shop))) throw badState('shop');
    // Shopify signs the whole callback query (HMAC): it goes to the adapter as
    // it came. Webflow gets the site picked at the start.
    let query = isObject(body.hmacQuery) ? { ...body.hmacQuery } : null;
    if (provider === 'webflow') {
      // Only the signed state picks the site, never a value in the callback URL.
      const siteId = payload.extra && typeof payload.extra.siteId === 'string' ? payload.extra.siteId : null;
      if (query) delete query.siteId;
      if (siteId) query = { ...(query || {}), siteId };
    }
    const verified = normalizeVerified(provider, await adapter.oauth.exchange({
      code: body.code, redirectUri: redirectUri(), shop, query,
    }, bareCtx()));
    const { conn, created } = await storeVerified({
      workspace, userId: actor.userId, provider, method: 'oauth', verified, keyHint: null,
    });
    auditFor(actor, workspace, {
      action: created ? 'publish.connect' : 'publish.reconnect', resourceId: conn._id, meta: { provider, method: 'oauth' },
    });
    return { success: true, provider, workspaceNumber: workspace.workspaceNumber, connectionId: String(conn._id) };
  });
}

/**
 * Runs the rest of a callback once its state is verified. A failure carries
 * err.flow = { provider, workspaceNumber } from the signed state, so the
 * Next route can send the browser back to that workspace.
 */
async function withFlow(payload, fn) {
  try {
    return await fn();
  } catch (err) {
    if (err && typeof err === 'object') {
      const n = payload.workspaceNumber == null ? null : String(payload.workspaceNumber);
      // A number, as on success (the state carries it as text).
      err.flow = { provider: payload.provider, workspaceNumber: n && /^\d{1,15}$/.test(n) ? Number(n) : n };
    }
    throw err;
  }
}

// ─── WordPress "Authorize Application" ────────────────────────────────────

function sameSite(asked, got) {
  const a = hostOf(asked || '').replace(/^www\./, '');
  const b = hostOf(got || '').replace(/^www\./, '');
  return !!a && a === b;
}

/** POST /connections/wordpress/authorize { siteUrl } -> { authorizeUrl, nonce } */
async function beginWordpressAuthorize({ workspace, actor, siteUrl }) {
  ensureConfigured();
  const orgId = requireOrg(workspace);
  const adapter = requireAdapter('wordpress');
  if (!adapter.authorizeApp || typeof adapter.authorizeApp.begin !== 'function') {
    throw new PublishError(CODES.NOT_CONFIGURED, 'Connecting with a WordPress sign-in is not set up on this server. Use an application password.');
  }
  const input = String(siteUrl || '').trim();
  if (!input || input.length > MAX_SITE_INPUT_CHARS || !hostOf(input)) throw new PublishError(CODES.INVALID_SITE_URL);
  // Discovery calls the site on the org's behalf: it counts as a try.
  assertTryAllowed(orgId);
  const { state, nonce } = oauthState.createState({
    orgId, workspaceNumber: workspace.workspaceNumber, userId: actor.userId, provider: 'wordpress', extra: { siteUrl: input },
  });
  const successUrl = `${appUrl()}/api/publish/wordpress/callback?state=${encodeURIComponent(state)}`;
  const rejectUrl = `${successUrl}&rejected=1`;
  const appName = await wordpressAppName(orgId);
  const out = await adapter.authorizeApp.begin({ siteUrl: input, appName, appId: WP_APP_ID, successUrl, rejectUrl }, bareCtx());
  if (!out || typeof out.authorizeUrl !== 'string' || !/^https?:\/\//i.test(out.authorizeUrl)) {
    throw new PublishError(CODES.UNEXPECTED_RESPONSE, undefined, { provider: 'wordpress', retryable: false });
  }
  return { authorizeUrl: out.authorizeUrl, nonce };
}

/**
 * POST /api/publish/wordpress/callback { state, siteUrl, userLogin, password }
 * with X-Publish-Nonce. The password is checked with adapter.verify before
 * it is stored, and never logged.
 */
async function completeWordpressAuthorize({ actor, nonce, body = {} }) {
  // A rejection never gets here: the Next route answers it itself, and the
  // body schema (wordpressCallbackSchema) needs the password.
  const payload = verifyFlowState(body.state, { nonce, provider: 'wordpress', user: actor });
  return withFlow(payload, async () => {
    ensureConfigured();
    const adapter = requireAdapter('wordpress');
    const workspace = await assertCanStillManage(payload, actor);
    const asked = payload.extra && typeof payload.extra.siteUrl === 'string' ? payload.extra.siteUrl : '';
    const siteUrl = String(body.siteUrl || '').trim();
    // WordPress names its own address; it must be the site the person started with.
    if (!siteUrl || !sameSite(asked, siteUrl)) throw badState('site');
    const fields = { siteUrl, username: String(body.userLogin || '').trim(), password: String(body.password || '') };
    if (!fields.username || !fields.password) throw new PublishError(CODES.INVALID_CREDENTIALS_FORMAT);
    const verified = normalizeVerified('wordpress', await adapter.verify({ method: 'authorize_app', fields }, bareCtx()));
    const { conn, created } = await storeVerified({
      workspace, userId: actor.userId, provider: 'wordpress', method: 'authorize_app', verified, keyHint: credentials.hint(fields.password),
    });
    auditFor(actor, workspace, {
      action: created ? 'publish.connect' : 'publish.reconnect', resourceId: conn._id, meta: { provider: 'wordpress', method: 'authorize_app' },
    });
    return { success: true, provider: 'wordpress', workspaceNumber: workspace.workspaceNumber, connectionId: String(conn._id) };
  });
}

// ─── workspace moves ──────────────────────────────────────────────────────

/**
 * A workspace moved to another organization: its Publish rows follow it
 * (connections, records, jobs), so the org purge, audits and the monitor's
 * per-org counts see the right owner. Resolves the modified counts.
 */
async function moveWorkspaceRows(workspaceId, organizationId) {
  const filter = { workspaceId };
  const $set = { organizationId };
  const [connections, records, jobs] = await Promise.all([
    PublishConnection.updateMany(filter, { $set }),
    PublishRecord.updateMany(filter, { $set }),
    PublishJob.updateMany(filter, { $set }),
  ]);
  return { connections: connections.modifiedCount || 0, records: records.modifiedCount || 0, jobs: jobs.modifiedCount || 0 };
}

// ─── test seams ───────────────────────────────────────────────────────────

function __setTestDeps(overrides = {}) { deps = { ...deps, ...overrides }; }
function __reset() {
  deps = { ...defaultDeps };
  tries.clear();
  siteCalls.clear();
  destinationsCache.clear();
  refreshing.clear();
}

module.exports = {
  MAX_CONNECTIONS_PER_WORKSPACE,
  WP_APP_NAME,
  WP_APP_NAME_NEUTRAL,
  WP_APP_ID,
  wordpressAppName,
  listConnections,
  connectionView,
  getConnection,
  loadConnection,
  createConnection,
  replaceCredentials,
  updateConnection,
  deleteConnection,
  testConnection,
  getDestinations,
  assertSiteCallAllowed,
  adapterContext,
  markNeedsReconnect,
  beginOAuth,
  completeOAuth,
  _assertCanStillManage: assertCanStillManage, // tests
  beginWordpressAuthorize,
  completeWordpressAuthorize,
  normalizeShop,
  redirectUri,
  moveWorkspaceRows,
  __setTestDeps,
  __reset,
  _tries: tries,
  _destinationsCache: destinationsCache,
};
