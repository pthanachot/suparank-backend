/**
 * Publishing articles to connected sites (pub/SPEC.md D8 to D14, sections 4
 * and 5).
 *
 * enqueueJob() checks everything a person can fix before a job exists (the
 * article, the connection, live permission, the schedule window, the
 * workspace's hourly limit, one active job per article and site), stores a
 * queued PublishJob and kicks the queue. runJob() is what the queue runs:
 *
 *   send       render the SAVED article (render.renderForCms), resolve its
 *              images (images.makeImageResolvers), create or update the
 *              remote post (adapter.upsertPost), store the PublishRecord,
 *              and for a live publish record the live URL (recordLive).
 *   send_draft (schedule) the same as a draft now, so the client can preview
 *              it and errors show early; then the queue requeues the job
 *              with phase go_live and runAt = scheduledAt.
 *   go_live    adapter.goLive on the remote draft, then recordLive.
 *
 * remoteWriteStarted is set (fenced on the run id) right before the first
 * call that can write to the site, so a run that stops after it is never
 * repeated blindly; a retry of a job that may have written looks the post
 * up first (findExisting, by remoteId or slug). A live post found by slug
 * only may be the client's own and is never overwritten. An editor's draft
 * send never changes a post that is live (D5), whatever the record said.
 *
 * recordLive() is the one place a live publish writes back (D9, D10):
 * the record, the article's publishedUrl / publishedAt / platform / status
 * as a non-body update (revision does not move), IndexNow, a day-0 outcome
 * snapshot, the audit row and, for background jobs, a notification.
 *
 * Test seams: __setTestDeps({ now, render, images, indexNow, outcome, kick }).
 */

const mongoose = require('mongoose');
const Content = require('../../models/Content');
const Workspace = require('../../models/Workspace');
const GscConnection = require('../../models/GscConnection');
const PublishConnection = require('../../models/PublishConnection');
const PublishRecord = require('../../models/PublishRecord');
const PublishJob = require('../../models/PublishJob');
const auditService = require('../auditService');
const notificationService = require('../notificationService');
const { normalizePublishedUrl } = require('../urlNormalize');
const { can } = require('../../middleware/permissions.policy');
const { resolveWorkspaceRole } = require('../../middleware/permissions');
const registry = require('./providers');
const presenters = require('./presenters');
const connectionService = require('./connectionService');
const { PublishError, CODES, isPublishError, scrubSecrets, displayName } = require('./errors');

const MIN_SCHEDULE_LEAD_MS = 2 * 60 * 1000;
const MAX_SCHEDULE_AHEAD_MS = 365 * 24 * 60 * 60 * 1000;
const HOURLY_JOB_LIMIT = 30;
const HOUR_MS = 60 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const SIDE_EFFECT_TIMEOUT_MS = 10 * 1000;
const RECORDS_PAGE_MAX = 100;
const JOBS_PAGE_SIZE = 20;
const MAX_LIST_ITEMS = 50;
const ENQUEUE_CONTENT_FIELDS = '_id contentNumber title status locked blocks revision';
// What a run reads: the saved body and the SEO fields (never versions or comments).
const RUN_CONTENT_FIELDS = 'workspaceId contentNumber title metaTitle slug description blocks targetKeywords language status locked revision';
const SNAPSHOT_FIELDS = 'score targetKeywords trackedPrompts trackedTrackerId workspaceId publishedUrl targetPageUrl';
const RESTORABLE_STATUSES = ['draft', 'optimizing', 'done', 'published'];
const REMOTE_STATUSES = ['draft', 'scheduled', 'published', 'unknown'];
const TEXT_BLOCKS = new Set(['h2', 'h3', 'h4', 'h5', 'h6', 'p', 'li', 'ol', 'quote']);
const MAX_SLUG_CHARS = 200;
// A provider's clock may run a little behind ours: posts found after an
// interrupted create may be this much older than the first attempt.
const CREATED_AFTER_SLACK_MS = 60 * 1000;
const LIVE_POST_NEEDS_PERMISSION = 'This article is live on this site. Ask an owner or admin to update it.';
// A later send looks for the same post again (the earlier send may have
// made it), so the way out is to unlink the article first.
const LIVE_SLUG_TAKEN = 'A live post with this address is already on the site. We did not change it. If that post is not this article, unlink this article in Published, then send it again.';
const POST_GONE_SENT_AGAIN = 'The earlier post was not found on the site. A new post was created.';
// Steps the adapters log (ctx.log) that the dialog can show as progress.
const ADAPTER_STEP_PHASE = Object.freeze({
  images: 'images',
  create: 'send',
  update: 'send',
  create_post: 'send',
  update_post: 'send',
  update_draft: 'send',
  'shopify.create': 'send',
  'shopify.update': 'send',
  seo: 'seo',
  publish: 'publish',
});

const defaultDeps = {
  now: () => Date.now(),
  render: () => require('./render'),
  images: () => require('./images'),
  indexNow: () => require('../indexNowService'),
  outcome: () => require('../outcomeService'),
  kick: () => require('./jobQueue').kick(),
};
let deps = { ...defaultDeps };

// ─── small helpers ────────────────────────────────────────────────────────

const contentNotFound = () => new PublishError(CODES.NOT_FOUND, 'This article was not found.');
const connectionNotFound = () => new PublishError(CODES.NOT_FOUND, 'This connection was not found.');
const jobNotFound = () => new PublishError(CODES.NOT_FOUND, 'This publish job was not found.');
const recordNotFound = () => new PublishError(CODES.NOT_FOUND, 'This item was not found.');
// The downgrade lock (Content.locked). A done article is NOT locked here:
// it can be published and keeps its status (D10).
const contentLocked = () => new PublishError(CODES.CONTENT_LOCKED, 'This article is locked. Upgrade your plan to unlock it.');

function isObjectId(v) {
  return v != null && mongoose.Types.ObjectId.isValid(String(v));
}

function uniqIds(list) {
  const out = new Map();
  for (const id of list) if (id) out.set(String(id), id);
  return [...out.values()];
}

function clampInt(v, fallback, min, max) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function plainText(html) {
  return String(html == null ? '' : html).replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ').trim();
}

function shortTitle(title) {
  const t = String(title || 'Untitled').trim() || 'Untitled';
  return t.length > 80 ? `${t.slice(0, 79)}…` : t;
}

/** A block that puts something in the post body (an h1 is the CMS title, so it does not count). */
function blockHasContent(b) {
  if (!b || typeof b !== 'object') return false;
  switch (b.type) {
    case 'h1': case 'toc': case 'divider':
      return false;
    case 'img':
      return typeof b.src === 'string' && b.src.trim() !== '';
    case 'faq':
      return Array.isArray(b.faqItems) && b.faqItems.some((i) => i && (plainText(i.question) || plainText(i.answer)));
    case 'table': {
      const t = b.tableData || {};
      return (t.headers || []).some((h) => plainText(h)) || (t.rows || []).some((r) => (r || []).some((c) => plainText(c)));
    }
    case 'code':
      return !!(b.codeData && String(b.codeData.code || '').trim());
    case 'cta':
      return !!(plainText(b.text) || (b.ctaData && (plainText(b.ctaData.buttonText) || plainText(b.ctaData.description))));
    case 'toggle':
      return !!(plainText(b.text) || (b.toggleData && (plainText(b.toggleData.summary) || plainText(b.toggleData.content))));
    case 'embed':
      return !!(b.embedData && String(b.embedData.url || '').trim());
    default:
      return TEXT_BLOCKS.has(b.type) ? !!plainText(b.text) : !!plainText(b.text);
  }
}

function hasBody(blocks) {
  return Array.isArray(blocks) && blocks.some(blockHasContent);
}

/** Owner and admin always; an editor only where the connection allows it (D5). */
function canPublishLive(role, conn) {
  try {
    return can(role, 'publishing.publish', { optIn: !!(conn && conn.editorsCanPublish === true) });
  } catch {
    return false;
  }
}

/**
 * Whether the person behind a job may still publish live on `conn` now: their
 * current role in the workspace (null once they left it) and the current
 * editorsCanPublish (D5). A job without a requester has nobody to re-check.
 */
async function requesterCanPublishLive(job, conn) {
  if (!job.requestedBy) return true;
  const workspace = await Workspace.findById(job.workspaceId).select('organizationId userId members').lean();
  if (!workspace) return false;
  let role = null;
  try {
    role = await resolveWorkspaceRole(workspace, job.requestedBy);
  } catch {
    role = null;
  }
  return canPublishLive(role, conn);
}

/** A background job: nobody is watching it run, so its outcome is notified. */
function isBackground(job) {
  return job.interactive !== true || job.phase === 'go_live' || (job.attempts || 0) > 1;
}

function parseDate(v) {
  if (v == null || v === '') return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

function idList(value, fallback) {
  const src = Array.isArray(value) ? value : (Array.isArray(fallback) ? fallback : []);
  return [...new Set(src.map((x) => String(x == null ? '' : x).trim()).filter(Boolean))].slice(0, MAX_LIST_ITEMS);
}

function optionalString(v, max = 200) {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;
}

/**
 * The slug of a new post nobody chose a slug for: the title, with the
 * editor's slug rule (letters of every script, Latin accents folded). Every
 * new post gets one, so a retry can find the post again and HubSpot (which
 * needs a slug to publish) never refuses it.
 */
function defaultSlug(title) {
  try {
    // eslint-disable-next-line global-require
    const slug = require('./render').slugify(String(title || ''), true);
    return slug.slice(0, MAX_SLUG_CHARS).replace(/-+$/, '');
  } catch {
    return '';
  }
}

/**
 * When the first attempt of this send started: `earlier` is the job this
 * send repeats (a retry, or an interrupted first send), whose own first
 * attempt is kept; else now.
 */
function firstAttemptAt(earlier, now) {
  const from = earlier && earlier.options && earlier.options.firstAttemptAt
    ? Date.parse(earlier.options.firstAttemptAt)
    : (earlier && earlier.createdAt ? new Date(earlier.createdAt).getTime() : NaN);
  return new Date(Number.isFinite(from) ? from : now).toISOString();
}

/**
 * A job any attempt of which may have written to the site: a retry of it
 * looks the post up first. A job that never wrote does not: a lookup by
 * slug can match a post the client wrote (D14).
 */
function mayHaveWritten(job) {
  return !!(job && (
    job.remoteWriteStarted === true
    || (job.options && job.options.lookupFirst === true)
    || (job.error && job.error.code === CODES.INTERRUPTED)
  ));
}

/** A post found after an interrupted create must be at least this new (Wix findExisting). */
function createdAfterOf(job) {
  const raw = (job.options && job.options.firstAttemptAt) || job.createdAt;
  const t = raw ? new Date(raw).getTime() : NaN;
  return Number.isFinite(t) ? new Date(t - CREATED_AFTER_SLACK_MS) : null;
}

/**
 * ...and at most this old: when the last attempt that may have written
 * ended (options.wroteUntil, set by the queue and passed on to a retry or a
 * repeat send), plus the same slack. A post made later is not from this
 * send, so adapters do not vouch for it and a live one is never taken over.
 * Null when not known.
 */
function createdBeforeOf(job) {
  const raw = job.options && job.options.wroteUntil;
  const t = raw ? new Date(raw).getTime() : NaN;
  return Number.isFinite(t) ? new Date(t + CREATED_AFTER_SLACK_MS) : null;
}

// What a repeat send takes from the send it repeats (D14): when that send's
// last write ended, and the address and title its create sent (the article
// may have changed since), so the lookup finds exactly that post.
const INHERITED_OPTIONS = ['wroteUntil', 'sentSlug', 'sentTitle'];

/**
 * The job options of SPEC section 5. A new post gets the connection's
 * default categories, tags and author when the job did not send them. An
 * `update` (the record already has a remote post) does not: they stay null,
 * so the live post keeps what nobody changed. A list the job sent is used
 * as it is.
 */
function resolveOptions(input = {}, conn = {}, { update = false } = {}) {
  const s = conn.settings || {};
  const slug = optionalString(input.slug);
  const list = (value, fallback) => (Array.isArray(value) || !update ? idList(value, fallback) : null);
  return {
    slug: slug ? slug.replace(/\s+/g, '-') : null,
    categoryIds: list(input.categoryIds, s.defaultCategoryIds),
    tagIds: list(input.tagIds, s.defaultTagIds),
    tagNames: idList(input.tagNames, []).map((t) => t.slice(0, 100)),
    authorId: optionalString(input.authorId) || (update ? null : optionalString(s.defaultAuthorId)),
    blogId: optionalString(input.blogId) || optionalString(s.blogId),
    featuredFromFirstImage: typeof input.featuredFromFirstImage === 'boolean' ? input.featuredFromFirstImage : s.featuredFromFirstImage !== false,
    trackUrl: input.trackUrl !== false,
  };
}

function inProgress(active) {
  if (active && active.mode === 'schedule' && active.phase === 'go_live') {
    return new PublishError(CODES.IN_PROGRESS, 'This article is scheduled for this site. Cancel the schedule to send it again.');
  }
  return new PublishError(CODES.IN_PROGRESS);
}

function actorAudit(actor, workspace, { action, resourceId, meta }) {
  auditService.record({
    organizationId: workspace.organizationId,
    workspaceId: workspace._id,
    userId: (actor && actor.userId) || null,
    actorEmail: (actor && actor.email) || '',
    action,
    resource: 'content',
    resourceId,
    meta,
    ip: (actor && actor.ip) || null,
    impersonatedBy: (actor && actor.impersonatedBy) || null,
  });
}

async function workspaceNumberOf(workspaceId) {
  const ws = await Workspace.findById(workspaceId).select('workspaceNumber').lean();
  return ws ? ws.workspaceNumber : null;
}

/** Waits for `fn` at most `ms`: a slow side effect never holds a job up for long. */
function bounded(fn, ms = SIDE_EFFECT_TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([Promise.resolve().then(fn), timeout]).finally(() => clearTimeout(timer));
}

// ─── enqueue ──────────────────────────────────────────────────────────────

async function assertUnderHourlyLimit(workspaceId, now) {
  const since = new Date(now - HOUR_MS);
  const n = await PublishJob.countDocuments({ workspaceId, createdAt: { $gte: since } });
  if (n < HOURLY_JOB_LIMIT) return;
  const oldest = await PublishJob.find({ workspaceId, createdAt: { $gte: since } }).sort({ createdAt: 1 }).limit(1).select('createdAt').lean();
  const retryAfter = oldest.length
    ? Math.max(1, Math.ceil((new Date(oldest[0].createdAt).getTime() + HOUR_MS - now) / 1000))
    : 3600;
  throw new PublishError(CODES.LIMIT, undefined, { retryAfter });
}

/**
 * The article status a canceled schedule gives back (D10). Never
 * 'scheduled': when another site's schedule already made the article
 * scheduled, that schedule knows the status from before it.
 */
async function statusBeforeSchedule(content, retryOf) {
  const kept = retryOf && retryOf.previousContentStatus;
  if (kept && kept !== 'scheduled') return kept;
  if (content.status !== 'scheduled') return content.status || null;
  const other = await PublishJob.findOne({
    contentId: content._id, mode: 'schedule', active: true, previousContentStatus: { $nin: [null, 'scheduled'] },
  }).sort({ createdAt: 1 }).select('previousContentStatus').lean();
  return other ? other.previousContentStatus : null;
}

/**
 * POST /jobs. input: { contentNumber, connectionId, mode, scheduledAt?, options? }.
 * `role` is the caller's workspace role; `retryOf` a failed job being retried.
 * Resolves the stored job (lean).
 */
async function enqueueJob({ workspace, actor, role, input = {}, retryOf = null }) {
  const now = deps.now();
  const content = await Content.findByNumber(workspace._id, input.contentNumber, ENQUEUE_CONTENT_FIELDS);
  if (!content) throw contentNotFound();
  if (content.locked) throw contentLocked();
  if (!hasBody(content.blocks)) throw new PublishError(CODES.CONTENT_EMPTY);
  if (!isObjectId(input.connectionId)) throw connectionNotFound();
  const conn = await PublishConnection.findOne({ _id: input.connectionId, workspaceId: workspace._id }).lean();
  if (!conn) throw connectionNotFound();
  if (conn.status === 'needs_reconnect') throw new PublishError(CODES.NOT_CONNECTED);

  const mode = input.mode;
  if (!['draft', 'publish', 'schedule'].includes(mode)) throw new PublishError(CODES.BAD_STATE, 'Choose draft, publish now or schedule.');
  const record = await PublishRecord.findOne({ contentId: content._id, connectionId: conn._id }).lean();
  const liveRecord = !!(record && record.remoteStatus === 'published');
  // A draft-mode send to a live post changes live content (it stays live), so
  // it needs live permission too.
  if ((mode !== 'draft' || liveRecord) && !canPublishLive(role, conn)) {
    throw new PublishError(CODES.LIVE_NOT_ALLOWED, liveRecord && mode === 'draft'
      ? 'This article is live on this site. Ask an owner or admin to update it.'
      : undefined);
  }
  let scheduledAt = null;
  if (mode === 'schedule') {
    if (liveRecord) throw new PublishError(CODES.SCHEDULE_INVALID, 'This article is already live on this site.');
    scheduledAt = parseDate(input.scheduledAt);
    const at = scheduledAt ? scheduledAt.getTime() : NaN;
    if (!Number.isFinite(at) || at < now + MIN_SCHEDULE_LEAD_MS || at > now + MAX_SCHEDULE_AHEAD_MS) {
      throw new PublishError(CODES.SCHEDULE_INVALID, 'Pick a time at least 2 minutes from now and within one year.');
    }
  }
  await assertUnderHourlyLimit(workspace._id, now);
  const active = await PublishJob.findOne({ contentId: content._id, connectionId: conn._id, active: true }).select('_id mode phase').lean();
  if (active) throw inProgress(active);

  const options = resolveOptions(input.options || {}, conn, { update: !!(record && record.remoteId) });
  // The earlier send this one may repeat: the job being retried, or the last
  // job of a first send that stopped after it may have written the post (the
  // person sends again from the dialog instead of Retry).
  let earlier = null;
  if (retryOf) {
    // Look the post up first only when an earlier attempt may have written
    // it: a lookup by slug can match a post of the client (D14).
    if (mayHaveWritten(retryOf)) options.lookupFirst = true;
    options.retryOf = String(retryOf._id);
    earlier = retryOf;
  } else if (record && !record.remoteId && record.lastJobId) {
    const last = await PublishJob.findOne({ _id: record.lastJobId, workspaceId: workspace._id })
      .select('remoteWriteStarted options error createdAt').lean();
    if (mayHaveWritten(last)) {
      options.lookupFirst = true;
      earlier = last;
    }
  }
  // Whether this person may change live content on this site. The run checks
  // it again when the post turns out to be live in the CMS (D5).
  options.liveAllowed = canPublishLive(role, conn);
  // Posts found after an interrupted create must be newer than this (D14):
  // the first attempt of the earlier send, so its post is found again.
  options.firstAttemptAt = firstAttemptAt(earlier, now);
  if (earlier && options.lookupFirst) {
    for (const k of INHERITED_OPTIONS) {
      const v = earlier.options && earlier.options[k];
      if (typeof v === 'string' && v) options[k] = v;
    }
  }
  const previous = await statusBeforeSchedule(content, retryOf);
  let job;
  try {
    job = await PublishJob.create({
      organizationId: conn.organizationId,
      workspaceId: workspace._id,
      contentId: content._id,
      contentNumber: content.contentNumber,
      connectionId: conn._id,
      recordId: record ? record._id : null,
      provider: conn.provider,
      action: 'publish',
      mode,
      options,
      state: 'queued',
      phase: mode === 'schedule' ? 'send_draft' : 'send',
      runAt: new Date(now),
      scheduledAt,
      attempts: 0,
      maxAttempts: MAX_ATTEMPTS,
      previousContentStatus: previous || null,
      requestedBy: (actor && actor.userId) || null,
      interactive: true,
    });
  } catch (err) {
    // The partial unique index: one queued or running job per article and site.
    if (err && err.code === 11000) throw inProgress();
    throw err;
  }
  actorAudit(actor, workspace, {
    action: retryOf ? 'publish.retry' : 'publish.send',
    resourceId: content._id,
    meta: { provider: conn.provider, connectionId: String(conn._id), mode, scheduledAt, jobId: String(job._id) },
  });
  try { deps.kick(); } catch { /* the per-minute tick picks it up */ }
  return job.toObject();
}

// ─── running a job ────────────────────────────────────────────────────────

/**
 * Categories, tags and author for one upsert. The job's lists are sent as
 * they are. A job made for an update left what it did not send null (the
 * post keeps it); when that post was gone and is `creating` again, the
 * connection's defaults apply like for any new post. An empty list on an
 * update clears nothing (SPEC section 5, every adapter leaves the post's
 * terms), so it counts as not sent. Resolves { categoryIds, tagIds,
 * authorId }, each null when not sent.
 */
function taxonomyFor(opts, settings, creating) {
  const list = (value, fallback) => {
    if (Array.isArray(value)) return creating || value.length ? value : null;
    return creating ? idList(undefined, fallback) : null;
  };
  return {
    categoryIds: list(opts.categoryIds, settings.defaultCategoryIds),
    tagIds: list(opts.tagIds, settings.defaultTagIds),
    authorId: optionalString(opts.authorId) || (creating ? optionalString(settings.defaultAuthorId) : null),
  };
}

/**
 * Sets what differs between a create and an update on `payload` (sendPhase,
 * right before each upsert). An update sends only a slug the person typed
 * for this send (`chosenSlug`), so a live address never changes by
 * accident; a new post always gets one (`newSlug`). Resolves the
 * categories, tags and author it sent (taxonomyFor).
 */
function applyUpsertFields(payload, { opts, settings, creating, chosenSlug, newSlug }) {
  const sent = taxonomyFor(opts, settings, creating);
  payload.slug = creating ? newSlug : chosenSlug;
  payload.categories = sent.categoryIds || [];
  payload.tags = [...(sent.tagIds || []), ...(opts.tagNames || []).map((name) => ({ name }))];
  payload.authorId = sent.authorId || null;
  // Wix: the author is a site member. This send's author pick wins; a new
  // post falls back to the site default, an update keeps the post's member.
  payload.options.memberId = sent.authorId || (creating ? settings.memberId || null : null);
  return sent;
}

/**
 * payload of SPEC section 4 from the saved article (D11-D13). Returns
 * { payload, warnings, chosenSlug, newSlug }: chosenSlug is the slug a person
 * typed for this send (the job option; never the article's, so an update
 * keeps the live address), newSlug the one a new post gets (chosenSlug, else
 * the article's slug, else one from the title). sendPhase sets the slug,
 * categories, tags and author per upsert (applyUpsertFields).
 */
function buildPayload({ job, content, conn, adapter, record }) {
  const opts = job.options || {};
  const settings = conn.settings || {};
  const rendered = deps.render().renderForCms(content, {
    provider: conn.provider,
    // resolveOptions filled it from settings.featuredFromFirstImage when the job did not say.
    featuredFromFirstImage: opts.featuredFromFirstImage !== false,
    allowEmbeds: !!(adapter.capabilities && adapter.capabilities.embeds === true),
  }) || {};
  const html = typeof rendered.html === 'string' ? rendered.html : '';
  const bodyImages = Array.isArray(rendered.images) ? rendered.images : [];
  const featured = rendered.featuredImage || null;
  // Every block was left out (only an H1, a TOC, unsafe embeds...): nothing to send.
  if (!plainText(html) && !/<(img|iframe)\b/i.test(html) && !featured) {
    throw new PublishError(CODES.CONTENT_EMPTY);
  }
  // One resolver set, featured first, so one src downloads once.
  const resolvers = deps.images().makeImageResolvers(featured ? [featured, ...bodyImages] : bodyImages, {
    workspaceId: String(content.workspaceId), contentNumber: content.contentNumber,
  }) || [];
  const keywords = Array.isArray(content.targetKeywords) ? content.targetKeywords : [];
  const chosenSlug = opts.slug || '';
  const newSlug = chosenSlug || optionalString(content.slug, MAX_SLUG_CHARS) || defaultSlug(content.title);
  const payload = {
    remoteId: null,
    mode: 'draft',
    title: content.title || 'Untitled',
    slug: '',
    html,
    excerpt: content.description || '',
    seoTitle: content.metaTitle || content.title || '',
    metaDescription: content.description || '',
    focusKeyword: String(keywords[0] || '').trim(),
    language: content.language || 'en',
    images: featured ? resolvers.slice(1) : resolvers,
    featuredImage: featured ? resolvers[0] || null : null,
    categories: [],
    tags: [],
    authorId: null,
    mediaMap: (record && record.mediaMap) || {},
    options: {
      blogId: opts.blogId || settings.blogId || null,
      collectionId: settings.collectionId || null,
      fieldMap: settings.fieldMap || null,
      memberId: null,
      uploadImages: settings.uploadImages !== false,
    },
  };
  // As a create or an update of the record's post (sendPhase sets it again
  // when the lookup or the site says otherwise).
  applyUpsertFields(payload, { opts, settings, creating: !(record && record.remoteId), chosenSlug, newSlug });
  return {
    payload,
    warnings: Array.isArray(rendered.warnings) ? rendered.warnings.map(String) : [],
    chosenSlug,
    newSlug,
  };
}

/** The adapter's upsertPost / goLive answer, shape-checked. */
function checkResult(res, provider) {
  if (!res || typeof res !== 'object' || res.remoteId == null || res.remoteId === '') {
    throw new PublishError(CODES.UNEXPECTED_RESPONSE, undefined, { provider, retryable: false });
  }
  return {
    remoteId: String(res.remoteId),
    remoteStatus: REMOTE_STATUSES.includes(res.remoteStatus) ? res.remoteStatus : 'unknown',
    url: typeof res.url === 'string' && res.url ? res.url : null,
    editUrl: typeof res.editUrl === 'string' && res.editUrl ? res.editUrl : null,
    slug: typeof res.slug === 'string' && res.slug ? res.slug : null,
    warnings: Array.isArray(res.warnings) ? res.warnings.filter(Boolean).map((w) => scrubSecrets(String(w)).slice(0, 300)) : [],
    mediaMap: res.mediaMap && typeof res.mediaMap === 'object' && !Array.isArray(res.mediaMap) ? res.mediaMap : null,
  };
}

async function saveRecord({ job, content, conn, out, warnings, record, slug, sent = null }) {
  // Adapters start from payload.mediaMap and return the whole map (they may
  // drop an entry, like a replaced Shopify featured image). No map = keep ours.
  const mediaMap = out.mediaMap || (record && record.mediaMap) || {};
  const $set = {
    organizationId: conn.organizationId,
    workspaceId: content.workspaceId,
    contentNumber: content.contentNumber,
    provider: conn.provider,
    remoteId: out.remoteId,
    remoteStatus: out.remoteStatus,
    editUrl: out.editUrl,
    // An update that sent no slug kept the post's: so does the record.
    slug: out.slug || slug || (record && record.slug) || null,
    lastSentAt: new Date(deps.now()),
    contentRevision: Number.isFinite(content.revision) ? content.revision : 0,
    trackUrl: (job.options || {}).trackUrl !== false,
    mediaMap,
    lastJobId: job._id,
    lastError: { code: null, message: null, at: null },
    warnings: warnings.slice(0, PublishRecord.MAX_WARNINGS || 10),
  };
  // What this send set on the post. One it did not send keeps the value from
  // before (the post kept it too).
  if (sent && Array.isArray(sent.categoryIds)) $set.categoryIds = sent.categoryIds;
  if (sent && Array.isArray(sent.tagIds)) $set.tagIds = sent.tagIds;
  if (sent && sent.authorId) $set.authorId = sent.authorId;
  const filter = { contentId: content._id, connectionId: conn._id };
  let saved;
  try {
    saved = await PublishRecord.findOneAndUpdate(filter, { $set }, { upsert: true, new: true, setDefaultsOnInsert: true }).lean();
  } catch (err) {
    if (!(err && err.code === 11000)) throw err;
    saved = await PublishRecord.findOneAndUpdate(filter, { $set }, { new: true }).lean();
  }
  // The connection was removed while this job ran: the record is history.
  if (saved && !(await PublishConnection.exists({ _id: conn._id }))) {
    await PublishRecord.updateOne({ _id: saved._id }, { $set: { connectionDeleted: true } });
    saved.connectionDeleted = true;
  }
  return saved;
}

/** The media map a failed adapter call carries (err.detail.mediaMap), or null. */
function mediaMapOf(err) {
  const media = err && err.detail && typeof err.detail === 'object' ? err.detail.mediaMap : null;
  return media && typeof media === 'object' && !Array.isArray(media) ? media : null;
}

/** The article and the connection of `job` still exist (a record may be made for them). */
async function recordMayBeMade(job) {
  const [connAlive, contentAlive] = await Promise.all([
    PublishConnection.exists({ _id: job.connectionId }),
    Content.exists({ _id: job.contentId }),
  ]);
  return !!(connAlive && contentAlive);
}

/**
 * What a failed adapter call left on the site stays known: the post it
 * created (err.remoteId or err.detail.remoteId, with detail.editUrl) and the
 * media it uploaded (err.detail.mediaMap). The record keeps them, so the next
 * attempt or a person's retry updates that post instead of creating a second
 * one, and reuses the uploads. Uploads without a post give a first send its
 * record now (status unknown, as a failed first send gets one), so even its
 * queue retries reuse them. Resolves the remote id kept, or null. Never
 * throws.
 */
async function rememberRemotePost({ job, content, conn }, err) {
  const detail = err && err.detail && typeof err.detail === 'object' ? err.detail : {};
  const rawId = err && (err.remoteId || detail.remoteId);
  const id = rawId == null || rawId === '' ? null : String(rawId);
  const media = mediaMapOf(err);
  if (!id && !media) return null;
  const filter = { contentId: content._id, connectionId: conn._id };
  const $set = {
    organizationId: conn.organizationId,
    workspaceId: content.workspaceId,
    contentNumber: content.contentNumber,
    provider: conn.provider,
  };
  // Media the adapter uploaded before it failed: the next try reuses it.
  if (media) $set.mediaMap = media;
  const trackUrl = (job.options || {}).trackUrl !== false;
  let insert;
  if (id) {
    $set.remoteId = id;
    $set.lastJobId = job._id;
    if (typeof detail.editUrl === 'string' && detail.editUrl) $set.editUrl = detail.editUrl;
    // A new post is a draft first on every platform; the daily sync sees it if it went live.
    insert = { remoteStatus: 'draft', trackUrl };
  } else {
    insert = { remoteStatus: 'unknown', trackUrl, lastJobId: job._id };
  }
  try {
    try {
      if (id || await recordMayBeMade(job)) await PublishRecord.updateOne(filter, { $set, $setOnInsert: insert }, { upsert: true });
      else await PublishRecord.updateOne(filter, { $set });
    } catch (e) {
      if (!(e && e.code === 11000)) throw e;
      await PublishRecord.updateOne(filter, { $set });
    }
  } catch (e) {
    console.error(`[publish] remembering what the site kept failed: ${scrubSecrets(e && e.message)}`);
  }
  return id;
}

/** D10 for a schedule: the record and the article say "scheduled" once the draft is on the site. */
async function markScheduled({ job, content, record }) {
  await PublishRecord.updateOne({ _id: record._id }, { $set: { remoteStatus: 'scheduled', scheduledAt: job.scheduledAt } });
  // A done article keeps its done lock; a live article stays published.
  await Content.updateOne(
    { _id: content._id, status: { $nin: ['done', 'published'] } },
    { $set: { status: 'scheduled', scheduledAt: job.scheduledAt } },
  );
  return { ...record, remoteStatus: 'scheduled', scheduledAt: job.scheduledAt };
}

/**
 * The mode an adapter gets (D8). New post: draft or publish. Update: publish
 * when asked or when the post is live (a live post never goes back to a
 * draft); otherwise 'keep', which every adapter treats as "not live, leave
 * the remote status as it is" (Shopify would hide a live article on 'draft').
 */
function remoteModeFor(job, remoteId, remoteLive) {
  if (job.mode === 'publish' || (remoteId && remoteLive)) return 'publish';
  return remoteId ? 'keep' : 'draft';
}

/** An adapter error after a create Wix could not confirm or deny: never re-created blindly. */
function interruptedIfAmbiguous(err, provider) {
  if (!(isPublishError(err) && err.detail && typeof err.detail === 'object' && err.detail.ambiguousCreate)) return err;
  return new PublishError(CODES.INTERRUPTED, undefined, {
    provider, retryable: false, detail: { reason: 'ambiguous_create' }, cause: err,
  });
}

async function sendPhase({ job, q, log, phase, conn, adapter, content, record, ctx }) {
  const opts = job.options || {};
  phase('render');
  const { payload, warnings: renderWarnings, chosenSlug, newSlug } = buildPayload({ job, content, conn, adapter, record });
  log('render', `${payload.images.length + (payload.featuredImage ? 1 : 0)} image(s)`);

  const knownId = record && record.remoteId ? String(record.remoteId) : null;
  let remoteId = knownId;
  // Live: the record says so, or the site did when we asked (its answer is newer).
  let remoteLive = !!(record && record.remoteStatus === 'published');
  let seen = null; // what the site said about the post, when we asked
  if (opts.lookupFirst && typeof adapter.findExisting === 'function') {
    // The address and title an earlier attempt created the post with (the
    // article may have changed since), else what a create would send now.
    const slug = opts.sentSlug || chosenSlug || (record && record.slug) || newSlug;
    if (remoteId || slug) {
      phase('lookup');
      const found = await ctx.run((c, cx) => adapter.findExisting(c, {
        remoteId,
        slug,
        title: opts.sentTitle || payload.title,
        createdAfter: createdAfterOf(job),
        createdBefore: createdBeforeOf(job),
        blogId: payload.options.blogId,
      }, cx));
      const foundId = found && found.remoteId != null && found.remoteId !== '' ? String(found.remoteId) : null;
      // Found by its address only (not our saved id) and live: it may be a
      // post the client wrote, so it is never overwritten, whatever the mode.
      // An adapter that checked the post was made while this send wrote
      // (createdAfter to createdBefore) says so with createdAfterChecked.
      if (foundId && foundId !== knownId && found.remoteStatus === 'published' && found.createdAfterChecked !== true) {
        log('lookup', 'A live post with the same address is on the site. It was left as it is.', false);
        throw new PublishError(CODES.INTERRUPTED, LIVE_SLUG_TAKEN, {
          provider: conn.provider, retryable: false, detail: { reason: 'live_slug_match' },
        });
      }
      remoteId = foundId;
      seen = foundId ? found : null;
      remoteLive = !!(seen && seen.remoteStatus === 'published');
      log('lookup', remoteId ? 'The post is on the site. It is updated.' : 'The post is not on the site. A new one is created.');
    }
  }

  // An editor's draft send to a live post changes live content, which needs
  // live permission (D5). Live is what the record says, or what the site
  // said: the lookup's answer, else a status read now.
  if (job.mode === 'draft' && remoteId && opts.liveAllowed === false) {
    let status = seen;
    if (!remoteLive && !status && typeof adapter.getStatus === 'function') {
      status = await ctx.run((c, cx) => adapter.getStatus(c, remoteId, cx));
    }
    const siteSaysLive = !!(status && status.exists !== false && status.remoteStatus === 'published');
    if (remoteLive || siteSaysLive) {
      // Record what we learned (D16), then refuse.
      if (siteSaysLive && record && knownId === remoteId) {
        await applyRemoteStatus(record, conn, { exists: true, remoteStatus: 'published', url: status.url, editUrl: status.editUrl });
      }
      throw new PublishError(CODES.LIVE_NOT_ALLOWED, LIVE_POST_NEEDS_PERMISSION);
    }
  }

  const settings = conn.settings || {};
  let sent = null; // the categories, tags and author on the post (its create, or the last update)
  let keptId = knownId; // the post the record names
  const sendWarnings = [];

  /**
   * What a failed upsert wrote stays known (D14). The record keeps the post
   * and the uploads (rememberRemotePost), and so does this run's payload: a
   * repeat of the call after a refreshed sign-in (ctx.run) updates the post
   * the call made instead of making a second one, and it and a re-sent gone
   * post reuse the uploads. `sent` keeps what the create set on the post.
   */
  const keepWritten = async (err) => {
    const kept = await rememberRemotePost({ job, content, conn }, err);
    if (kept && kept !== keptId) {
      keptId = kept;
      log('remote_saved', 'The post on the site was kept for the next try.');
    }
    const media = mediaMapOf(err);
    if (media) payload.mediaMap = { ...payload.mediaMap, ...media };
    if (kept && !payload.remoteId) {
      payload.remoteId = kept;
      payload.mode = remoteModeFor(job, kept, remoteLive);
      applyUpsertFields(payload, { opts, settings, creating: false, chosenSlug, newSlug });
    }
  };

  const upsert = async (id) => {
    payload.remoteId = id;
    payload.mode = remoteModeFor(job, id, remoteLive);
    // A new post always gets a slug (a retry finds it by slug) and the
    // connection's defaults; an update keeps the remote slug, categories,
    // tags and author unless this send chose them (a new slug breaks links).
    sent = applyUpsertFields(payload, { opts, settings, creating: !id, chosenSlug, newSlug });
    // From here the site may be written to: a stopped run is not repeated
    // blindly. A create also stores the address and title it sends, so a
    // later lookup finds the post even after the article changed.
    if (typeof q.markRemoteWrite === 'function') await q.markRemoteWrite(id ? null : { slug: payload.slug, title: payload.title });
    try {
      return await ctx.run(async (c, cx) => {
        try {
          return await adapter.upsertPost(c, payload, cx);
        } catch (err) {
          await keepWritten(err);
          throw err;
        }
      });
    } catch (err) {
      throw interruptedIfAmbiguous(err, conn.provider);
    }
  };

  phase(payload.images.length || payload.featuredImage ? 'images' : 'send');
  let res;
  try {
    res = await upsert(remoteId);
  } catch (err) {
    if (!(remoteId && isPublishError(err) && err.code === CODES.NOT_FOUND)) throw err;
    // A "not found" can come from a step after the update wrote (HubSpot
    // push-live, Webflow publish). Only a post the site says is gone is sent
    // again as a new one, so the site never gets a second copy.
    if (typeof adapter.getStatus !== 'function') throw err;
    const status = await ctx.run((c, cx) => adapter.getStatus(c, remoteId, cx));
    if (!status || status.exists !== false) throw err;
    log('remote_missing', 'The saved post was not on the site. A new post is created.');
    sendWarnings.push(POST_GONE_SENT_AGAIN);
    remoteLive = false;
    res = await upsert(null);
  }
  const out = checkResult(res, conn.provider);
  log('sent', out.remoteStatus);
  const warnings = [...renderWarnings, ...sendWarnings, ...out.warnings];
  let saved = await saveRecord({ job, content, conn, out, warnings, record, slug: payload.slug, sent });

  if (out.remoteStatus === 'published') {
    // Live now, whatever the mode asked (a post the client published in the
    // CMS stays live): one write-back for every live post (D9, D16).
    phase('verify');
    const live = await recordLive({
      record: saved, connection: conn, live: out, trackUrl: opts.trackUrl !== false,
      requestedBy: job.requestedBy, notify: isBackground(job), jobId: job._id, mode: job.mode,
    });
    warnings.push(...live.warnings);
    return {
      recordId: saved._id,
      result: { remoteId: out.remoteId, url: out.url, editUrl: out.editUrl, remoteStatus: 'published', warnings },
    };
  }
  if (job.mode === 'schedule') {
    saved = await markScheduled({ job, content, record: saved });
    return {
      recordId: saved._id,
      requeue: { phase: 'go_live', runAt: job.scheduledAt },
      result: { remoteId: out.remoteId, url: null, editUrl: out.editUrl, remoteStatus: 'scheduled', warnings },
    };
  }
  if (payload.mode === 'publish') warnings.push(`${displayName(conn.provider)} kept the post as a draft.`);
  return {
    recordId: saved._id,
    result: { remoteId: out.remoteId, url: null, editUrl: out.editUrl, remoteStatus: out.remoteStatus, warnings },
  };
}

async function goLivePhase({ job, q, log, conn, adapter, record, ctx }) {
  const opts = job.options || {};
  if (!record || !record.remoteId) {
    throw new PublishError(CODES.NOT_FOUND, 'The draft on the site was not found. Send the article again.');
  }
  let out;
  if (record.remoteStatus === 'published' && record.url) {
    // Published in the CMS meanwhile (the daily sync saw it): nothing to send.
    log('go_live', 'The post was already live on the site.');
    out = { remoteId: String(record.remoteId), remoteStatus: 'published', url: record.url, editUrl: record.editUrl || null, warnings: [] };
  } else {
    // The post goes live for the person who scheduled it: they must still be
    // allowed to publish live here (an owner may have turned editor
    // publishing off, or they left the workspace). D5.
    if (!(await requesterCanPublishLive(job, conn))) {
      log('go_live', 'The person who scheduled this can no longer publish live on this site.', false);
      throw new PublishError(CODES.LIVE_NOT_ALLOWED, 'The person who scheduled this can no longer publish live on this site. Ask an owner or admin to publish it.');
    }
    if (typeof q.markRemoteWrite === 'function') await q.markRemoteWrite();
    out = checkResult(await ctx.run((c, cx) => adapter.goLive(c, String(record.remoteId), cx)), conn.provider);
  }
  if (out.remoteStatus !== 'published') {
    throw new PublishError(CODES.UNEXPECTED_RESPONSE, `${displayName(conn.provider)} did not make the post live.`, {
      provider: conn.provider, retryable: false,
    });
  }
  if (out.editUrl) await PublishRecord.updateOne({ _id: record._id }, { $set: { editUrl: out.editUrl } });
  const live = await recordLive({
    record, connection: conn, live: out, trackUrl: opts.trackUrl !== false,
    requestedBy: job.requestedBy, notify: true, jobId: job._id, mode: 'schedule',
  });
  return {
    recordId: record._id,
    result: { remoteId: out.remoteId, url: out.url, editUrl: out.editUrl, remoteStatus: 'published', warnings: [...out.warnings, ...live.warnings] },
  };
}

// Organizations past their grace (wl-fix D5): nothing may keep acting for
// them on outside sites. winding_down is still inside the grace and runs.
const ORG_HALTED = new Set(['suspending', 'suspended', 'purging']);

/**
 * A queued or scheduled job must not go out once its workspace is
 * downgrade-locked or its org is suspended (code review 2026-12-11): those
 * jobs were queued before the lock. Fails the job, never retried. A client
 * billing lock blocks only the client role (D27), so it does not stop jobs.
 */
async function assertWorkspaceMayPublish(workspaceId) {
  const halted = (msg) => new PublishError(CODES.FORBIDDEN, msg, { status: 403, retryable: false });
  const workspace = workspaceId ? await Workspace.findById(workspaceId).select('locked organizationId').lean() : null;
  if (!workspace) throw new PublishError(CODES.NOT_FOUND, 'This workspace was deleted.', { retryable: false });
  if (workspace.locked) throw halted('This workspace is locked, so the publish was stopped.');
  if (workspace.organizationId) {
    const org = await require('../../models/Organization').findById(workspace.organizationId).select('lifecycleStatus').lean();
    if (!org || ORG_HALTED.has(org.lifecycleStatus)) throw halted('This organization is suspended, so the publish was stopped.');
  }
}

/**
 * Runs one claimed job (called by jobQueue). `q` is the queue's run
 * context: { log(step, note, ok), markRemoteWrite(sent?) (fenced, throws when
 * the run lost the job; `sent` = { slug, title } of a create), setPhase(phase)
 * (progress for the dialog, best effort) }.
 * Resolves { recordId, result, requeue? } or throws a PublishError (the
 * queue decides retry or failure).
 */
async function runJob(job, q = {}) {
  const log = (step, note, ok = true) => {
    if (typeof q.log === 'function') q.log(step, note, ok);
  };
  const phase = (p) => {
    try { if (typeof q.setPhase === 'function') q.setPhase(p); } catch { /* progress only */ }
  };
  const conn = await PublishConnection.findById(job.connectionId).select('+credentials').lean();
  if (!conn) throw new PublishError(CODES.NOT_CONNECTED, 'This site was disconnected.');
  if (conn.status === 'needs_reconnect') throw new PublishError(CODES.NOT_CONNECTED);
  const adapter = registry.getAdapter(conn.provider);
  if (!adapter) throw new PublishError(CODES.NOT_CONFIGURED, `${displayName(conn.provider)} is not available on this server yet.`);
  const content = await Content.findById(job.contentId).select(RUN_CONTENT_FIELDS).lean();
  if (!content) throw new PublishError(CODES.NOT_FOUND, 'This article was deleted.');
  if (content.locked) throw contentLocked();
  await assertWorkspaceMayPublish(job.workspaceId || content.workspaceId);
  const record = await PublishRecord.findOne({ contentId: content._id, connectionId: conn._id }).lean();
  const ctx = await connectionService.adapterContext(conn, {
    adapter,
    log: (step, note) => {
      log(step, note);
      if (Object.prototype.hasOwnProperty.call(ADAPTER_STEP_PHASE, step)) phase(ADAPTER_STEP_PHASE[step]);
    },
    markRemoteWrite: () => (typeof q.markRemoteWrite === 'function' ? q.markRemoteWrite() : undefined),
  });
  const env = { job, q, log, phase, conn, adapter, content, record, ctx };
  return job.phase === 'go_live' ? goLivePhase(env) : sendPhase(env);
}

// ─── the live write-back (D9) ─────────────────────────────────────────────

async function runSideEffects(content, url) {
  await bounded(async () => {
    try {
      await deps.indexNow().onContentPublished({ workspaceId: content.workspaceId, url, contentId: content._id });
    } catch (err) {
      console.error(`[publish] IndexNow hook failed: ${scrubSecrets(err && err.message)}`);
    }
  });
  await bounded(async () => {
    try {
      const lean = await Content.findById(content._id).select(SNAPSHOT_FIELDS).lean();
      if (lean) await deps.outcome().snapshotContent(lean, { source: 'publish' });
    } catch (err) {
      console.error(`[publish] outcome snapshot failed: ${scrubSecrets(err && err.message)}`);
    }
  });
}

async function notifySucceeded({ content, connection, userId }) {
  const n = await workspaceNumberOf(content.workspaceId);
  const site = connection.name || registry.providerName(connection.provider);
  await notificationService.emit({
    userId,
    type: 'publish.succeeded',
    title: `"${shortTitle(content.title)}" is live on ${site}`,
    body: 'Open Published to see the post.',
    link: n ? `/workspace/${n}/publish` : '',
  });
}

/**
 * A post is live on a site. One function for every path that sees it
 * (a live publish, a scheduled go-live, the remote status sync, Refresh).
 *   record      the PublishRecord (lean)
 *   connection  its PublishConnection (lean)
 *   live        { remoteId, url, editUrl }
 *   trackUrl    write the URL to the article (default true)
 *   requestedBy the person behind it (audit, notification); null = system
 *   notify      send publish.succeeded to requestedBy (background jobs only)
 *   expect      { remoteId, remoteStatus, url } the caller read (the sync,
 *               Refresh): when the record changed since (a job wrote it, or
 *               another replica recorded it), nothing is written
 * Never throws for a side effect; resolves { url, tracked, warnings, skipped? }.
 */
async function recordLive({ record, connection, live = {}, trackUrl = true, requestedBy = null, notify = false, jobId = null, mode = null, expect = null }) {
  const now = new Date(deps.now());
  const warnings = [];
  const url = typeof live.url === 'string' && live.url.trim() ? live.url.trim() : null;

  const recordSet = { remoteStatus: 'published', lastPublishedAt: now, scheduledAt: null, lastError: { code: null, message: null, at: null } };
  if (live.remoteId != null && live.remoteId !== '') recordSet.remoteId = String(live.remoteId);
  if (url) recordSet.url = url;
  if (live.editUrl) recordSet.editUrl = String(live.editUrl);
  if (jobId) recordSet.lastJobId = jobId;
  const saved = await PublishRecord.updateOne(expect ? { ...expect, _id: record._id } : { _id: record._id }, { $set: recordSet });
  if (expect && !saved.matchedCount) return { url, tracked: null, warnings, skipped: true };
  await PublishRecord.updateOne({ _id: record._id, firstPublishedAt: null }, { $set: { firstPublishedAt: now } });
  if (connection && connection._id) await PublishConnection.updateOne({ _id: connection._id }, { $set: { lastPublishedAt: now } });

  const content = await Content.findById(record.contentId).select('status publishedAt workspaceId title contentNumber').lean();
  if (!content) return { url, tracked: null, warnings };
  const $set = {};
  let tracked = null;
  if (trackUrl !== false) {
    const norm = url ? normalizePublishedUrl(url) : { ok: false, value: '' };
    if (norm.ok && norm.value) {
      tracked = norm.value;
      $set.publishedUrl = norm.value;
      $set.platform = registry.providerName(connection.provider);
    } else {
      warnings.push(url ? 'The live address could not be saved on the article.' : `${displayName(connection.provider)} did not send the live address.`);
    }
  }
  // Non-body writes: revision does not move, so an open editor sees no conflict.
  if (Object.keys($set).length) await Content.updateOne({ _id: content._id }, { $set });
  // Each filtered on what it may change, so a change made since the read
  // wins: publishedAt only when empty; D10, a done article keeps its status
  // (and its done lock), also when it was marked done a moment ago.
  if (!content.publishedAt) await Content.updateOne({ _id: content._id, publishedAt: null }, { $set: { publishedAt: now } });
  if (content.status !== 'done') await Content.updateOne({ _id: content._id, status: { $ne: 'done' } }, { $set: { status: 'published' } });

  if (tracked) await runSideEffects(content, tracked);
  if (warnings.length) {
    await PublishRecord.updateOne({ _id: record._id }, { $push: { warnings: { $each: warnings, $slice: -(PublishRecord.MAX_WARNINGS || 10) } } });
  }
  auditService.record({
    organizationId: connection.organizationId,
    workspaceId: content.workspaceId,
    userId: requestedBy || null,
    action: 'content.publish',
    resource: 'content',
    resourceId: content._id,
    meta: {
      provider: connection.provider,
      connectionId: String(connection._id),
      url: tracked || url,
      mode: mode || null,
      jobId: jobId ? String(jobId) : null,
    },
  });
  if (notify && requestedBy) {
    try {
      await notifySucceeded({ content, connection, userId: requestedBy });
    } catch (err) {
      console.error(`[publish] success notice failed: ${scrubSecrets(err && err.message)}`);
    }
  }
  return { url, tracked, warnings };
}

// ─── failures, cancel, retry ──────────────────────────────────────────────

/** The schedule is over (canceled, or its go-live failed): stop saying "scheduled". */
async function endSchedule(job) {
  await PublishRecord.updateOne(
    { contentId: job.contentId, connectionId: job.connectionId, remoteStatus: 'scheduled' },
    { $set: { remoteStatus: 'draft', scheduledAt: null } },
  );
  const others = await PublishJob.exists({ contentId: job.contentId, mode: 'schedule', active: true, _id: { $ne: job._id } });
  if (others) return;
  const previous = RESTORABLE_STATUSES.includes(job.previousContentStatus) ? job.previousContentStatus : 'draft';
  // Only an article still marked scheduled (never a done one, never one someone changed since).
  await Content.updateOne({ _id: job.contentId, status: 'scheduled' }, { $set: { status: previous, scheduledAt: null } });
}

/**
 * A schedule job that ended (failed, or lost to a cancel or the sweep):
 * ends its schedule when it got that far. A go-live always did; a send_draft
 * run did once it marked the record scheduled (its last step), which a run
 * that stopped right after can leave behind.
 */
async function endScheduleIfMarked(job) {
  if (!job || job.mode !== 'schedule') return;
  const marked = job.phase === 'go_live'
    || await PublishRecord.exists({ contentId: job.contentId, connectionId: job.connectionId, remoteStatus: 'scheduled' });
  if (marked) await endSchedule(job);
}

/** Called for every canceled job (cancel route, connection delete). */
async function afterCancel(job) {
  if (!job) return;
  // A first send canceled while it waited for a retry: the record its
  // uploads made (no post, no failure; rememberRemotePost) goes with it.
  await PublishRecord.deleteOne({
    contentId: job.contentId, connectionId: job.connectionId, lastJobId: job._id, remoteId: null, remoteStatus: 'unknown', 'lastError.code': null,
  });
  if (job.mode === 'schedule') await endSchedule(job);
}

/**
 * The queue's hook when a run lost its job while it ran (canceled by a
 * disconnect, or failed by the stale sweep). The run may have marked the
 * article scheduled after the cancel restored it: unless the job is active
 * again (requeued), its schedule ends now. Never throws.
 */
async function onJobLost(job) {
  if (!job || job.mode !== 'schedule') return;
  try {
    const fresh = await PublishJob.findById(job._id).select('state phase mode previousContentStatus contentId connectionId').lean();
    if (!fresh || ['queued', 'running', 'succeeded'].includes(fresh.state)) return;
    await endScheduleIfMarked({ ...job, ...fresh, phase: job.phase });
  } catch (err) {
    console.error(`[publish] ending a lost schedule failed: ${scrubSecrets(err && err.message)}`);
  }
}

async function notifyFailed(job, message) {
  if (!job.requestedBy) return;
  const [content, conn, n] = await Promise.all([
    Content.findById(job.contentId).select('title').lean(),
    PublishConnection.findById(job.connectionId).select('name provider').lean(),
    workspaceNumberOf(job.workspaceId),
  ]);
  const site = (conn && conn.name) || registry.providerName(job.provider);
  await notificationService.emit({
    userId: job.requestedBy,
    type: 'publish.failed',
    title: `"${shortTitle(content && content.title)}" was not sent to ${site}`,
    body: message || 'Open Published to try again.',
    link: n ? `/workspace/${n}/publish` : '',
  });
}

/**
 * The queue's hook after a failed attempt. `final` false = a retry is
 * scheduled (nothing is said yet). Final: the record keeps the error, a
 * schedule that got as far as "scheduled" ends (endScheduleIfMarked), and a
 * background job is notified. Never throws.
 */
async function onJobFailed(job, err, { final = true } = {}) {
  if (!final || !job) return;
  try {
    const message = scrubSecrets(String((err && err.message) || '')).slice(0, 300) || null;
    const code = (err && typeof err.code === 'string' && err.code) || 'PUBLISH_INTERNAL';
    const filter = { contentId: job.contentId, connectionId: job.connectionId };
    const $set = { lastError: { code, message, at: new Date(deps.now()) }, lastJobId: job._id };
    const [connAlive, contentAlive] = await Promise.all([
      PublishConnection.exists({ _id: job.connectionId }),
      Content.exists({ _id: job.contentId }),
    ]);
    if (connAlive && contentAlive) {
      // A first send that failed shows in Published too, so it can be retried there.
      const insert = {
        organizationId: job.organizationId,
        workspaceId: job.workspaceId,
        contentNumber: job.contentNumber == null ? null : job.contentNumber,
        provider: job.provider,
        remoteStatus: 'unknown',
        trackUrl: (job.options || {}).trackUrl !== false,
      };
      try {
        await PublishRecord.updateOne(filter, { $set, $setOnInsert: insert }, { upsert: true });
      } catch (e) {
        if (!(e && e.code === 11000)) throw e;
        await PublishRecord.updateOne(filter, { $set });
      }
    } else {
      await PublishRecord.updateOne(filter, { $set });
    }
    await endScheduleIfMarked(job);
    if (isBackground(job)) await notifyFailed(job, message);
  } catch (e) {
    console.error(`[publish] after-failure update failed: ${scrubSecrets(e && e.message)}`);
  }
}

async function loadJob(workspace, jobId) {
  if (!isObjectId(jobId)) throw jobNotFound();
  const job = await PublishJob.findOne({ _id: jobId, workspaceId: workspace._id }).lean();
  if (!job) throw jobNotFound();
  return job;
}

/** POST /jobs/:jobId/cancel: a queued job only (a running one may be writing to the site). */
async function cancelJob({ workspace, actor, jobId }) {
  const job = await loadJob(workspace, jobId);
  if (job.state === 'running') throw new PublishError(CODES.IN_PROGRESS, 'This article is being sent right now. Wait for it to finish.');
  if (job.state !== 'queued') throw new PublishError(CODES.BAD_STATE, 'This job has already finished.', { status: 409 });
  const at = new Date(deps.now());
  const updated = await PublishJob.findOneAndUpdate(
    { _id: job._id, state: 'queued' },
    {
      $set: { state: 'canceled', finishedAt: at },
      $push: { steps: { $each: [{ at, step: 'canceled', ok: true, note: 'Canceled.' }], $slice: -PublishJob.MAX_STEPS } },
    },
    { new: true },
  ).lean();
  if (!updated) throw new PublishError(CODES.IN_PROGRESS, 'This article is being sent right now. Wait for it to finish.');
  await afterCancel(job);
  actorAudit(actor, workspace, {
    action: 'publish.cancel', resourceId: job.contentId, meta: { provider: job.provider, mode: job.mode, jobId: String(job._id) },
  });
  return updated;
}

/**
 * POST /jobs/:jobId/retry: a new job for the same article and site, which
 * looks the post up first. A schedule whose time has passed (or whose
 * go-live failed) is retried as "publish now".
 */
async function retryJob({ workspace, actor, role, jobId }) {
  const job = await loadJob(workspace, jobId);
  if (job.state === 'queued' || job.state === 'running') throw new PublishError(CODES.IN_PROGRESS);
  if (job.state === 'succeeded') {
    throw new PublishError(CODES.BAD_STATE, 'This job already finished. Send the article again instead.', { status: 409 });
  }
  const content = await Content.findById(job.contentId).select('contentNumber workspaceId').lean();
  if (!content || String(content.workspaceId) !== String(workspace._id)) throw contentNotFound();
  let mode = job.mode;
  let scheduledAt = null;
  if (mode === 'schedule') {
    const at = job.scheduledAt ? new Date(job.scheduledAt).getTime() : 0;
    if (job.phase === 'go_live' || at < deps.now() + MIN_SCHEDULE_LEAD_MS) mode = 'publish';
    else scheduledAt = job.scheduledAt;
  }
  return enqueueJob({
    workspace,
    actor,
    role,
    input: { contentNumber: content.contentNumber, connectionId: job.connectionId, mode, scheduledAt, options: job.options || {} },
    retryOf: job,
  });
}

// ─── records ──────────────────────────────────────────────────────────────

async function loadRecord(workspace, recordId) {
  if (!isObjectId(recordId)) throw recordNotFound();
  const record = await PublishRecord.findOne({ _id: recordId, workspaceId: workspace._id }).lean();
  if (!record) throw recordNotFound();
  return record;
}

/**
 * What a getStatus answer means for a record (Refresh and the daily sync).
 * Every write is conditional on the record still being as it was read, so
 * a job that changed it meanwhile wins, and two replicas syncing at once
 * record a post that went live once. Resolves 'live' | 'missing' | 'unchanged'.
 */
async function applyRemoteStatus(record, conn, status, { requestedBy = null } = {}) {
  const asRead = {
    remoteId: record.remoteId == null ? null : record.remoteId,
    remoteStatus: record.remoteStatus == null ? null : record.remoteStatus,
    url: record.url == null ? null : record.url,
  };
  const same = { ...asRead, _id: record._id };
  if (!status || status.exists === false) {
    const r = await PublishRecord.updateOne(same, {
      $set: {
        remoteStatus: 'unknown',
        lastError: { code: CODES.NOT_FOUND, message: 'The post was not found on the site. It may have been deleted.', at: new Date(deps.now()) },
      },
    });
    return r.matchedCount ? 'missing' : 'unchanged';
  }
  const remote = REMOTE_STATUSES.includes(status.remoteStatus) ? status.remoteStatus : 'unknown';
  if (remote === 'published') {
    const changed = record.remoteStatus !== 'published' || (status.url && status.url !== record.url);
    if (!changed) return 'unchanged';
    const live = await recordLive({
      record, connection: conn, live: { remoteId: record.remoteId, url: status.url, editUrl: status.editUrl },
      trackUrl: record.trackUrl !== false, requestedBy, notify: false, mode: 'sync', expect: asRead,
    });
    return live.skipped ? 'unchanged' : 'live';
  }
  const $set = {};
  if (typeof status.editUrl === 'string' && status.editUrl) $set.editUrl = status.editUrl;
  // A scheduled post is a draft on the site until our scheduler makes it live.
  if (!(record.remoteStatus === 'scheduled' && remote === 'draft')) $set.remoteStatus = remote;
  if (Object.keys($set).length) await PublishRecord.updateOne(same, { $set });
  return 'unchanged';
}

/** POST /records/:recordId/refresh: asks the site for the post's status now. */
async function refreshRecord({ workspace, actor, recordId }) {
  const record = await loadRecord(workspace, recordId);
  if (record.connectionDeleted) throw new PublishError(CODES.NOT_CONNECTED, 'This site was disconnected.');
  if (!record.remoteId) throw new PublishError(CODES.NOT_FOUND, 'This article was not sent to the site yet.');
  const conn = await PublishConnection.findOne({ _id: record.connectionId, workspaceId: workspace._id }).select('+credentials').lean();
  if (!conn) throw new PublishError(CODES.NOT_CONNECTED, 'This site was disconnected.');
  if (conn.status === 'needs_reconnect') throw new PublishError(CODES.NOT_CONNECTED);
  const adapter = registry.getAdapter(conn.provider);
  if (adapter && typeof adapter.getStatus === 'function') {
    // A call to the customer's site on demand: once per record in a short window.
    connectionService.assertSiteCallAllowed('refresh', record._id);
    const ctx = await connectionService.adapterContext(conn, { adapter });
    const status = await ctx.run((c, cx) => adapter.getStatus(c, String(record.remoteId), cx));
    await applyRemoteStatus(record, conn, status, { requestedBy: actor && actor.userId });
  }
  const fresh = await PublishRecord.findById(record._id).lean();
  return (await recordViews([fresh]))[0];
}

/** DELETE /records/:recordId: forgets the link locally (the remote post stays). */
async function unlinkRecord({ workspace, actor, recordId }) {
  const record = await loadRecord(workspace, recordId);
  const active = await PublishJob.exists({ contentId: record.contentId, connectionId: record.connectionId, active: true });
  if (active) {
    throw new PublishError(CODES.IN_PROGRESS, 'This article is being sent or is scheduled for this site. Cancel that first.');
  }
  await PublishRecord.deleteOne({ _id: record._id, workspaceId: workspace._id });
  actorAudit(actor, workspace, {
    action: 'publish.unlink', resourceId: record.contentId, meta: { provider: record.provider, connectionId: String(record.connectionId), remoteId: record.remoteId },
  });
}

// ─── reads ────────────────────────────────────────────────────────────────

async function contentMap(ids) {
  const list = uniqIds(ids);
  if (!list.length) return new Map();
  const rows = await Content.find({ _id: { $in: list } }).select('title contentNumber revision').lean();
  return new Map(rows.map((r) => [String(r._id), r]));
}

/** RecordViews with titles, connection names and the active job of each pair. */
async function recordViews(records) {
  const rows = records.filter(Boolean);
  if (!rows.length) return [];
  const contentIds = uniqIds(rows.map((r) => r.contentId));
  const connIds = uniqIds(rows.map((r) => r.connectionId));
  const [contents, conns, jobs] = await Promise.all([
    contentMap(contentIds),
    PublishConnection.find({ _id: { $in: connIds } }).select('name provider').lean(),
    PublishJob.find({ contentId: { $in: contentIds }, connectionId: { $in: connIds }, active: true }).lean(),
  ]);
  const connById = new Map(conns.map((c) => [String(c._id), c]));
  const jobByPair = new Map(jobs.map((j) => [`${j.contentId}:${j.connectionId}`, j]));
  return rows.map((r) => {
    const c = contents.get(String(r.contentId));
    const conn = connById.get(String(r.connectionId));
    const job = jobByPair.get(`${r.contentId}:${r.connectionId}`);
    const title = c ? c.title : null;
    return presenters.recordView(r, {
      contentTitle: title,
      contentRevision: c ? c.revision : null,
      connectionName: conn ? conn.name : null,
      activeJob: job ? presenters.jobView(job, { contentTitle: title }) : null,
    });
  });
}

/** GET /records?connectionId=&status=&q=&page=&limit= */
async function listRecords({ workspace, query = {} }) {
  const page = clampInt(query.page, 1, 1, 10000);
  const limit = clampInt(query.limit, 20, 1, RECORDS_PAGE_MAX);
  const filter = { workspaceId: workspace._id };
  if (query.connectionId !== undefined && query.connectionId !== '') {
    if (!isObjectId(query.connectionId) || typeof query.connectionId !== 'string') return { records: [], total: 0, page, limit };
    filter.connectionId = query.connectionId;
  }
  const status = typeof query.status === 'string' ? query.status : '';
  if (status === 'failed') filter['lastError.code'] = { $ne: null };
  else if (REMOTE_STATUSES.includes(status)) filter.remoteStatus = status;
  const q = typeof query.q === 'string' ? query.q.trim().slice(0, 200) : '';
  if (q) {
    const or = [{ title: { $regex: escapeRegex(q), $options: 'i' } }];
    if (/^\d{1,12}$/.test(q)) or.push({ contentNumber: Number(q) });
    const ids = await Content.find({ workspaceId: workspace._id, $or: or }).select('_id').limit(500).lean();
    filter.contentId = { $in: ids.map((d) => d._id) };
  }
  const [rows, total] = await Promise.all([
    PublishRecord.find(filter).sort({ updatedAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    PublishRecord.countDocuments(filter),
  ]);
  return { records: await recordViews(rows), total, page, limit };
}

async function gscConnected(orgId) {
  if (!orgId) return false;
  try {
    return !!(await GscConnection.exists({ organizationId: orgId, refreshToken: { $nin: [null, ''] }, needsReconnect: { $ne: true } }));
  } catch {
    return false;
  }
}

/**
 * GET /content/:contentNumber: what the editor's Publish dialog needs.
 * opts: { role, canPublish, canManage (may connect sites; false when
 * impersonating), isManager (sees key hints) }.
 */
async function getContentState({ workspace, contentNumber, role, canPublish = false, canManage = false, isManager = false }) {
  const content = await Content.findByNumber(
    workspace._id, contentNumber, 'contentNumber title status publishedUrl revision slug analysisStatus targetKeywords',
  );
  if (!content) throw contentNotFound();
  const [records, jobs, connections, gsc] = await Promise.all([
    PublishRecord.find({ workspaceId: workspace._id, contentId: content._id }).sort({ updatedAt: -1 }).lean(),
    PublishJob.find({ workspaceId: workspace._id, contentId: content._id, active: true }).sort({ createdAt: -1 }).lean(),
    connectionService.listConnections(workspace, { canManage: isManager }),
    gscConnected(workspace.organizationId),
  ]);
  const canPublishLiveMap = {};
  for (const c of connections) canPublishLiveMap[c.id] = !!canPublish && canPublishLive(role, c);
  return {
    content: {
      contentNumber: content.contentNumber,
      title: content.title || '',
      status: content.status || 'draft',
      publishedUrl: content.publishedUrl || null,
      revision: Number.isFinite(content.revision) ? content.revision : 0,
      slug: content.slug || '',
    },
    records: await recordViews(records),
    activeJobs: jobs.map((j) => presenters.jobView(j, { contentTitle: content.title })),
    connections,
    canPublish: !!canPublish,
    canManage: !!canManage,
    canPublishLive: canPublishLiveMap,
    readiness: {
      analysisReady: content.analysisStatus === 'ready',
      hasPrimaryKeyword: !!String((content.targetKeywords || [])[0] || '').trim(),
      gscConnected: gsc,
    },
  };
}

/** GET /jobs?state=&page= */
async function listJobs({ workspace, query = {} }) {
  const page = clampInt(query.page, 1, 1, 10000);
  const filter = { workspaceId: workspace._id };
  if (typeof query.state === 'string' && PublishJob.STATES.includes(query.state)) filter.state = query.state;
  const [rows, total] = await Promise.all([
    PublishJob.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * JOBS_PAGE_SIZE).limit(JOBS_PAGE_SIZE).lean(),
    PublishJob.countDocuments(filter),
  ]);
  const titles = await contentMap(rows.map((j) => j.contentId));
  return {
    jobs: rows.map((j) => {
      const c = titles.get(String(j.contentId));
      return presenters.jobView(j, { contentTitle: c ? c.title : null });
    }),
    total,
  };
}

/** GET /jobs/:jobId -> { job, record } */
async function getJob({ workspace, jobId }) {
  const job = await loadJob(workspace, jobId);
  const [titles, record] = await Promise.all([
    contentMap([job.contentId]),
    PublishRecord.findOne({ workspaceId: workspace._id, contentId: job.contentId, connectionId: job.connectionId }).lean(),
  ]);
  const c = titles.get(String(job.contentId));
  return {
    job: presenters.jobView(job, { contentTitle: c ? c.title : null }),
    record: record ? (await recordViews([record]))[0] : null,
  };
}

function jobView(job, opts) {
  return presenters.jobView(job, opts);
}

function __setTestDeps(overrides = {}) { deps = { ...deps, ...overrides }; }
function __resetTestDeps() { deps = { ...defaultDeps }; }

module.exports = {
  HOURLY_JOB_LIMIT,
  MIN_SCHEDULE_LEAD_MS,
  MAX_SCHEDULE_AHEAD_MS,
  MAX_ATTEMPTS,
  enqueueJob,
  runJob,
  _assertWorkspaceMayPublish: assertWorkspaceMayPublish, // tests
  recordLive,
  onJobFailed,
  onJobLost,
  afterCancel,
  cancelJob,
  retryJob,
  refreshRecord,
  unlinkRecord,
  applyRemoteStatus,
  listRecords,
  recordViews,
  getContentState,
  listJobs,
  getJob,
  jobView,
  hasBody,
  canPublishLive,
  resolveOptions,
  buildPayload,
  __setTestDeps,
  __resetTestDeps,
};
