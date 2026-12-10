/**
 * Admin: newsletter subscribers, tags and the audience count
 * (routes/adminRoutes.js BLOCK A, all behind adminMiddleware).
 *
 * Every mutation is audited (fire-and-forget) with targetType 'newsletter'.
 * Audit meta only ever holds a MASKED address (subscriberService.maskEmail):
 * the audit trail outlives a GDPR erase, and keeping the full address there
 * would defeat it. targetId already identifies the row.
 */
const adminAudit = require('../services/adminAuditService');
const A = require('../services/adminAuditActions');
const subscriberService = require('../services/newsletter/subscriberService');
const { cleanTags } = require('../services/newsletter/settingsService');
const { STATUSES } = require('../models/NewsletterSubscriber');

const CONSENT_ERROR = 'Confirm that these people agreed to receive this newsletter.';

function sendError(res, err, label) {
  if (err && err.status && err.status < 500) {
    return res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
  }
  console.error(`[newsletter-admin] ${label} failed:`, err && err.message);
  return res.status(500).json({ error: 'Something went wrong. Try again.' });
}

const q = (v) => (typeof v === 'string' ? v : undefined);

// GET /newsletter/subscribers
const listSubscribers = async (req, res) => {
  try {
    const status = q(req.query.status);
    if (status && !STATUSES.includes(status)) return res.status(400).json({ error: 'Unknown status' });
    const out = await subscriberService.list({
      status,
      tag: q(req.query.tag),
      q: q(req.query.q),
      page: q(req.query.page),
      limit: q(req.query.limit),
      sort: q(req.query.sort),
    });
    return res.json(out);
  } catch (err) {
    return sendError(res, err, 'list');
  }
};

// POST /newsletter/subscribers
const createSubscriber = async (req, res) => {
  try {
    const body = req.body || {};
    if (body.consent !== true) return res.status(400).json({ error: CONSENT_ERROR, code: 'consent_required' });
    if (body.tags !== undefined && !Array.isArray(body.tags)) return res.status(400).json({ error: 'Tags must be a list' });
    const status = body.status === undefined ? 'subscribed' : body.status;
    const { subscriber, emailSent } = await subscriberService.create({
      email: body.email,
      name: body.name,
      tags: body.tags,
      status,
      by: req.user?.email || '',
    });
    adminAudit.fromReq(req, {
      action: A.NEWSLETTER_SUBSCRIBER_CREATE,
      targetType: 'newsletter',
      targetId: subscriber.id,
      meta: { email: subscriberService.maskEmail(subscriber.email), status: subscriber.status, tags: subscriber.tags, ...(status === 'pending' ? { emailSent } : {}) },
    });
    return res.status(201).json({ subscriber, ...(status === 'pending' ? { emailSent } : {}) });
  } catch (err) {
    return sendError(res, err, 'create');
  }
};

// GET /newsletter/subscribers/export
const exportSubscribers = async (req, res) => {
  try {
    const status = q(req.query.status);
    if (status && !STATUSES.includes(status)) return res.status(400).json({ error: 'Unknown status' });
    const csv = await subscriberService.exportCsv({ status, tag: q(req.query.tag) });
    const date = new Date().toISOString().slice(0, 10);
    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="newsletter-subscribers-${date}.csv"`,
      'Cache-Control': 'no-store',
    });
    return res.status(200).send(csv);
  } catch (err) {
    return sendError(res, err, 'export');
  }
};

// POST /newsletter/subscribers/import
const importSubscribers = async (req, res) => {
  try {
    const body = req.body || {};
    if (body.consent !== true) return res.status(400).json({ error: CONSENT_ERROR, code: 'consent_required' });
    if (body.tags !== undefined && !Array.isArray(body.tags)) return res.status(400).json({ error: 'Tags must be a list' });
    const status = body.status === undefined ? 'subscribed' : body.status;
    const result = await subscriberService.importCsv({ csv: body.csv, tags: body.tags, status, by: req.user?.email || '' });
    adminAudit.fromReq(req, {
      action: A.NEWSLETTER_IMPORT,
      targetType: 'newsletter',
      meta: {
        status,
        tags: Array.isArray(body.tags) ? body.tags.slice(0, 20) : [],
        created: result.created,
        updated: result.updated,
        skipped: result.skipped,
      },
    });
    return res.json(result);
  } catch (err) {
    return sendError(res, err, 'import');
  }
};

// GET /newsletter/subscribers/:id
const getSubscriber = async (req, res) => {
  try {
    const out = await subscriberService.get(req.params.id);
    if (!out) return res.status(404).json({ error: 'Subscriber not found' });
    return res.json(out);
  } catch (err) {
    return sendError(res, err, 'get');
  }
};

// PATCH /newsletter/subscribers/:id
const updateSubscriber = async (req, res) => {
  try {
    const body = req.body || {};
    const input = {};
    for (const k of ['name', 'tags', 'status']) if (k in body) input[k] = body[k];
    const out = await subscriberService.update(req.params.id, input);
    if (!out) return res.status(404).json({ error: 'Subscriber not found' });
    const pick = (s) => ({ name: s.name, tags: s.tags, status: s.status });
    const diff = adminAudit.withDiff(pick(out.before), pick(out.subscriber));
    if (diff.before || diff.after) {
      adminAudit.fromReq(req, {
        action: A.NEWSLETTER_SUBSCRIBER_UPDATE,
        targetType: 'newsletter',
        targetId: out.subscriber.id,
        ...diff,
        meta: { email: subscriberService.maskEmail(out.subscriber.email) },
      });
    }
    return res.json({ subscriber: out.subscriber });
  } catch (err) {
    return sendError(res, err, 'update');
  }
};

// POST /newsletter/subscribers/:id/send-confirmation
const sendConfirmation = async (req, res) => {
  try {
    const out = await subscriberService.sendConfirmation(req.params.id);
    if (!out) return res.status(404).json({ error: 'Subscriber not found' });
    adminAudit.fromReq(req, {
      action: A.NEWSLETTER_SUBSCRIBER_UPDATE,
      targetType: 'newsletter',
      targetId: out.subscriber.id,
      meta: { email: subscriberService.maskEmail(out.subscriber.email), op: 'send_confirmation', emailSent: out.emailSent },
    });
    return res.json({ subscriber: out.subscriber, emailSent: out.emailSent });
  } catch (err) {
    return sendError(res, err, 'send-confirmation');
  }
};

// DELETE /newsletter/subscribers/:id
const deleteSubscriber = async (req, res) => {
  try {
    const out = await subscriberService.remove(req.params.id);
    if (!out) return res.status(404).json({ error: 'Subscriber not found' });
    adminAudit.fromReq(req, {
      action: A.NEWSLETTER_SUBSCRIBER_DELETE,
      targetType: 'newsletter',
      targetId: req.params.id,
      meta: { email: subscriberService.maskEmail(out.email), erased: true },
    });
    return res.json({ success: true });
  } catch (err) {
    return sendError(res, err, 'delete');
  }
};

// GET /newsletter/tags
const listTags = async (req, res) => {
  try {
    return res.json({ tags: await subscriberService.tagCounts() });
  } catch (err) {
    return sendError(res, err, 'tags');
  }
};

// GET /newsletter/audience-count?type=all|tags&tags=a,b
const audienceCount = async (req, res) => {
  try {
    const type = q(req.query.type) || 'all';
    if (!['all', 'tags'].includes(type)) return res.status(400).json({ error: 'type must be all or tags' });
    const tags = type === 'tags' ? cleanTags(String(q(req.query.tags) || '').split(',')) : [];
    // campaignService owns the audience definition (it is what the sender
    // materializes), so the number shown is the number that will be sent.
    const campaignService = require('../services/newsletter/campaignService');
    const count = await campaignService.audienceCount({ type, tags });
    return res.json({ count });
  } catch (err) {
    return sendError(res, err, 'audience-count');
  }
};

module.exports = {
  listSubscribers,
  createSubscriber,
  exportSubscribers,
  importSubscribers,
  getSubscriber,
  updateSubscriber,
  sendConfirmation,
  deleteSubscriber,
  listTags,
  audienceCount,
};
