/**
 * Admin API for newsletter segments: CRUD, live preview (count + sample) and
 * "resend to non-openers". Routes: routes/adminRoutes.js BLOCK C (flat,
 * behind adminMiddleware).
 *
 * Errors are `{ error, code? }` (+ extra fields like `campaigns` on in_use).
 * Every mutation is audited (targetType 'newsletter').
 */
const segmentService = require('../services/newsletter/segmentService');
const campaignService = require('../services/newsletter/campaignService');
const adminAudit = require('../services/adminAuditService');
const AUDIT = require('../services/adminAuditActions');

const by = (req) => req.user?.email || '';

function sendError(res, err) {
  const status = Number(err?.status);
  if (status >= 400 && status < 500) {
    return res.status(status).json({
      error: err.message || 'Request failed.',
      ...(err.code && { code: err.code }),
      ...(err.extra || {}),
    });
  }
  console.error('[newsletter segments]', err);
  return res.status(500).json({ error: 'Something went wrong. Try again.' });
}

const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    sendError(res, err);
  }
};

function audit(req, action, targetId, meta) {
  adminAudit.fromReq(req, {
    action,
    targetType: 'newsletter',
    targetId: targetId != null ? String(targetId) : null,
    meta: meta || null,
  });
}

const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});

// ?counts=0 skips the live counts (labels that only need names).
const listSegments = wrap(async (req, res) => {
  res.json(await segmentService.list({ counts: req.query?.counts !== '0' }));
});

const createSegment = wrap(async (req, res) => {
  const segment = await segmentService.create(body(req), { by: by(req) });
  audit(req, AUDIT.NEWSLETTER_SEGMENT_SAVE, segment.id, { created: true, name: segment.name });
  res.status(201).json({ segment });
});

const updateSegment = wrap(async (req, res) => {
  const segment = await segmentService.update(req.params.id, body(req), { by: by(req) });
  audit(req, AUDIT.NEWSLETTER_SEGMENT_SAVE, segment.id, {
    name: segment.name,
    changed: Object.keys(body(req)).filter((k) => ['name', 'description', 'rules'].includes(k)),
  });
  res.json({ segment });
});

const deleteSegment = wrap(async (req, res) => {
  const r = await segmentService.remove(req.params.id);
  audit(req, AUDIT.NEWSLETTER_SEGMENT_DELETE, req.params.id, { name: r.name, frozen: r.frozen });
  res.json({ success: true });
});

const previewSegment = wrap(async (req, res) => {
  res.json(await segmentService.preview(body(req)));
});

const resendNonOpeners = wrap(async (req, res) => {
  const c = await segmentService.resendNonOpeners(req.params.id, { by: by(req) });
  audit(req, AUDIT.NEWSLETTER_CAMPAIGN_CREATE, c._id, { resendNonOpenersOf: String(req.params.id) });
  res.status(201).json({ campaign: campaignService.serialize(c) });
});

module.exports = {
  listSegments,
  createSegment,
  updateSegment,
  deleteSegment,
  previewSegment,
  resendNonOpeners,
};
