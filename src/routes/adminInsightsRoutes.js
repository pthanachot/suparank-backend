'use strict';

/**
 * Our own statistics for the admin area, mounted as /api/admin/insights.
 * Every route has the same gate as routes/adminRoutes.js.
 */
const express = require('express');
const { authenticateToken } = require('../middleware/auth');
const validateAdmin = require('../middleware/validateAdmin');
const controller = require('../controllers/adminInsightsController');

const router = express.Router();
const adminMiddleware = [authenticateToken, validateAdmin];

router.get('/funnel', adminMiddleware, controller.getFunnel);
router.get('/funnel/breakdown', adminMiddleware, controller.getBreakdown);
router.get('/funnel/cohorts', adminMiddleware, controller.getCohorts);
router.get('/funnel/stuck', adminMiddleware, controller.getStuck);
router.get('/features', adminMiddleware, controller.getFeatures);
router.get('/features/:key', adminMiddleware, controller.getFeature);
router.get('/buttons', adminMiddleware, controller.getButtons);
router.get('/buttons/pages', adminMiddleware, controller.getButtonPages);
router.get('/sources', adminMiddleware, controller.getSources);
router.post('/accounts/:account/open', adminMiddleware, controller.openAccount);

module.exports = router;
