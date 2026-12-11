const jwt = require('jsonwebtoken');

/**
 * wl-fix D11: a session created on a verified tenant host is pinned to that
 * org. The pin travels in the `tid` claim of both tokens (and in
 * Session.tenantOrgId, which authenticateToken compares it against). Absent on
 * platform-host tokens, so their payload is unchanged.
 */
const tenantClaim = (opts) => (opts && opts.tenantOrgId ? { tid: String(opts.tenantOrgId) } : {});

/**
 * Generate access token (3 day expiry)
 * @param {object} [opts]
 * @param {string|import('mongoose').Types.ObjectId|null} [opts.tenantOrgId]
 */
const generateAccessToken = (user, sessionId, opts = {}) => {
  return jwt.sign(
    {
      userId: user._id,
      email: user.email,
      roles: user.roles,
      sessionId,
      tokenVersion: user.tokenVersion,
      ...tenantClaim(opts),
    },
    process.env.ACCESS_TOKEN_SECRET,
    { expiresIn: '3d' }
  );
};

/**
 * Generate refresh token (30 day expiry)
 * @param {object} [opts] same as generateAccessToken
 */
const generateRefreshToken = (user, sessionId, opts = {}) => {
  return jwt.sign(
    {
      userId: user._id,
      sessionId,
      tokenVersion: user.tokenVersion,
      ...tenantClaim(opts),
    },
    process.env.REFRESH_TOKEN_SECRET,
    {
      expiresIn: '30d',
      audience: process.env.JWT_AUDIENCE || 'SupaRank',
      issuer: process.env.JWT_ISSUER || 'SupaRank',
    }
  );
};

/**
 * Generate both tokens
 * @param {object} [opts] same as generateAccessToken
 */
const generateTokens = (user, sessionId, opts = {}) => {
  return {
    accessToken: generateAccessToken(user, sessionId, opts),
    refreshToken: generateRefreshToken(user, sessionId, opts),
  };
};

/**
 * Generate a short-lived IMPERSONATION access token (Phase 19B).
 *
 * Carries the TARGET user's identity plus an `impersonatedBy` claim naming the
 * real admin. Deliberately:
 *   - short expiry (default 30m, ttlMinutes-configurable) — a support session,
 *     not a login;
 *   - NO refresh token is ever issued for it (there is no generateImpersonation-
 *     RefreshToken), so it cannot be silently extended;
 *   - same secret/HS256 as a normal access token, so authenticateToken verifies
 *     it unchanged — the `impersonatedBy` claim is what downstream guards key on
 *     (validateAdmin refuses any impersonated session).
 *   - wl-fix D11 / ISO-10: `opts.tenantOrgId` (the org the support session was
 *     started for) is carried as the `tid` claim, so the central TENANT_SCOPE
 *     checks bind the session to that org. authenticateToken checks it against
 *     the impersonation Session's organizationId.
 *
 * @param {object} [opts]
 * @param {string|import('mongoose').Types.ObjectId|null} [opts.tenantOrgId]
 */
const generateImpersonationToken = (targetUser, sessionId, impersonatorId, ttlMinutes = 30, opts = {}) => {
  return jwt.sign(
    {
      userId: targetUser._id,
      email: targetUser.email,
      roles: targetUser.roles,
      sessionId,
      tokenVersion: targetUser.tokenVersion,
      impersonatedBy: String(impersonatorId),
      ...tenantClaim(opts),
    },
    process.env.ACCESS_TOKEN_SECRET,
    { expiresIn: `${ttlMinutes}m` }
  );
};

module.exports = { generateAccessToken, generateRefreshToken, generateTokens, generateImpersonationToken };
