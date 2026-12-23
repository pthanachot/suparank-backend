/**
 * Maintenance-mode gate. When SystemSettings.maintenanceMode is on, non-exempt
 * traffic gets a 503. Exemptions (path-based, NOT role-based):
 *   /api/auth     — admins must be able to log in
 *   /api/admin    — the dashboard, incl. the toggle to turn maintenance back off
 *   /api/internal — server-to-server engine traffic
 *   /health       — health checks
 *   /api/public/newsletter — unsubscribe links and the bounce webhook must
 *                   work at all times (CAN-SPAM / RFC 8058); signup is cheap
 *   /api/public/visibility-audits/stop/ — the stop links of AI Audits emails,
 *                   for the same reason
 * Stripe webhooks are mounted ABOVE this middleware, so they bypass it entirely.
 *
 * The /api/admin exemption is the guarantee that an admin can never be locked
 * out: whatever else is down, the dashboard stays reachable to disable it.
 */
const systemSettingsService = require('../services/systemSettingsService');

const EXEMPT_PREFIXES = ['/api/auth', '/api/admin', '/api/internal', '/health', '/api/public/newsletter', '/api/public/visibility-audits/stop/'];

function maintenanceGate(req, res, next) {
  if (!systemSettingsService.getSettings().maintenanceMode) return next();
  const url = req.originalUrl;
  if (EXEMPT_PREFIXES.some((p) => url.startsWith(p))) return next();
  // Neutral copy (RBR-17): tenant hosts reach this too, so no product name.
  return res.status(503).json({
    error: 'We are doing some maintenance. Please try again shortly.',
    code: 'MAINTENANCE',
  });
}

module.exports = maintenanceGate;
module.exports.EXEMPT_PREFIXES = EXEMPT_PREFIXES;
