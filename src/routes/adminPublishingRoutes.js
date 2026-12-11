/**
 * Admin Publishing monitor routes (pub/SPEC.md D17, section 5 "Admin").
 * CORE mounts this router at /api/admin/publishing.
 *
 * Every route carries the same admin gate as routes/adminRoutes.js:
 * [authenticateToken, validateAdmin] (env-only admins, impersonated
 * sessions refused). The provider param is checked AFTER the gate, so a
 * non-admin learns nothing about which providers exist.
 */

const express = require('express');
const { authenticateToken } = require('../middleware/auth');
const validateAdmin = require('../middleware/validateAdmin');
const { isProviderId } = require('../services/publish/providers');
const controller = require('../controllers/adminPublishingController');

const router = express.Router();
const adminMiddleware = [authenticateToken, validateAdmin];

function checkProvider(req, res, next) {
  if (!isProviderId(req.params.provider)) {
    return res.status(400).json({ error: 'This provider is not supported.', code: 'INVALID_PROVIDER' });
  }
  return next();
}

router.get('/overview', adminMiddleware, controller.overview);
router.post('/run', adminMiddleware, controller.run);
router.post('/providers/:provider/acknowledge', adminMiddleware, checkProvider, controller.acknowledge);
router.post('/providers/:provider/verify', adminMiddleware, checkProvider, controller.verify);
router.get('/providers/:provider/signals', adminMiddleware, checkProvider, controller.signals);
router.get('/failures', adminMiddleware, controller.failures);

module.exports = router;
module.exports.checkProvider = checkProvider;
