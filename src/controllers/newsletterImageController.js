/**
 * Admin API for newsletter editor images: upload, list recent uploads, delete.
 * Routes: routes/adminRoutes.js BLOCK G (flat, behind adminMiddleware).
 *
 * Errors are `{ error, code? }` like the rest of the newsletter admin API; a
 * 409 `in_use` also carries `usage: { count, campaigns }` so the UI can name
 * the campaigns before offering to delete anyway (`?force=1`).
 * Every mutation is audited (targetType 'newsletter').
 */
const imageService = require('../services/newsletter/imageService');
const adminAudit = require('../services/adminAuditService');
const AUDIT = require('../services/adminAuditActions');

const by = (req) => req.user?.email || '';

function sendError(res, err) {
  const status = Number(err?.status);
  if (status >= 400 && status < 600 && err.code) {
    return res.status(status).json({
      error: err.message || 'Request failed.',
      code: err.code,
      ...(err.extra || {}),
    });
  }
  console.error('[newsletter images]', err);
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

/** POST /newsletter/images { dataUri, filename } -> 201 { image } (200 when the same bytes were already uploaded). */
const uploadImage = wrap(async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const filename = typeof body.filename === 'string' ? body.filename : '';
  const { image, created } = await imageService.upload({ dataUri: body.dataUri, filename }, { by: by(req) });
  if (created) {
    audit(req, AUDIT.NEWSLETTER_IMAGE_UPLOAD, image.id, {
      filename: image.filename,
      bytes: image.bytes,
      contentType: image.contentType,
      width: image.width,
      height: image.height,
    });
  }
  res.status(created ? 201 : 200).json({ image, existing: !created });
});

/** GET /newsletter/images?page= -> { images, pagination, storageEnabled } */
const listImages = wrap(async (req, res) => {
  res.json(await imageService.list({ page: req.query.page }));
});

/** DELETE /newsletter/images/:id[?force=1] -> { success: true } ; 409 in_use */
const deleteImage = wrap(async (req, res) => {
  const force = req.query.force === '1' || req.query.force === 'true';
  const result = await imageService.remove(req.params.id, { force });
  audit(req, AUDIT.NEWSLETTER_IMAGE_DELETE, req.params.id, {
    key: result.key,
    force,
    usedIn: result.usage.count,
  });
  res.json({ success: true });
});

module.exports = { uploadImage, listImages, deleteImage };
