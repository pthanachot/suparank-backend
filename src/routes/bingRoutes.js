const express = require('express');
const router = express.Router();
require('../middleware/validateIdParams')(router);
const bing = require('../controllers/bingController');
const { authenticateToken } = require('../middleware/auth');
const {
  resolveWorkspaceWithRole: rwr,
  requirePermission: rp,
  requireFeature: rf,
} = require('../middleware/permissions');
const { requireOrgWideManage: orgWide } = require('../middleware/orgWideManage');

// Bing Webmaster Tools (ints/SPEC.md). Mounted at /api/workspace.
// The connection (Microsoft OAuth grant or API key) is one per org and a site
// link uses it, so connecting / disconnecting and linking / unlinking a site
// are org-wide actions (owner, or
// accessScope 'all' with sites:manage). Reading needs sites:read.

const rwrSites = [authenticateToken, rwr, rf('sites')];
const manageOrg = [...rwrSites, rp('sites', 'manage'), orgWide];
const read = [...rwrSites, rp('sites', 'read')];

// Org-level (static segments first, so "bing" is never read as a site id).
router.get('/:workspaceNumber/sites/bing/status',        ...read, bing.getStatus);
// Microsoft OAuth consent URL (+ nonce for the Next proxy's cookie). The
// callback is GET /api/bing/callback, mounted in index.js next to the GSC one.
router.get('/:workspaceNumber/sites/bing/auth-url',      ...manageOrg, bing.getAuthUrl);
router.put('/:workspaceNumber/sites/bing/connection',    ...manageOrg, bing.saveConnection);
router.delete('/:workspaceNumber/sites/bing/connection', ...manageOrg, bing.deleteConnection);
router.get('/:workspaceNumber/sites/bing/sites',         ...manageOrg, bing.listSites);

// Per site.
router.get('/:workspaceNumber/sites/:siteId/bing',          ...read, bing.getSiteLink);
router.put('/:workspaceNumber/sites/:siteId/bing',          ...manageOrg, bing.linkSite);
router.delete('/:workspaceNumber/sites/:siteId/bing',       ...manageOrg, bing.unlinkSite);
router.get('/:workspaceNumber/sites/:siteId/bing/overview', ...read, bing.getOverview);
router.get('/:workspaceNumber/sites/:siteId/bing/queries',  ...read, bing.getQueries);
router.get('/:workspaceNumber/sites/:siteId/bing/pages',    ...read, bing.getPages);
router.get('/:workspaceNumber/sites/:siteId/bing/crawl',    ...read, bing.getCrawl);
router.get('/:workspaceNumber/sites/:siteId/bing/quota',    ...read, bing.getQuota);

module.exports = router;
