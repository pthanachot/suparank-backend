const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { OAuth2Client } = require('google-auth-library');
const User = require('../models/User');
const Session = require('../models/Session');
// Module object (not destructured) so tests can stub the C7 rule.
const impersonationDenylist = require('../config/impersonationDenylist');

const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

// The user doc read on every authenticated request leaves out the avatar (a
// data URL can be megabytes) and onboarding answers. /verify and /profile read
// those two separately.
const AUTH_USER_PROJECTION = '-profile.picture -onboarding';
const AUTH_SESSION_PROJECTION = 'status lastActivity tenantOrgId impersonatorId organizationId';

const IMPERSONATION_FORBIDDEN_BODY = Object.freeze({
  error: 'This action is not available during a support session.',
  code: 'IMPERSONATION_FORBIDDEN',
});

/** Full request path without the query string (routers see only their suffix in req.path). */
function requestPath(req) {
  const raw = String(req.originalUrl || (req.baseUrl || '') + (req.path || '') || req.url || '');
  return raw.split('?')[0];
}

/**
 * Contract C7 (wl-fix D29): an impersonation token never reaches the denied
 * routes. Fails closed: a broken rule refuses the request.
 */
function impersonationDenied(req) {
  try {
    return impersonationDenylist.isDeniedForImpersonation(String(req.method || 'GET').toUpperCase(), requestPath(req)) === true;
  } catch (err) {
    console.error('[auth] impersonation denylist failed:', err.message);
    return true;
  }
}

/**
 * wl-fix D11: the tenant org a token is pinned to, as a 24-hex string, or null.
 * The session row is the source of truth; a token whose `tid` claim disagrees
 * with it is refused. Returns undefined on a mismatch.
 *
 * Impersonation sessions (ISO-10, LIFE-10) are bound to the org they were
 * started for (Session.organizationId). That org is the pin whatever the
 * token says, so a support session can never act outside it. A token without
 * the claim (minted before the claim existed) still gets the session's pin.
 */
function tenantPinOf(decoded, session) {
  const claim = decoded.tid ? String(decoded.tid) : null;
  if (!decoded.sessionId) return claim; // legacy token without a session row
  if (session?.impersonatorId) {
    const bound = session.tenantOrgId || session.organizationId;
    const pin = bound ? String(bound) : null;
    if (claim && claim !== pin) return undefined;
    return pin;
  }
  const pinned = session?.tenantOrgId ? String(session.tenantOrgId) : null;
  return claim === pinned ? pinned : undefined;
}

// Session.lastActivity is written at most once per 5 minutes per session (D9).
const SESSION_ACTIVITY_THROTTLE_MS = 5 * 60 * 1000;

function touchSessionActivity(session) {
  if (!session?._id) return;
  const prev = session.lastActivity instanceof Date ? session.lastActivity.getTime() : null;
  if (prev === null) return;
  const now = Date.now();
  if (now - prev < SESSION_ACTIVITY_THROTTLE_MS) return;
  Promise.resolve()
    .then(() => Session.updateOne({ _id: session._id }, { $set: { lastActivity: new Date(now) } }).exec())
    .catch(() => {});
}

/**
 * Protect routes - verifies JWT and attaches req.user
 */
const authenticateToken = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  if (!authHeader?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Access token required' });
  }

  const token = authHeader.split(' ')[1];

  // QA B32: six routers are mounted on /api/workspace and each runs
  // router.use(authenticateToken), so one request was authenticated six
  // times (12 user reads, 6 session reads, 6 writes, all sequential). The
  // first successful pass records which token it verified on this request;
  // later passes for the SAME token reuse req.user. A different token on the
  // same request (never happens in practice) is verified from scratch.
  if (req._authenticatedToken === token && req.user) {
    if (req.user.impersonatedBy && impersonationDenied(req)) {
      return res.status(403).json({ ...IMPERSONATION_FORBIDDEN_BODY });
    }
    return next();
  }

  // Pin the algorithm to mitigate algorithm-confusion attacks
  // (e.g. forged tokens with alg: none) — never rely on the token's own header.
  jwt.verify(token, process.env.ACCESS_TOKEN_SECRET, { algorithms: ['HS256'] }, async (err, decoded) => {
    if (err) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }

    try {
      // QA B32: the user and session reads are independent, so they run in
      // parallel (one database round trip instead of two on every request).
      // The checks below are applied in the same order as before.
      const [user, session] = await Promise.all([
        User.findById(decoded.userId, AUTH_USER_PROJECTION),
        decoded.sessionId
          ? Session.findById(decoded.sessionId, AUTH_SESSION_PROJECTION, { lean: true })
          : Promise.resolve(null),
      ]);
      if (!user) {
        return res.status(401).json({ error: 'User not found' });
      }

      if (decoded.tokenVersion !== undefined && decoded.tokenVersion !== user.tokenVersion) {
        return res.status(401).json({ error: 'Token revoked, please login again' });
      }

      if (user.status !== 'active' && user.status !== 'pending_deletion') {
        return res.status(401).json({ error: 'Account is not active' });
      }

      // Check session is still active (not revoked)
      if (decoded.sessionId) {
        if (!session || session.status === 'ended') {
          return res.status(401).json({ error: 'Session has been revoked' });
        }
      }

      // D11: a token whose tenant pin disagrees with its session is refused.
      const tenantOrgId = tenantPinOf(decoded, session);
      if (tenantOrgId === undefined) {
        return res.status(401).json({ error: 'Session has been revoked' });
      }

      // C7 (D29): checked before req.user is set, so a refused request leaves
      // nothing for a later router pass to reuse.
      if (decoded.impersonatedBy && impersonationDenied(req)) {
        return res.status(403).json({ ...IMPERSONATION_FORBIDDEN_BODY });
      }

      req.user = {
        userId: new mongoose.Types.ObjectId(decoded.userId),
        // Identity comes from the DB, never the token's email claim (D1): the
        // claim is whatever user.email held when the token was minted.
        email: user.email,
        emailVerified: user.verified === true,
        status: user.status,
        roles: decoded.roles,
        sessionId: decoded.sessionId,
        tokenVersion: decoded.tokenVersion,
        // Present ONLY on an impersonation token (Phase 19B). Propagated so
        // validateAdmin can hard-block impersonated sessions from admin routes.
        impersonatedBy: decoded.impersonatedBy || null,
        // D11: the org this session is pinned to (24-hex string), or null on
        // the platform host. Central authz refuses anything outside it.
        tenantOrgId,
      };
      // The loaded doc (no picture, no onboarding), reused by /verify and
      // /profile instead of a second full read.
      req._authUserDoc = user;

      // Fire-and-forget last active update (throttled in the model)
      Promise.resolve()
        .then(() => user.updateLastActive())
        .catch(() => {});
      touchSessionActivity(session);

      req._authenticatedToken = token;
      next();
    } catch (dbError) {
      return res.status(503).json({ error: 'Service temporarily unavailable' });
    }
  });
};

/**
 * Optional auth - doesn't fail if no token
 */
const optionalAuth = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  if (!authHeader?.startsWith('Bearer ')) {
    req.user = null;
    return next();
  }

  const token = authHeader.split(' ')[1];

  jwt.verify(token, process.env.ACCESS_TOKEN_SECRET, { algorithms: ['HS256'] }, async (err, decoded) => {
    if (err) {
      req.user = null;
      return next();
    }

    try {
      // Only what is checked here: this runs for every tracking batch, and a
      // whole user can hold a picture of megabytes.
      const user = await User.findById(decoded.userId, 'status tokenVersion', { lean: true });
      if (!user || (user.status !== 'active' && user.status !== 'pending_deletion')) {
        req.user = null;
        return next();
      }

      if (decoded.tokenVersion !== undefined && decoded.tokenVersion !== user.tokenVersion) {
        req.user = null;
        return next();
      }

      req.user = {
        ...decoded,
        userId: new mongoose.Types.ObjectId(decoded.userId),
        tenantOrgId: decoded.tid ? String(decoded.tid) : null,
      };
      next();
    } catch {
      req.user = null;
      next();
    }
  });
};

/**
 * Verify Google ID token
 */
const verifyGoogleToken = async (idToken) => {
  // The library skips the audience check when it is undefined, so an unset
  // GOOGLE_CLIENT_ID would accept ID tokens minted for any app.
  if (!process.env.GOOGLE_CLIENT_ID) {
    throw new Error('GOOGLE_CLIENT_ID is not configured');
  }
  const ticket = await googleClient.verifyIdToken({
    idToken,
    audience: process.env.GOOGLE_CLIENT_ID,
  });
  const payload = ticket.getPayload();
  return {
    name: payload.name,
    email: payload.email,
    emailVerified: payload.email_verified === true,
    picture: payload.picture,
    googleId: payload.sub,
  };
};

module.exports = {
  authenticateToken,
  optionalAuth,
  verifyGoogleToken,
  AUTH_USER_PROJECTION,
  SESSION_ACTIVITY_THROTTLE_MS,
  IMPERSONATION_FORBIDDEN_BODY,
};
