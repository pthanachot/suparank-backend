/**
 * AI Visits workspace routes, mounted at /api/workspace (aiv/SPEC.md
 * section 6). The public ingest lives in routes/aiVisitsPublicRoutes.js.
 *
 * Everyone in the workspace reads (aiVisits:read, agency clients included);
 * owners and admins manage tracked sites, keys and the install check
 * (aiVisits:manage). The access audit refresh is a read: any reader may
 * start it, throttled per site in the service.
 *
 * Auth is attached per route (not router.use) so this router never touches
 * requests meant for other routers mounted at /api/workspace. /catalog is
 * declared before the /:siteId routes.
 */
const express = require('express');
const router = express.Router();
require('../middleware/validateIdParams')(router);
const aiVisitsController = require('../controllers/aiVisitsController');
const { authenticateToken } = require('../middleware/auth');
const {
  resolveWorkspaceWithRole: rwr,
  requirePermission: rp,
  requireFeature: rf,
} = require('../middleware/permissions');

const base = [authenticateToken, rwr, rf('aiVisits')];
const read = [...base, rp('aiVisits', 'read')];
const manage = [...base, rp('aiVisits', 'manage')];

const P = '/:workspaceNumber/ai-visits';

// Tracked sites
router.get(P, ...read, aiVisitsController.listSites);
router.post(P, ...manage, aiVisitsController.createSite);
router.get(`${P}/catalog`, ...read, aiVisitsController.getCatalog);
router.patch(`${P}/:siteId`, ...manage, aiVisitsController.updateSite);
router.delete(`${P}/:siteId`, ...manage, aiVisitsController.deleteSite);

// Setup (managers): keys, install snippets, plugin, install check
router.post(`${P}/:siteId/rotate`, ...manage, aiVisitsController.rotateSecret);
router.get(`${P}/:siteId/install`, ...manage, aiVisitsController.getInstall);
router.get(`${P}/:siteId/plugin.zip`, ...manage, aiVisitsController.getPluginZip);
router.post(`${P}/:siteId/check`, ...manage, aiVisitsController.runCheck);

// Data
router.get(`${P}/:siteId/overview`, ...read, aiVisitsController.getOverview);
router.get(`${P}/:siteId/pages`, ...read, aiVisitsController.getPages);
router.get(`${P}/:siteId/pages.csv`, ...read, aiVisitsController.getPagesCsv);
router.get(`${P}/:siteId/referrals`, ...read, aiVisitsController.getReferrals);
router.get(`${P}/:siteId/access`, ...read, aiVisitsController.getAccess);
router.post(`${P}/:siteId/access/refresh`, ...read, aiVisitsController.refreshAccess);

module.exports = router;
