/**
 * Admin API for the welcome series (services/newsletter/automationService).
 * Routes: routes/adminRoutes.js BLOCK D (flat, behind adminMiddleware).
 *
 *   GET  /newsletter/automations/welcome                    -> { automation, enrollments, setup }
 *   PUT  /newsletter/automations/welcome                    { enabled, steps, version? } -> same shape
 *   POST /newsletter/automations/welcome/steps/:id/test     { emails, subject?, preheader?, content? } -> { sent, failed }
 *   POST /newsletter/automations/welcome/steps/:id/resume   -> same shape as GET
 *
 * Errors are `{ error, code? }` (+ `step` for a step's sendable error, +
 * `version` on version_conflict). Every mutation is audited.
 */
const automationService = require('../services/newsletter/automationService');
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
  console.error('[newsletter automations]', err);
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

const getWelcome = wrap(async (req, res) => {
  res.json(await automationService.getWelcome());
});

const updateWelcome = wrap(async (req, res) => {
  const { result, meta } = await automationService.saveWelcome(req.body, { by: by(req) });
  audit(req, AUDIT.NEWSLETTER_AUTOMATION_UPDATE, automationService.KEY, meta);
  res.json(result);
});

const testStep = wrap(async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const result = await automationService.testStep(req.params.id, body.emails, { overrides: body });
  audit(req, AUDIT.NEWSLETTER_TEST_SEND, req.params.id, {
    automation: automationService.KEY,
    sent: result.sent,
    failed: result.failed.length,
  });
  res.json(result);
});

const resumeStep = wrap(async (req, res) => {
  await automationService.resumeStep(req.params.id, { by: by(req) });
  audit(req, AUDIT.NEWSLETTER_AUTOMATION_UPDATE, automationService.KEY, { resumedStep: String(req.params.id) });
  res.json(await automationService.getWelcome());
});

module.exports = {
  getWelcome,
  updateWelcome,
  testStep,
  resumeStep,
};
