const express = require('express');
const router = express.Router();
require('../middleware/validateIdParams')(router);
const sitesController = require('../controllers/sitesController');
const { authenticateToken } = require('../middleware/auth');
const {
  resolveWorkspaceWithRole: rwr,
  requirePermission: rp,
  requireFeature: rf,
} = require('../middleware/permissions');
const { requireOrgWideManage: orgWide } = require('../middleware/orgWideManage');

router.use(authenticateToken);

const rwrSites = [rwr, rf('sites')];

// GSC OAuth flow (callback is top-level in index.js — static URI for Google redirect).
// The connection is one per org, so these act on every workspace: they need an
// org-wide manager (owner, or accessScope 'all' with sites:manage). SPEC decision 1.
router.get('/:workspaceNumber/sites/gsc/auth-url',   ...rwrSites, rp('sites', 'manage'), orgWide, sitesController.getGscAuthUrl);
router.get('/:workspaceNumber/sites/gsc/properties',  ...rwrSites, rp('sites', 'manage'), orgWide, sitesController.listProperties);
router.get('/:workspaceNumber/sites/gsc/status',      ...rwrSites, rp('sites', 'read'),   sitesController.getConnectionStatus);
router.delete('/:workspaceNumber/sites/gsc/disconnect', ...rwrSites, rp('sites', 'manage'), orgWide, sitesController.disconnectGsc);
router.patch('/:workspaceNumber/sites/gsc/persist-data', ...rwrSites, rp('sites', 'manage'), orgWide, sitesController.updatePersistData);

// Site CRUD. Adding a site uses an org-wide property, so it is org-wide too;
// deleting a site of this workspace needs only sites:manage here (locked sites included).
router.post('/:workspaceNumber/sites',                ...rwrSites, rp('sites', 'manage'), orgWide, sitesController.createSite);
router.get('/:workspaceNumber/sites',                  ...rwrSites, rp('sites', 'read'),   sitesController.listSites);
router.get('/:workspaceNumber/sites/:siteId',          ...rwrSites, rp('sites', 'read'),   sitesController.getSite);
router.delete('/:workspaceNumber/sites/:siteId',       ...rwrSites, rp('sites', 'manage'), sitesController.deleteSite);
// L9: manual refresh / retry of one site's stored stats (at most every 5 min).
router.post('/:workspaceNumber/sites/:siteId/refresh', ...rwrSites, rp('sites', 'manage'), sitesController.refreshSite);

// Site data endpoints
router.get('/:workspaceNumber/sites/:siteId/overview',   ...rwrSites, rp('sites', 'read'), sitesController.getOverview);
router.get('/:workspaceNumber/sites/:siteId/declining',  ...rwrSites, rp('sites', 'read'), sitesController.getDeclining);
router.get('/:workspaceNumber/sites/:siteId/top-pages',  ...rwrSites, rp('sites', 'read'), sitesController.getTopPages);
router.get('/:workspaceNumber/sites/:siteId/striking-distance', ...rwrSites, rp('sites', 'read'), sitesController.getStrikingDistance);

module.exports = router;
