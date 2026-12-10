/**
 * Public archive and web version (ARCHIVE feature).
 *
 *   - webVersion(sendId, sig)    "View in browser" for ONE recipient: the full
 *                                email as they got it (personalized, their own
 *                                unsubscribe link), with NO open pixel and NO
 *                                click rewriting. The link is signed per send
 *                                (links.webVersionUrl), so nobody can read
 *                                another person's copy by guessing ids.
 *   - listIssues({ page, limit }) the public archive: published, sent, normal
 *                                campaigns (never automation steps), newest
 *                                first, personalized for an anonymous reader.
 *   - getIssue(slug)             one archived issue (body only, for a web page).
 *   - setPublished(id, {...})    admin: publish / unpublish a sent campaign.
 *
 * Archive off (settings.archive.enabled false): the list and every issue are
 * 404. The web version keeps working: it belongs to the recipient.
 *
 * Slugs: lowercase [a-z0-9-], max 80, unique across campaigns (unique partial
 * index on archive.slug). Generated from the anonymous subject with -2, -3...
 * suffixes; a custom slug must already be valid and free (409 slug_taken).
 * Unpublishing keeps the slug, so republishing restores the same URL.
 */
const mongoose = require('mongoose');
const NewsletterCampaign = require('../../models/NewsletterCampaign');
const NewsletterSend = require('../../models/NewsletterSend');
const NewsletterSubscriber = require('../../models/NewsletterSubscriber');
const settingsService = require('./settingsService');
const links = require('./links');
const { verify } = require('./tokens');
const campaignService = require('./campaignService');

// Lazy: resolved per call so require.cache fakes (tests) always apply.
const render = () => require('./render');

const { NewsletterError } = campaignService;

const SLUG_MAX = 80;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
const PAGE_DEFAULT = 12;
const PAGE_MAX = 50;
const MAX_SUFFIX_TRIES = 50;

// The archive shows normal campaigns that went out, and nothing else.
const PUBLIC_FILTER = Object.freeze({ 'archive.published': true, status: 'sent', kind: { $ne: 'automation' } });

const iso = (d) => (d ? new Date(d).toISOString() : null);

function notFound(message = 'Not found.') {
  return new NewsletterError(404, message, 'not_found');
}

function clampInt(v, def, min, max) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

function archiveEnabled(settings) {
  return !(settings && settings.archive && settings.archive.enabled === false);
}

/** The date an issue is shown with: when it finished sending. */
function issueDate(c) {
  return iso(c.completedAt || c.startedAt || c.createdAt);
}

// ─── slugs ──────────────────────────────────────────────────────────────────

/**
 * Text -> slug: accents folded, lowercase, every run of other characters one
 * dash, no leading/trailing dash, max 80 (cut on a dash when possible).
 * May return '' (a subject made only of emoji or symbols).
 */
function slugify(text) {
  let s = String(text ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (s.length > SLUG_MAX) {
    s = s.slice(0, SLUG_MAX);
    const cut = s.lastIndexOf('-');
    if (cut >= 40) s = s.slice(0, cut);
    s = s.replace(/-+$/g, '');
  }
  return s;
}

/** A slug typed by the admin: trimmed and lowercased, then it must be valid as is. */
function cleanCustomSlug(raw) {
  if (typeof raw !== 'string') throw new NewsletterError(400, 'The URL slug must be text.', 'invalid_slug');
  const s = raw.trim().toLowerCase();
  if (!s) throw new NewsletterError(400, 'Enter a URL slug.', 'invalid_slug');
  if (s.length > SLUG_MAX) throw new NewsletterError(400, `Use ${SLUG_MAX} characters or less in the URL slug.`, 'invalid_slug');
  if (!SLUG_RE.test(s)) {
    throw new NewsletterError(
      400,
      'Use lowercase letters, numbers and single dashes in the URL slug. It cannot start or end with a dash.',
      'invalid_slug'
    );
  }
  return s;
}

function withSuffix(base, n) {
  if (n <= 1) return base;
  const suffix = `-${n}`;
  return `${base.slice(0, SLUG_MAX - suffix.length).replace(/-+$/g, '')}${suffix}`;
}

async function slugTaken(slug, exceptId) {
  return Boolean(await NewsletterCampaign.exists({ 'archive.slug': slug, _id: { $ne: exceptId } }));
}

/** First free slug from `base` (base, base-2, base-3...). */
async function freeSlug(base, exceptId, startAt = 1) {
  for (let n = startAt; n < startAt + MAX_SUFFIX_TRIES; n += 1) {
    const candidate = withSuffix(base, n);
    if (!(await slugTaken(candidate, exceptId))) return { slug: candidate, n };
  }
  throw new NewsletterError(409, 'Could not find a free URL slug. Enter one yourself.', 'slug_taken');
}

/** Base slug for a campaign: its subject as an anonymous reader sees it. */
function baseSlugFor(campaign) {
  const subject = render().personalize(campaign.subject || '', {});
  const day = issueDate(campaign) ? issueDate(campaign).slice(0, 10) : '';
  return slugify(subject) || slugify(`issue ${day}`) || 'issue';
}

// ─── admin: publish / unpublish ─────────────────────────────────────────────

const isDupKey = (err) => err && err.code === 11000;

/**
 * Publish or unpublish a campaign on the public archive.
 *   published true   only a sent, normal campaign (409 not_publishable).
 *                    Keeps the current slug unless `slug` is given.
 *   published false  hides it; the slug is kept for a later republish.
 * Returns the updated campaign (lean doc).
 */
async function setPublished(id, input, { now = new Date() } = {}) {
  const body = input && typeof input === 'object' ? input : {};
  if (typeof body.published !== 'boolean') {
    throw new NewsletterError(400, 'Say whether to publish or unpublish.', 'invalid_input');
  }
  if (!OBJECT_ID_RE.test(String(id))) throw notFound('Campaign not found.');
  const _id = new mongoose.Types.ObjectId(String(id));
  const cur = await NewsletterCampaign.findById(_id).lean();
  if (!cur) throw notFound('Campaign not found.');

  if (!body.published) {
    const doc = await NewsletterCampaign.findOneAndUpdate(
      { _id },
      { $set: { 'archive.published': false } },
      { new: true }
    ).lean();
    if (!doc) throw notFound('Campaign not found.');
    return doc;
  }

  const notPublishable = () =>
    new NewsletterError(409, 'Only sent campaigns can be published to the archive.', 'not_publishable', {
      status: cur.status,
    });
  if (cur.status !== 'sent' || cur.kind === 'automation') throw notPublishable();

  const custom = body.slug != null && body.slug !== '' ? cleanCustomSlug(body.slug) : null;
  const slugTakenError = () => new NewsletterError(409, 'Another issue already uses this URL. Pick another one.', 'slug_taken');

  let slug;
  let base = null;
  let n = 1;
  if (custom) {
    if (custom !== cur.archive?.slug && (await slugTaken(custom, _id))) throw slugTakenError();
    slug = custom;
  } else if (cur.archive?.slug) {
    slug = cur.archive.slug;
  } else {
    base = baseSlugFor(cur);
    ({ slug, n } = await freeSlug(base, _id));
  }

  const publishedAt = cur.archive?.published && cur.archive?.publishedAt ? cur.archive.publishedAt : now;
  // Another publish may grab the same generated slug between the check and
  // the write: the unique index refuses the second one, and we move on to
  // the next suffix.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const doc = await NewsletterCampaign.findOneAndUpdate(
        { _id, status: 'sent', kind: { $ne: 'automation' } },
        { $set: { 'archive.published': true, 'archive.slug': slug, 'archive.publishedAt': publishedAt } },
        { new: true }
      ).lean();
      if (!doc) {
        const again = await NewsletterCampaign.findById(_id).select('status').lean();
        if (!again) throw notFound('Campaign not found.');
        throw notPublishable();
      }
      return doc;
    } catch (err) {
      if (!isDupKey(err)) throw err;
      if (!base) throw slugTakenError();
      ({ slug, n } = await freeSlug(base, _id, n + 1));
    }
  }
  throw slugTakenError();
}

// ─── public: web version ────────────────────────────────────────────────────

/**
 * The email one recipient got, for the "View in browser" page. Returns null
 * for ANY mismatch (bad id, bad signature, unknown send or campaign), so the
 * caller answers 404 without telling which part failed.
 */
async function webVersion(sendId, sig) {
  const id = String(sendId || '');
  if (!OBJECT_ID_RE.test(id)) return null;
  let ok = false;
  try {
    ok = verify(typeof sig === 'string' ? sig : '', 'v', id);
  } catch (err) {
    console.error('[newsletter] web version verify failed:', err.message);
    return null;
  }
  if (!ok) return null;

  const send = await NewsletterSend.findById(id).lean();
  if (!send) return null;
  const [campaign, sub, settings] = await Promise.all([
    NewsletterCampaign.findById(send.campaignId).lean(),
    NewsletterSubscriber.findById(send.subscriberId).lean(),
    settingsService.getSettings(),
  ]);
  if (!campaign) return null;

  // The subscriber may have been changed since; their own unsubscribe link
  // still works (it is their token). Without a row (should not happen: an
  // erase deletes the sends too) the email renders with the address only.
  const subscriber = sub || { email: send.email };
  const unsubscribeUrl = sub && sub.unsubToken ? links.unsubscribePageUrl(sub.unsubToken, id) : links.landingUrl();
  const message = render().renderEmail({
    subject: campaign.subject,
    preheader: campaign.preheader || '',
    content: campaign.content,
    settings,
    subscriber,
    links: { unsubscribeUrl },
    tracking: { openPixelUrl: null, rewriteLink: null },
  });

  const published =
    archiveEnabled(settings) &&
    campaign.archive?.published &&
    campaign.archive?.slug &&
    campaign.status === 'sent' &&
    campaign.kind !== 'automation';

  return {
    subject: message.subject,
    html: message.html,
    sentAt: iso(send.sentAt || campaign.completedAt || campaign.startedAt),
    newsletterName: settings.name || 'SupaRank',
    issueUrl: published ? links.issueUrl(campaign.archive.slug) : null,
  };
}

// ─── public: archive ────────────────────────────────────────────────────────

function anonymousSummary(c) {
  const r = render();
  return {
    slug: c.archive.slug,
    subject: r.personalize(c.subject || '', {}).replace(/\s+/g, ' ').trim(),
    preheader: r.personalize(c.preheader || '', {}).replace(/\s+/g, ' ').trim(),
    date: issueDate(c),
  };
}

/**
 * Published issues, newest first. Returns null when the archive is off.
 * `limit` (default 12, max 50) lets the sitemap read bigger pages.
 */
async function listIssues({ page, limit } = {}) {
  const settings = await settingsService.getSettings();
  if (!archiveEnabled(settings)) return null;
  const lim = clampInt(limit, PAGE_DEFAULT, 1, PAGE_MAX);
  const pg = clampInt(page, 1, 1, 10000);
  const filter = { ...PUBLIC_FILTER, 'archive.slug': { $type: 'string' } };
  const [docs, total] = await Promise.all([
    NewsletterCampaign.find(filter)
      .select('subject preheader archive completedAt startedAt createdAt')
      .sort({ completedAt: -1, _id: -1 })
      .skip((pg - 1) * lim)
      .limit(lim)
      .lean(),
    NewsletterCampaign.countDocuments(filter),
  ]);
  return {
    issues: docs.map(anonymousSummary),
    pagination: { page: pg, limit: lim, total, pages: Math.max(1, Math.ceil(total / lim)) },
    newsletterName: settings.name || 'SupaRank',
  };
}

/** Newer / older neighbour of an issue in archive order (completedAt, then _id). */
async function neighbour(c, direction) {
  const at = c.completedAt;
  if (!at) return null;
  const older = direction === 'older';
  const cmp = older ? '$lt' : '$gt';
  const doc = await NewsletterCampaign.findOne({
    ...PUBLIC_FILTER,
    'archive.slug': { $type: 'string' },
    _id: { $ne: c._id },
    $or: [{ completedAt: { [cmp]: at } }, { completedAt: at, _id: { [cmp]: c._id } }],
  })
    .select('subject archive')
    .sort(older ? { completedAt: -1, _id: -1 } : { completedAt: 1, _id: 1 })
    .lean();
  if (!doc) return null;
  return { slug: doc.archive.slug, subject: render().personalize(doc.subject || '', {}).replace(/\s+/g, ' ').trim() };
}

/**
 * One published issue by slug, or null (unknown slug, unpublished, or the
 * archive is off). `prev` is the older issue, `next` the newer one.
 */
async function getIssue(slug) {
  const s = String(slug || '');
  if (!s || s.length > SLUG_MAX || !SLUG_RE.test(s)) return null;
  const settings = await settingsService.getSettings();
  if (!archiveEnabled(settings)) return null;
  const c = await NewsletterCampaign.findOne({ ...PUBLIC_FILTER, 'archive.slug': s }).lean();
  if (!c) return null;
  const web = render().renderWeb({
    subject: c.subject,
    preheader: c.preheader || '',
    content: c.content,
    settings,
    subscriber: {},
  });
  const [prev, next] = await Promise.all([neighbour(c, 'older'), neighbour(c, 'newer')]);
  return {
    slug: c.archive.slug,
    subject: web.subject,
    preheader: web.preheader || '',
    date: issueDate(c),
    bodyHtml: web.bodyHtml,
    prev,
    next,
    newsletterName: settings.name || 'SupaRank',
  };
}

module.exports = {
  setPublished,
  webVersion,
  listIssues,
  getIssue,
  slugify,
  cleanCustomSlug,
  SLUG_MAX,
};
