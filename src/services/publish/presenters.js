/**
 * Publish views (pub/SPEC.md section 5): the only shapes the Publish routes
 * send to a browser.
 *
 * Every view is built field by field from an allowlist, so a secret can
 * never ride along: connection credentials, tokens, provider account ids
 * and adapter-only settings are simply not copied. keyHint (the last 4
 * characters of a pasted secret) is shown to managers only.
 */

const { providerName } = require('./providers');

const SETTING_KEYS = [
  'defaultMode', 'defaultCategoryIds', 'defaultTagIds', 'defaultAuthorId',
  'featuredFromFirstImage', 'uploadImages', 'restRoot', 'collectionId', 'fieldMap', 'blogId', 'memberId',
];
const CAPABILITY_KEYS = ['categories', 'tags', 'authors', 'featuredImage', 'seo', 'bodyImages', 'embeds'];

const id = (v) => (v == null ? null : String(v));
const str = (v) => (typeof v === 'string' && v ? v : null);
const date = (v) => (v ? new Date(v) : null);
const strList = (v) => (Array.isArray(v) ? v.filter((x) => x != null).map(String) : []);

function plain(doc) {
  if (!doc) return null;
  return typeof doc.toObject === 'function' ? doc.toObject({ depopulate: true }) : doc;
}

/** An adapter's authMethods[].available() that throws counts as unavailable. */
function isAvailable(method) {
  try {
    return typeof method.available === 'function' ? method.available() === true : method.available !== false;
  } catch {
    return false;
  }
}

/**
 * The customer banner for a provider's PublishProviderStatus row, as
 * monitorService.incidentFor(provider) answers it, from a row the caller
 * already loaded (one query for every provider). The monitor's own rule
 * (monitor/statusPages.bannerFor): only minor, major and critical are an
 * incident, and a status read older than 30 minutes shows nothing, so a
 * cleared incident never stays up. Loaded lazily: a broken monitor module
 * shows no banner instead of taking the Publish pages down.
 */
function incidentOf(status) {
  try {
    // eslint-disable-next-line global-require
    const banner = require('./monitor/statusPages').bannerFor(status && status.statusPage, Date.now());
    if (!banner || typeof banner.indicator !== 'string') return null;
    return { indicator: banner.indicator, description: str(banner.description) || '' };
  } catch {
    return null;
  }
}

/**
 * ProviderView. `status` is the provider's PublishProviderStatus row (or
 * null), used only for the incident banner.
 */
function providerView(adapter, status = null) {
  const methods = Array.isArray(adapter.authMethods) ? adapter.authMethods : [];
  const caps = adapter.capabilities || {};
  const capabilities = {};
  for (const key of CAPABILITY_KEYS) capabilities[key] = caps[key] === undefined ? null : caps[key];
  return {
    id: adapter.id,
    name: adapter.name || providerName(adapter.id),
    authMethods: methods.map((m) => ({
      id: m.id,
      label: str(m.label) || m.id,
      kind: m.kind,
      available: isAvailable(m),
      fields: (Array.isArray(m.fields) ? m.fields : []).map((f) => ({
        name: f.name,
        label: str(f.label) || f.name,
        secret: f.secret === true,
      })),
    })),
    capabilities,
    docsUrl: (adapter.meta && str(adapter.meta.docsUrl)) || null,
    incident: incidentOf(status),
  };
}

function settingsView(settings) {
  const s = settings || {};
  const out = {};
  for (const key of SETTING_KEYS) {
    const v = s[key];
    if (key === 'defaultCategoryIds' || key === 'defaultTagIds') out[key] = strList(v);
    else if (key === 'fieldMap') out[key] = v && typeof v === 'object' && !Array.isArray(v) ? { ...v } : {};
    else if (key === 'featuredFromFirstImage' || key === 'uploadImages') out[key] = v !== false;
    else if (key === 'defaultMode') out[key] = v === 'publish' ? 'publish' : 'draft';
    else out[key] = v == null || v === '' ? null : String(v);
  }
  return out;
}

/**
 * ConnectionView. opts: { canManage (keyHint), counts: { published, drafts, failed } }.
 */
function connectionView(conn, { canManage = false, counts = null } = {}) {
  const c = plain(conn);
  if (!c) return null;
  const health = c.health || {};
  const detected = c.detected || {};
  return {
    id: id(c._id),
    provider: c.provider,
    name: c.name || providerName(c.provider),
    siteUrl: str(c.siteUrl),
    authMethod: str(c.authMethod),
    status: c.status || 'connected',
    statusReason: str(c.statusReason),
    keyHint: canManage ? str(c.keyHint) : null,
    account: { label: (c.account && str(c.account.label)) || null },
    settings: settingsView(c.settings),
    editorsCanPublish: c.editorsCanPublish === true,
    health: {
      status: health.status || 'unknown',
      checkedAt: date(health.checkedAt),
      lastOkAt: date(health.lastOkAt),
      code: str(health.code),
      message: str(health.message),
    },
    detected: {
      platformVersion: str(detected.platformVersion),
      seoPlugin: str(detected.seoPlugin),
      apiVersion: str(detected.apiVersion),
    },
    connectedAt: date(c.connectedAt),
    lastPublishedAt: date(c.lastPublishedAt),
    counts: {
      published: (counts && counts.published) || 0,
      drafts: (counts && counts.drafts) || 0,
      failed: (counts && counts.failed) || 0,
    },
  };
}

/** JobView. opts: { contentTitle }. */
function jobView(job, { contentTitle = null } = {}) {
  const j = plain(job);
  if (!j) return null;
  const r = j.result || {};
  const hasResult = !!(r.remoteId || r.url || r.editUrl || r.remoteStatus);
  const e = j.error || {};
  return {
    id: id(j._id),
    contentNumber: j.contentNumber == null ? null : j.contentNumber,
    contentTitle: contentTitle == null ? null : String(contentTitle),
    connectionId: id(j.connectionId),
    provider: j.provider || null,
    action: j.action || 'publish',
    mode: j.mode || 'draft',
    state: j.state,
    phase: str(j.phase),
    runAt: date(j.runAt),
    scheduledAt: date(j.scheduledAt),
    attempts: j.attempts || 0,
    createdAt: date(j.createdAt),
    startedAt: date(j.startedAt),
    finishedAt: date(j.finishedAt),
    result: hasResult
      ? {
        remoteId: str(r.remoteId),
        url: str(r.url),
        editUrl: str(r.editUrl),
        remoteStatus: str(r.remoteStatus),
        warnings: strList(r.warnings),
      }
      : null,
    error: e.code ? { code: e.code, message: str(e.message), retryable: e.retryable === true } : null,
  };
}

/**
 * RecordView. opts: { contentTitle, contentRevision (the article's current
 * revision, for changedSinceSent), connectionName, activeJob (a JobView or
 * a job doc) }.
 */
function recordView(record, { contentTitle = null, contentRevision = null, connectionName = null, activeJob = null } = {}) {
  const r = plain(record);
  if (!r) return null;
  const lastError = r.lastError && r.lastError.code
    ? { code: r.lastError.code, message: str(r.lastError.message), at: date(r.lastError.at) }
    : null;
  const sentRevision = Number.isFinite(r.contentRevision) ? r.contentRevision : null;
  const nowRevision = Number.isFinite(contentRevision) ? contentRevision : null;
  let job = null;
  if (activeJob) job = activeJob.state && activeJob.id ? activeJob : jobView(activeJob, { contentTitle });
  return {
    id: id(r._id),
    contentNumber: r.contentNumber == null ? null : r.contentNumber,
    contentTitle: contentTitle == null ? null : String(contentTitle),
    connectionId: id(r.connectionId),
    connectionName: connectionName == null ? null : String(connectionName),
    provider: r.provider || null,
    remoteId: str(r.remoteId),
    remoteStatus: r.remoteStatus || 'unknown',
    url: str(r.url),
    editUrl: str(r.editUrl),
    // What the last send set on the post (null = not known): the dialog
    // starts from these, so an update does not change what nobody changed.
    slug: str(r.slug),
    categoryIds: Array.isArray(r.categoryIds) ? strList(r.categoryIds) : null,
    tagIds: Array.isArray(r.tagIds) ? strList(r.tagIds) : null,
    authorId: r.authorId == null || r.authorId === '' ? null : String(r.authorId),
    scheduledAt: date(r.scheduledAt),
    firstPublishedAt: date(r.firstPublishedAt),
    lastPublishedAt: date(r.lastPublishedAt),
    lastSentAt: date(r.lastSentAt),
    // The article was saved again after this site last got it.
    changedSinceSent: sentRevision != null && nowRevision != null && nowRevision > sentRevision,
    trackUrl: r.trackUrl !== false,
    lastError,
    activeJob: job,
    // The latest job of this article and site (a failed one is retried through it).
    lastJobId: id(r.lastJobId),
    warnings: strList(r.warnings),
    connectionDeleted: r.connectionDeleted === true,
  };
}

module.exports = {
  providerView,
  connectionView,
  recordView,
  jobView,
  settingsView,
  incidentOf,
  SETTING_KEYS,
};
