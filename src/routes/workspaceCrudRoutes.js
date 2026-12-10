const express = require('express');
const router = express.Router();
require('../middleware/validateIdParams')(router);
const workspaceController = require('../controllers/workspaceController');
const { authenticateToken } = require('../middleware/auth');
const denyImpersonation = require('../middleware/denyImpersonation');

router.use(authenticateToken);

router.get('/', workspaceController.listWorkspaces);
router.post('/', workspaceController.createWorkspace);
// Lock checks for update and activate run INSIDE the handlers, after the role
// check (ISO-16: an outsider must not learn whether a workspace exists or is
// locked, and D27: the client-billing lock blocks the client role only).
router.put('/:workspaceId', workspaceController.updateWorkspace);
router.get('/:workspaceId/content-summary', workspaceController.getContentSummary);
router.delete('/:workspaceId', workspaceController.deleteWorkspace);
router.put('/:workspaceId/activate', workspaceController.setActiveWorkspace);
// Moving a workspace between orgs is never done by a support session.
router.put('/:workspaceId/move', denyImpersonation, workspaceController.moveWorkspace);
router.get('/:workspaceId/members', workspaceController.getMembers);
// Retired legacy members[] writes: 410 LEGACY_MEMBERS_RETIRED (wl-fix D2).
router.post('/:workspaceId/members', workspaceController.addMember);
router.delete('/:workspaceId/members/:memberId', workspaceController.removeMember);

module.exports = router;
