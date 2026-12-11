/**
 * Publish sign-in flows (pub/SPEC.md D6, sections 4 and 5).
 *
 * Start (workspace routes, publish:manage, no impersonation):
 *   GET  /:ws/publish/connections/oauth/:provider/auth-url?shop= -> { authUrl, nonce }
 *   POST /:ws/publish/connections/wordpress/authorize { siteUrl } -> { authorizeUrl, nonce }
 * The Next proxy moves the nonce into the httpOnly publish_oauth_nonce cookie
 * (path /api/publish, 10 min) and strips it from the JSON.
 *
 * Finish (/api/publish, authenticateToken only + no impersonation; the
 * workspace comes from the signed state, and the caller must still manage
 * Publish there):
 *   POST /api/publish/oauth/callback     { code, state, shop?, hmacQuery? } + X-Publish-Nonce
 *   POST /api/publish/wordpress/callback { state, siteUrl, userLogin, password } + X-Publish-Nonce
 *   -> { success: true, provider, workspaceNumber, connectionId }
 * A failure answers { success: false, error, code } plus provider and
 * workspaceNumber once the state was verified, so the Next route can send the
 * browser back to the right page. Bodies are never logged (the WordPress one
 * carries an application password).
 */

const connectionService = require('../services/publish/connectionService');
const registry = require('../services/publish/providers');
const { toHttp, PublishError, CODES } = require('../services/publish/errors');

function actorOf(req) {
  return {
    userId: req.user.userId,
    email: req.user.email || '',
    ip: req.ip || null,
    impersonatedBy: req.user.impersonatedBy || null,
    tenantOrgId: req.user.tenantOrgId || null, // wl-fix D11: the callback re-check honors the pin
  };
}

function sendError(res, err) {
  const { status, body } = toHttp(err);
  if (body.retryAfter) res.set('Retry-After', String(body.retryAfter));
  res.set('Cache-Control', 'no-store');
  return res.status(status).json(body);
}

function sendCallbackError(res, err) {
  const { status, body } = toHttp(err);
  // Only a verified state names the flow (never a value from the request).
  if (err && err.flow) {
    body.provider = err.flow.provider;
    if (err.flow.workspaceNumber != null) body.workspaceNumber = err.flow.workspaceNumber;
  }
  res.set('Cache-Control', 'no-store');
  return res.status(status).json({ success: false, ...body });
}

/** GET /connections/oauth/:provider/auth-url?shop= -> { authUrl, nonce } */
const oauthAuthUrl = async (req, res) => {
  try {
    const { provider } = req.params;
    if (!registry.isProviderId(provider) || provider === 'wordpress') {
      throw new PublishError(CODES.NOT_FOUND, 'This platform does not connect this way.');
    }
    const shop = typeof req.query.shop === 'string' ? req.query.shop : undefined;
    // Webflow: the site to connect when the sign-in covers several.
    const siteId = typeof req.query.siteId === 'string' ? req.query.siteId : undefined;
    const out = await connectionService.beginOAuth({ workspace: req.workspace, actor: actorOf(req), provider, shop, siteId });
    res.set('Cache-Control', 'no-store');
    res.json({ authUrl: out.authUrl, nonce: out.nonce });
  } catch (err) {
    sendError(res, err);
  }
};

/** POST /connections/wordpress/authorize { siteUrl } -> { authorizeUrl, nonce } */
const wordpressAuthorize = async (req, res) => {
  try {
    const out = await connectionService.beginWordpressAuthorize({
      workspace: req.workspace, actor: actorOf(req), siteUrl: req.body.siteUrl,
    });
    res.set('Cache-Control', 'no-store');
    res.json({ authorizeUrl: out.authorizeUrl, nonce: out.nonce });
  } catch (err) {
    sendError(res, err);
  }
};

/** POST /api/publish/oauth/callback */
const oauthCallback = async (req, res) => {
  try {
    const out = await connectionService.completeOAuth({
      actor: actorOf(req), nonce: String(req.get('x-publish-nonce') || ''), body: req.body || {},
    });
    res.set('Cache-Control', 'no-store');
    res.json(out);
  } catch (err) {
    sendCallbackError(res, err);
  }
};

/** POST /api/publish/wordpress/callback */
const wordpressCallback = async (req, res) => {
  try {
    const out = await connectionService.completeWordpressAuthorize({
      actor: actorOf(req), nonce: String(req.get('x-publish-nonce') || ''), body: req.body || {},
    });
    res.set('Cache-Control', 'no-store');
    res.json(out);
  } catch (err) {
    sendCallbackError(res, err);
  }
};

module.exports = {
  oauthAuthUrl,
  wordpressAuthorize,
  oauthCallback,
  wordpressCallback,
};
