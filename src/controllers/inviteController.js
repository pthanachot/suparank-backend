const User = require('../models/User');
const Organization = require('../models/Organization');
const Invite = require('../models/Invite');
const inviteService = require('../services/inviteService');
const auditService = require('../services/auditService');

// wl-fix D11 / C11: same body as permissions.TENANT_SCOPE_BODY.
const TENANT_SCOPE_BODY = Object.freeze({
  error: 'This belongs to another organization. It is not available on this site.',
  code: 'TENANT_SCOPE',
});

function outsideTenant(req, orgId) {
  const tenantOrgId = req.user?.tenantOrgId;
  return Boolean(tenantOrgId) && String(tenantOrgId) !== String(orgId);
}

/**
 * Contract C10: the brand an invitee sees before they have an account.
 * The inviting org's brand while it is white-label entitled (D5), has a custom
 * brand and the whiteLabel flag is live, else the platform brand.
 * brandService.getBrandForOrg already applies D6 to a custom brand (no product
 * name -> the org name, no support email -> '', no legal links -> ''), so the
 * fields are passed through. Only display-safe fields. Fails closed to the
 * platform brand.
 */
const BRAND_FIELDS = ['productName', 'logoUrl', 'logoIconUrl', 'faviconUrl', 'primaryColor', 'termsUrl', 'privacyUrl', 'supportEmail'];

function brandShape(b, isCustom) {
  const out = { isCustom: Boolean(isCustom) };
  for (const f of BRAND_FIELDS) out[f] = typeof b?.[f] === 'string' ? b[f] : '';
  if (!out.productName) out.productName = isCustom ? 'Your workspace' : 'SupaRank';
  return out;
}

async function inviteBrand(orgId) {
  const brandService = require('../services/brandService');
  try {
    const { brand } = await brandService.getBrandForOrg(orgId);
    return brandShape(brand, brand?.isCustom === true);
  } catch (err) {
    console.error('[invite] brand lookup failed, using platform brand:', err.message);
    try {
      return brandShape(await brandService.getPlatformBrand(), false);
    } catch {
      return brandShape({ productName: 'SupaRank', primaryColor: '#2B5BE8' }, false);
    }
  }
}

/** domainService.resolveBaseUrl that never throws ('' on failure). */
async function inviteAppUrl(orgId) {
  try {
    return (await require('../services/domainService').resolveBaseUrl(orgId)) || '';
  } catch (err) {
    console.error('[invite] base URL lookup failed:', err.message);
    return '';
  }
}

/**
 * AUTH-1 / D13: an existing account that owns no org and joins one by invite
 * is an invited user. It skips the platform onboarding questionnaire and is
 * never given a platform org by the self-heal. Best effort: the membership is
 * already saved, so a failure here is logged, not returned.
 * @returns {Promise<boolean>} true when the account is (now) invite-joined
 */
async function markJoinedViaInvite(userId) {
  try {
    if (await Organization.exists({ ownerId: userId })) return false;
    await User.updateOne({ _id: userId }, { $set: { joinedViaInvite: true } });
    await User.updateOne(
      { _id: userId, 'onboarding.completed': { $ne: true }, 'onboarding.skippedAt': null },
      { $set: { 'onboarding.skippedAt': new Date() } }
    );
    return true;
  } catch (err) {
    console.error('[invite] could not mark the account as invite-joined:', err.message);
    return false;
  }
}

// ─── LOOKUP INVITE ───────────────────────────────────────────────
// GET /api/invites/lookup?token=...   (public — the token IS the auth)
// Powers the /accept-invite page before the user is logged in.

const INVITE_NOT_FOUND_BODY = Object.freeze({ error: 'This invite is invalid or has expired' });

const lookupInvite = async (req, res) => {
  try {
    const invite = await inviteService.findValidInvite(req.query?.token);
    if (!invite) {
      return res.status(404).json({ ...INVITE_NOT_FOUND_BODY });
    }

    // R5-4 / D11: on a verified tenant host (the x-tenant-host header the Next
    // proxy sets from the validated host, contract C8) only that tenant's
    // invites exist. Another org's invite answers exactly like an unknown
    // token, so its name and brand are never painted on the agency's domain.
    // A failed tenant lookup is a 503, never a guess (D11b).
    const { tenant, failed } = await require('../services/tenantAccess').resolveTenantStrict(req);
    if (failed) {
      return res.status(503).json({
        error: 'We could not check this address. Try again in a moment.',
        code: 'TENANT_LOOKUP_FAILED',
      });
    }
    if (tenant && String(tenant.orgId) !== String(invite.organizationId)) {
      return res.status(404).json({ ...INVITE_NOT_FOUND_BODY });
    }

    const org = await Organization.findById(invite.organizationId).select('name').lean();
    if (!org) {
      return res.status(404).json({ error: 'This invite is invalid or has expired' });
    }
    const userExists = !!(await User.exists({ email: invite.email }));
    const appUrl = await inviteAppUrl(org._id);
    // SPEC-ASSETS: an uploaded logo is a same-origin path; the invite page
    // keeps https links only, so it gets the absolute URL on the org's host.
    const brand = require('../services/brandService').withAbsoluteLogos(await inviteBrand(org._id), appUrl || null);

    res.json({
      email: invite.email,
      orgName: org.name || 'an organization',
      organizationId: org._id,
      role: invite.role,
      accessScope: invite.accessScope,
      workspaceCount: invite.workspaceIds.length,
      userExists,
      expiresAt: invite.expiresAt,
      brand,
      // AUTH-11: the base URL the inviting org's people use (its live custom
      // domain while entitled, else the platform). The accept page can move
      // an invite opened on another host there.
      appUrl,
    });
  } catch (error) {
    console.error('Lookup invite error:', error);
    res.status(500).json({ error: 'Failed to look up invite' });
  }
};

function acceptErrorResponse(res, error) {
  if (error.code === 'INVITE_ORG_GONE') {
    res.status(410).json({ error: error.message, code: 'INVITE_ORG_GONE' });
    return true;
  }
  // R2-7: an undelivered (sendFailed) invite whose seat was taken meanwhile.
  if (error.code === 'INVITE_NO_CAPACITY') {
    res.status(409).json({ error: error.message, code: 'INVITE_NO_CAPACITY' });
    return true;
  }
  return false;
}

function acceptedBody(result, user, joinedViaInvite = false) {
  return {
    organization: { _id: result.org._id, name: result.org.name },
    alreadyMember: result.alreadyMember,
    activeWorkspaceId: result.workspace?._id || user.activeWorkspaceId || null,
    // D13: true when this account owns no org, so onboarding is skipped.
    joinedViaInvite,
  };
}

// ─── ACCEPT INVITE ───────────────────────────────────────────────
// POST /api/invites/accept  (authenticated)  Body: { token }
// For logged-in users; signup-time acceptance lives in authController.

const acceptInvite = async (req, res) => {
  try {
    const invite = await inviteService.findValidInvite(req.body?.token);
    if (!invite) {
      return res.status(404).json({ error: 'This invite is invalid or has expired' });
    }
    if (outsideTenant(req, invite.organizationId)) {
      return res.status(403).json({ ...TENANT_SCOPE_BODY });
    }

    const user = await User.findById(req.user.userId).select('email activeWorkspaceId').lean();
    if (!user || user.email !== invite.email) {
      return res.status(403).json({
        error: 'This invite was sent to a different email address. Log in with the invited email to accept it.',
        code: 'INVITE_EMAIL_MISMATCH',
      });
    }

    const result = await inviteService.acceptInvite(invite, user);
    const joined = await markJoinedViaInvite(user._id);
    res.json(acceptedBody(result, user, joined));
  } catch (error) {
    if (acceptErrorResponse(res, error)) return;
    console.error('Accept invite error:', error);
    res.status(500).json({ error: 'Failed to accept invite' });
  }
};

// ─── MY PENDING INVITES (D17 in-app consent) ─────────────────────
// GET  /api/invites/mine
// POST /api/invites/mine/:inviteId/accept
// POST /api/invites/mine/:inviteId/decline
// Invites addressed to the caller's verified login email. Accepting here is the
// same consent as clicking the emailed link: the invite names this address and
// the account has proven it owns it.

async function loadVerifiedCaller(req, res) {
  const user = await User.findById(req.user.userId).select('email verified status activeWorkspaceId').lean();
  if (!user || user.status !== 'active') {
    res.status(403).json({ error: 'Your account cannot accept invites right now.' });
    return null;
  }
  if (user.verified !== true) {
    res.status(403).json({ error: 'Verify your email address first.', code: 'EMAIL_NOT_VERIFIED' });
    return null;
  }
  return user;
}

const listMyInvites = async (req, res) => {
  try {
    const user = await User.findById(req.user.userId).select('email verified').lean();
    if (!user || user.verified !== true) return res.json({ invites: [] });
    const invites = await inviteService.listPendingInvitesForUser(user, {
      tenantOrgId: req.user.tenantOrgId || null,
    });
    res.json({ invites });
  } catch (error) {
    console.error('List my invites error:', error);
    res.status(500).json({ error: 'Failed to load invites' });
  }
};

const acceptMyInvite = async (req, res) => {
  try {
    const user = await loadVerifiedCaller(req, res);
    if (!user) return;
    const invite = await inviteService.findPendingInviteForEmail(req.params.inviteId, user.email);
    if (!invite) {
      return res.status(404).json({ error: 'This invite is invalid or has expired' });
    }
    if (outsideTenant(req, invite.organizationId)) {
      return res.status(403).json({ ...TENANT_SCOPE_BODY });
    }
    const result = await inviteService.acceptInvite(invite, user);
    const joined = await markJoinedViaInvite(user._id);
    res.json(acceptedBody(result, user, joined));
  } catch (error) {
    if (acceptErrorResponse(res, error)) return;
    console.error('Accept my invite error:', error);
    res.status(500).json({ error: 'Failed to accept invite' });
  }
};

const declineMyInvite = async (req, res) => {
  try {
    const user = await loadVerifiedCaller(req, res);
    if (!user) return;
    // R2-8 / D11: a tenant-pinned session sees only the tenant's invites
    // (listMyInvites filters, acceptMyInvite refuses), so it cannot decline
    // another org's invite either.
    const found = await Invite.findOne({ _id: req.params.inviteId, email: user.email }).select('organizationId').lean();
    if (!found) {
      return res.status(404).json({ error: 'This invite is invalid or has expired' });
    }
    if (outsideTenant(req, found.organizationId)) {
      return res.status(403).json({ ...TENANT_SCOPE_BODY });
    }
    const invite = await Invite.findOneAndDelete({ _id: found._id, email: user.email, organizationId: found.organizationId });
    if (!invite) {
      return res.status(404).json({ error: 'This invite is invalid or has expired' });
    }
    auditService.record({
      organizationId: invite.organizationId,
      userId: user._id,
      actorEmail: user.email,
      action: 'invite.decline',
      resourceId: invite._id,
      meta: { email: user.email, role: invite.role },
    });
    res.json({ message: 'Invite declined' });
  } catch (error) {
    console.error('Decline invite error:', error);
    res.status(500).json({ error: 'Failed to decline invite' });
  }
};

module.exports = {
  lookupInvite,
  acceptInvite,
  listMyInvites,
  acceptMyInvite,
  declineMyInvite,
  _inviteBrand: inviteBrand,
};
