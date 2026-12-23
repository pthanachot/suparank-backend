/**
 * AI Audits, the agency's side (aud/SPEC.md section 4). Mounted at /api/org,
 * before orgRoutes, so every path here starts with /organizations/:orgId.
 *
 * Gates, in order: ids checked, authenticateToken, the visibilityAudit launch
 * flag, then the handler, which itself lets in the owner and full-access
 * admins only (orgMemberController.resolveOrgWithAccess, SPEC D2). Everything that
 * spends, publishes, contacts a person, changes the webhook or takes personal
 * data out is refused to an impersonated session: here, and again in the
 * central denylist (config/impersonationDenylist).
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
require('../middleware/validateIdParams')(router);
const { authenticateToken } = require('../middleware/auth');
const { requireFeature } = require('../middleware/permissions');
const denyImpersonation = require('../middleware/denyImpersonation');
const { makeHandler } = require('../middleware/apiRateLimit');

// Strict 24-hex ids: a malformed one is a 400 instead of a CastError.
for (const name of ['leadId', 'auditId', 'deliveryId']) {
  router.param(name, (req, res, next, value) => {
    if (!/^[a-f0-9]{24}$/i.test(String(value))) {
      return res.status(400).json({ error: `Invalid ${name}` });
    }
    return next();
  });
}

// The controller is loaded on first use (a broken file never stops the API
// from booting), and a rejected handler reaches the error handler.
const h = (name) => (req, res, next) =>
  Promise.resolve().then(() => require('../controllers/visibilityAuditController')[name](req, res, next)).catch(next);

const BASE = '/organizations/:orgId/visibility-audits';
router.use(BASE, authenticateToken, requireFeature('visibilityAudit'));

// Both call the agency's own URL straight away. Per person and organization,
// so nobody outside the organization can use up its tries.
const WEBHOOK_WINDOW_MS = 60 * 1000;
const webhookLimiter = (bucket, max) => rateLimit({
  windowMs: WEBHOOK_WINDOW_MS,
  max,
  keyGenerator: (req) => `${bucket}:${req.params.orgId}:${req.user?.userId || req.ip}`,
  standardHeaders: true,
  legacyHeaders: false,
  handler: makeHandler(WEBHOOK_WINDOW_MS, bucket),
});
const testLimiter = webhookLimiter('audit-webhook-test', 5);
const retryLimiter = webhookLimiter('audit-webhook-retry', 20);

// ── The page and the settings ──
router.get(`${BASE}/overview`, h('getOverview'));
router.put(`${BASE}/page`, denyImpersonation, h('updatePage'));
router.post(`${BASE}/page/webhook/secret`, denyImpersonation, h('rotateWebhookSecret'));
router.post(`${BASE}/page/webhook/test`, denyImpersonation, testLimiter, h('testWebhook'));
router.get(`${BASE}/page/webhook/deliveries`, h('listDeliveries'));
router.post(`${BASE}/page/webhook/deliveries/:deliveryId/retry`, denyImpersonation, retryLimiter, h('retryDelivery'));

// ── Leads (export before :leadId) ──
router.get(`${BASE}/leads`, h('listLeads'));
router.get(`${BASE}/leads/export`, denyImpersonation, h('exportLeads'));
router.get(`${BASE}/leads/:leadId`, h('getLead'));
router.put(`${BASE}/leads/:leadId`, h('updateLead'));
router.delete(`${BASE}/leads/:leadId`, denyImpersonation, h('deleteLead'));
router.post(`${BASE}/leads/:leadId/run`, denyImpersonation, h('runLead'));
router.get(`${BASE}/leads/:leadId/convert`, h('convertPreview'));
router.post(`${BASE}/leads/:leadId/convert`, denyImpersonation, h('convertLead'));

// ── Audits ──
router.post(`${BASE}/questions/preview`, h('previewQuestions'));
router.post(`${BASE}/audits`, denyImpersonation, h('createAudit'));
router.post(`${BASE}/audits/batch`, denyImpersonation, h('createBatch'));
router.put(`${BASE}/audits/:auditId/edits`, denyImpersonation, h('updateEdits'));
router.post(`${BASE}/audits/:auditId/link`, denyImpersonation, h('setLink'));
router.get(`${BASE}/audits/:auditId/pdf`, h('auditPdf'));

module.exports = router;
