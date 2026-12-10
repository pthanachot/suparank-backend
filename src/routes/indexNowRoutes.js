const express = require('express');
const router = express.Router();
require('../middleware/validateIdParams')(router);
const indexNowController = require('../controllers/indexNowController');
const { authenticateToken } = require('../middleware/auth');
const {
  resolveWorkspaceWithRole: rwr,
  requirePermission: rp,
  requireFeature: rf,
} = require('../middleware/permissions');

// IndexNow for one site (ints/SPEC.md decisions 1, 10, 11). Mounted at
// /api/workspace in index.js. Reading needs sites:read; set-up, the key-file
// check, settings, manual submit and removal need sites:manage in this
// workspace (not org-wide: the key belongs to the site, not to the org).

const rwrSites = [authenticateToken, rwr, rf('sites')];
const read = rp('sites', 'read');
const manage = rp('sites', 'manage');
const base = '/:workspaceNumber/sites/:siteId/indexnow';

router.get(base,                    ...rwrSites, read,   indexNowController.getStatus);
router.post(`${base}/setup`,        ...rwrSites, manage, indexNowController.setup);
router.post(`${base}/verify`,       ...rwrSites, manage, indexNowController.verify);
router.patch(base,                  ...rwrSites, manage, indexNowController.updateSettings);
router.post(`${base}/submit`,       ...rwrSites, manage, indexNowController.submit);
router.get(`${base}/submissions`,   ...rwrSites, read,   indexNowController.listSubmissions);
router.delete(base,                 ...rwrSites, manage, indexNowController.remove);

module.exports = router;
