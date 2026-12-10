/**
 * Newsletter web version + public archive (ARCHIVE feature).
 *
 * Public (routes/publicNewsletterRoutes.js ARCHIVE block, unauthenticated):
 *   GET /view/:sendId?s=   one recipient's email ("View in browser"). Signed
 *                          per send; ANY mismatch is a plain 404. Private,
 *                          never cached (it carries that person's unsubscribe
 *                          link and personalization).
 *   GET /archive?page=     published issues, newest first (404 when off).
 *   GET /issues/:slug      one published issue (404 when unknown or off).
 *   The archive answers are the same for everyone: public, 5 min cache.
 *
 * Admin (routes/adminRoutes.js BLOCK E, behind adminMiddleware):
 *   POST /newsletter/campaigns/:id/archive { published, slug? } -> { campaign }
 */
const archiveService = require('../services/newsletter/archiveService');
const campaignService = require('../services/newsletter/campaignService');
const adminAudit = require('../services/adminAuditService');
const AUDIT = require('../services/adminAuditActions');

const PUBLIC_CACHE = 'public, max-age=300';

function serverError(res, label, err) {
  console.error(`[newsletter archive] ${label}:`, err && err.message);
  return res.status(500).json({ error: 'Something went wrong. Try again.' });
}

// ─── public ─────────────────────────────────────────────────────────────────

const viewSend = async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  try {
    const s = typeof req.query.s === 'string' ? req.query.s : '';
    const out = await archiveService.webVersion(req.params.sendId, s);
    if (!out) return res.status(404).json({ error: 'Not found' });
    return res.json(out);
  } catch (err) {
    return serverError(res, 'view failed', err);
  }
};

const listArchive = async (req, res) => {
  try {
    const out = await archiveService.listIssues({ page: req.query.page, limit: req.query.limit });
    if (!out) {
      res.set('Cache-Control', PUBLIC_CACHE);
      return res.status(404).json({ error: 'Not found' });
    }
    res.set('Cache-Control', PUBLIC_CACHE);
    return res.json(out);
  } catch (err) {
    res.set('Cache-Control', 'no-store');
    return serverError(res, 'archive list failed', err);
  }
};

const getIssue = async (req, res) => {
  try {
    const out = await archiveService.getIssue(req.params.slug);
    res.set('Cache-Control', PUBLIC_CACHE);
    if (!out) return res.status(404).json({ error: 'Not found' });
    return res.json(out);
  } catch (err) {
    res.set('Cache-Control', 'no-store');
    return serverError(res, 'issue failed', err);
  }
};

// ─── admin ──────────────────────────────────────────────────────────────────

const publishCampaign = async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const doc = await archiveService.setPublished(req.params.id, body);
    adminAudit.fromReq(req, {
      action: AUDIT.NEWSLETTER_ARCHIVE_PUBLISH,
      targetType: 'newsletter',
      targetId: String(doc._id),
      meta: { published: Boolean(doc.archive?.published), slug: doc.archive?.slug || null },
    });
    return res.json({ campaign: campaignService.serialize(doc) });
  } catch (err) {
    const status = Number(err?.status);
    if (status >= 400 && status < 500) {
      return res.status(status).json({
        error: err.message || 'Request failed.',
        ...(err.code && { code: err.code }),
        ...(err.extra || {}),
      });
    }
    return serverError(res, 'publish failed', err);
  }
};

module.exports = { viewSend, listArchive, getIssue, publishCampaign };
