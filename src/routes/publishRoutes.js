const express = require('express');
const router = express.Router();
require('../middleware/validateIdParams')(router);
const publish = require('../controllers/publishController');
const oauth = require('../controllers/publishOAuthController');
const { authenticateToken } = require('../middleware/auth');
const {
  resolveWorkspaceWithRole: rwr,
  requirePermission: rp,
  requireFeature: rf,
} = require('../middleware/permissions');
const denyImpersonation = require('../middleware/denyImpersonation');
const validateBody = require('../middleware/validateBody');
const {
  createConnectionSchema,
  replaceCredentialsSchema,
  wordpressAuthorizeSchema,
  updateConnectionSchema,
  createJobSchema,
} = require('../validators/publishValidators');

// Publish (pub/SPEC.md section 5). Mounted at /api/workspace BEFORE
// workspaceRoutes. Per-route auth, so this router never touches the other
// /api/workspace routers' requests.
//   read   publish:read   (owner, admin, editor, viewer)
//   manage publish:manage (owner, admin): connect, settings, test, disconnect
//   use    publish:use    (owner, admin, editor): send articles
// Every write refuses an impersonated session (D5): support can read a
// customer's Publish pages but never write to the customer's sites. Live
// publish and schedule for editors are checked in the service
// (connection.editorsCanPublish).

const read = [authenticateToken, rwr, rf('publish'), rp('publish', 'read')];
const manage = [...read, rp('publish', 'manage'), denyImpersonation];
const use = [...read, rp('publish', 'use'), denyImpersonation];
const base = '/:workspaceNumber/publish';

router.get(`${base}/providers`, ...read, publish.listProviders);

// Connections: static segments first, so they are never read as an id.
router.get(`${base}/connections`, ...read, publish.listConnections);
router.post(`${base}/connections`, ...manage, validateBody(createConnectionSchema), publish.createConnection);
router.post(`${base}/connections/wordpress/authorize`, ...manage, validateBody(wordpressAuthorizeSchema), oauth.wordpressAuthorize);
router.get(`${base}/connections/oauth/:provider/auth-url`, ...manage, oauth.oauthAuthUrl);
router.get(`${base}/connections/:connectionId`, ...read, publish.getConnection);
router.patch(`${base}/connections/:connectionId`, ...manage, validateBody(updateConnectionSchema), publish.updateConnection);
router.put(`${base}/connections/:connectionId/credentials`, ...manage, validateBody(replaceCredentialsSchema), publish.replaceCredentials);
router.post(`${base}/connections/:connectionId/test`, ...manage, publish.testConnection);
router.get(`${base}/connections/:connectionId/destinations`, ...read, publish.getDestinations);
router.delete(`${base}/connections/:connectionId`, ...manage, publish.deleteConnection);

// Records (what each article looks like on each site).
router.get(`${base}/records`, ...read, publish.listRecords);
router.post(`${base}/records/:recordId/refresh`, ...use, publish.refreshRecord);
router.delete(`${base}/records/:recordId`, ...use, publish.unlinkRecord);

// The editor's view of one article.
router.get(`${base}/content/:contentNumber`, ...read, publish.getContentState);

// Jobs.
router.post(`${base}/jobs`, ...use, validateBody(createJobSchema), publish.createJob);
router.get(`${base}/jobs`, ...read, publish.listJobs);
router.get(`${base}/jobs/:jobId`, ...read, publish.getJob);
router.post(`${base}/jobs/:jobId/cancel`, ...use, publish.cancelJob);
router.post(`${base}/jobs/:jobId/retry`, ...use, publish.retryJob);

module.exports = router;
