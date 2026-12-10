/**
 * GA4 routes, mounted at /api/workspace (GA4 SPEC "Backend API").
 *
 * Connecting, disconnecting, listing properties and linking a site act on
 * the org's one GA4 grant, so they need an org-wide manager (decision 1:
 * requireOrgWideManage, same as GSC). Reading needs sites:read. The OAuth
 * callback is the shared GET /api/gsc/callback (sitesController).
 *
 * Auth is attached per route (not router.use) so this router never touches
 * requests meant for other routers mounted at /api/workspace.
 */
const express = require('express');
const router = express.Router();
require('../middleware/validateIdParams')(router);
const ga4Controller = require('../controllers/ga4Controller');
const { authenticateToken } = require('../middleware/auth');
const {
  resolveWorkspaceWithRole: rwr,
  requirePermission: rp,
  requireFeature: rf,
} = require('../middleware/permissions');
const { requireOrgWideManage: orgWide } = require('../middleware/orgWideManage');

const base = [authenticateToken, rwr, rf('sites')];
const read = [...base, rp('sites', 'read')];
const manageOrg = [...base, rp('sites', 'manage'), orgWide];

// Connection (one per org)
router.get('/:workspaceNumber/sites/ga4/status', ...read, ga4Controller.getStatus);
router.get('/:workspaceNumber/sites/ga4/auth-url', ...manageOrg, ga4Controller.getAuthUrl);
router.delete('/:workspaceNumber/sites/ga4/disconnect', ...manageOrg, ga4Controller.disconnect);
router.get('/:workspaceNumber/sites/ga4/properties', ...manageOrg, ga4Controller.listProperties);

// Site link
router.get('/:workspaceNumber/sites/:siteId/ga4', ...read, ga4Controller.getSiteLink);
router.put('/:workspaceNumber/sites/:siteId/ga4', ...manageOrg, ga4Controller.linkSite);
router.delete('/:workspaceNumber/sites/:siteId/ga4', ...manageOrg, ga4Controller.unlinkSite);

// Data (live, cached in memory only)
router.get('/:workspaceNumber/sites/:siteId/ga4/overview', ...read, ga4Controller.getOverview);
router.get('/:workspaceNumber/sites/:siteId/ga4/ai-traffic', ...read, ga4Controller.getAiTraffic);
router.get('/:workspaceNumber/sites/:siteId/ga4/landing-pages', ...read, ga4Controller.getLandingPages);

module.exports = router;
