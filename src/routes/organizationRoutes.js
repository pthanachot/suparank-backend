const express = require('express');
const router = express.Router();
require('../middleware/validateIdParams')(router);
const organizationController = require('../controllers/organizationController');
const { authenticateToken } = require('../middleware/auth');
const denyImpersonation = require('../middleware/denyImpersonation');

// All organization routes require authentication
router.use(authenticateToken);

router.get('/', organizationController.listOrganizations);
router.post('/', organizationController.createOrganization);
router.get('/:orgId', organizationController.getOrganization);
router.put('/:orgId', organizationController.updateOrganization);
// wl-fix D29: a support (impersonation) session never deletes an org. The
// central denylist (contract C7) covers this too; this keeps the route safe
// on its own.
router.delete('/:orgId', denyImpersonation, organizationController.deleteOrganization);

module.exports = router;
