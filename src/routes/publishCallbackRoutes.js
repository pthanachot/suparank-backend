const express = require('express');
const router = express.Router();
const oauth = require('../controllers/publishOAuthController');
const { authenticateToken } = require('../middleware/auth');
const denyImpersonation = require('../middleware/denyImpersonation');
const validateBody = require('../middleware/validateBody');
const { oauthCallbackSchema, wordpressCallbackSchema } = require('../validators/publishValidators');

// Publish sign-in callbacks (pub/SPEC.md section 5). Mounted at /api/publish
// next to the GSC and Bing callbacks. The provider redirects the browser to
// the Next routes /api/publish/oauth/callback and
// /api/publish/wordpress/callback, which POST here with the session and the
// nonce cookie as X-Publish-Nonce.
//
// authenticateToken only, no workspace middleware: the workspace comes from
// the signed state, and the controller re-checks that the caller can still
// manage Publish there. A callback connects a site, so an impersonated
// session is refused like every other Publish write (D5). The WordPress body
// carries an application password: nothing here logs a body.

router.post('/oauth/callback', authenticateToken, denyImpersonation, validateBody(oauthCallbackSchema), oauth.oauthCallback);
router.post('/wordpress/callback', authenticateToken, denyImpersonation, validateBody(wordpressCallbackSchema), oauth.wordpressCallback);

module.exports = router;
