/**
 * Client Dashboard, signed in. Mounted at /api/workspace. The client link has
 * its own router (dashboardPublicRoutes).
 *
 *   read    everybody in the workspace. The role `client` gets only published
 *           dashboards in the form of the client link.
 *   use     owner, admin, editor: create, edit, copy, delete.
 *   manage  owner and admin: publish, the client link and the e-mail.
 *
 * `paid` is on the routes that write or read live numbers. List, open, delete,
 * undo of a delete, "turn the link off", "turn the e-mail off" and removing a
 * person stay open after a downgrade.
 *
 * Auth is attached per route (not router.use) so this router never touches
 * requests meant for other routers mounted at /api/workspace. Fixed paths are
 * declared before /:dashboardId.
 */
const express = require('express');
const router = express.Router();
require('../middleware/validateIdParams')(router);
const c = require('../controllers/clientDashboardController');
const mail = require('../controllers/dashboardMailController');
const { authenticateToken } = require('../middleware/auth');
const { resolveWorkspaceWithRole, requirePermission, requireFeature } = require('../middleware/permissions');
const paid = require('../middleware/requirePaidPlan');

const base = [authenticateToken, resolveWorkspaceWithRole, requireFeature('clientDashboards')];
const read = [...base, requirePermission('dashboards', 'read')];
const use = [...base, requirePermission('dashboards', 'use')];
const manage = [...base, requirePermission('dashboards', 'manage')];

const P = '/:workspaceNumber/client-dashboards';

router.get(P, ...read, c.list);
router.post(P, ...use, paid, c.create);
router.get(`${P}/catalog`, ...read, c.getCatalog);
router.post(`${P}/preview-data`, ...use, paid, c.previewData);

router.get(`${P}/:dashboardId`, ...read, c.get);
router.patch(`${P}/:dashboardId`, ...use, paid, c.save);
router.delete(`${P}/:dashboardId`, ...use, c.remove);
router.post(`${P}/:dashboardId/restore`, ...use, c.restore);
router.post(`${P}/:dashboardId/duplicate`, ...use, paid, c.duplicate);
router.post(`${P}/:dashboardId/discard`, ...use, paid, c.discard);
router.post(`${P}/:dashboardId/data`, ...read, paid, c.data);

router.post(`${P}/:dashboardId/publish`, ...manage, paid, c.publish);
router.post(`${P}/:dashboardId/share`, ...manage, paid, c.createShare);
router.patch(`${P}/:dashboardId/share`, ...manage, paid, c.updateShare);
router.delete(`${P}/:dashboardId/share`, ...manage, c.revokeShare);
router.post(`${P}/:dashboardId/share/restore`, ...manage, paid, c.restoreShare);
router.post(`${P}/:dashboardId/share/rotate`, ...manage, paid, c.rotateShare);

const paidUnlessOff = (req, res, next) => (req.body && req.body.on === false ? next() : paid(req, res, next));
router.get(`${P}/:dashboardId/mail`, ...manage, mail.get);
router.patch(`${P}/:dashboardId/mail`, ...manage, paidUnlessOff, mail.save);
router.post(`${P}/:dashboardId/mail/preview`, ...manage, paid, mail.preview);
router.post(`${P}/:dashboardId/mail/test`, ...manage, paid, mail.sendTest);
router.post(`${P}/:dashboardId/mail/people`, ...manage, paid, mail.addPerson);
router.delete(`${P}/:dashboardId/mail/people/:personId`, ...manage, mail.removePerson);

module.exports = router;
