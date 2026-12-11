const User = require('../models/User');
const Session = require('../models/Session');
const ResetToken = require('../models/ResetToken');
const Organization = require('../models/Organization');
const Subscription = require('../models/Subscription');
const authMiddleware = require('../middleware/auth');
const { clearTierCache, paidStatusQuery } = require('../services/tierService');
const stripeService = require('../services/stripeService');
const emailService = require('../utils/emailService');
const { htmlEscape } = require('../utils/htmlEscape');
const emailChange = require('../services/emailChange');
// Module objects (not destructured) so tests can stub them.
const accountDeletion = require('../services/accountDeletion');
const emailPortal = require('./emailPortalController');
const tenantAccess = require('../services/tenantAccess');
const { isSingleEmail } = require('../validators/userValidators');
const { verifyPasswordWithBudget, LOCKED_BODY } = require('../services/passwordAttempts');

// Module-level references (not destructured) so tests can stub Stripe and mail.
const stripeClient = () => stripeService.stripe;

// D9: a session is listed as active only within this window of activity.
const SESSION_IDLE_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_LIST_LIMIT = 50;

/**
 * The org a security notice to this user is branded and sent for (D14): the
 * session's verified tenant org when pinned, else the account's home org
 * (C2), else null (platform). Never throws.
 */
async function noticeOrgId(user, req) {
  try {
    const { orgId } = await tenantAccess.accountEmailContext(user, { tenantOrgId: req?.user?.tenantOrgId || null });
    return orgId || null;
  } catch {
    return null;
  }
}

/**
 * Fire-and-forget security notice to the account address through BE-EML's
 * account_notice trigger (C1): branded with the account's home org (D14), sent
 * with its sender identity, never tenant-overridable (an agency template can
 * not drop the "if this was not you" line). The template adds the brand name
 * to the subject and the support line (hidden when the brand has none).
 *
 * @param {object} user  needs _id, email, profile.name
 * @param {object} req   the authenticated request (req.user.tenantOrgId)
 * @param {{ headline: string, message: string, note: string }} copy
 *   headline and note are plain text with no product name (escaped here);
 *   message is HTML the caller has already escaped.
 */
function sendNotice(user, req, { headline, message, note }) {
  if (!user?.email) return;
  const to = user.email;
  const userName = htmlEscape(user.profile?.name || 'there');
  (async () => {
    const orgId = await noticeOrgId(user, req);
    const emailOptions = {
      to,
      ...(orgId ? { orgId } : {}),
      data: { userName, headline: htmlEscape(headline), message, note: htmlEscape(note) },
    };
    await emailPortal.applyCustomTemplate('account_notice', emailOptions, orgId);
    if (!emailOptions.subject) {
      // The template could not be rendered: send the same words unbranded.
      emailOptions.subject = headline;
      emailOptions.html = `
        <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px;">
          <h2 style="color: #111; margin-bottom: 16px;">${htmlEscape(headline)}</h2>
          <p style="color: #555; margin-top: 16px;">${message}</p>
          <p style="color: #555; margin-top: 16px;">${htmlEscape(note)}</p>
        </div>
      `;
      delete emailOptions.data;
    }
    await emailService.sendEmail(emailOptions);
  })().catch((err) => console.error('[account] security notice failed:', err.message));
}

/**
 * Re-auth for password accounts (D4, D5, change password). Wrong guesses count
 * against the login lockout (D13): 423 ACCOUNT_LOCKED once it trips. Returns
 * null when the check passes, else { status, body } for the caller to send.
 */
async function checkCurrentPassword(user, currentPassword) {
  if (!currentPassword) {
    return { status: 400, body: { error: 'Enter your current password to continue.', code: 'PASSWORD_REQUIRED' } };
  }
  const result = await verifyPasswordWithBudget(user, currentPassword);
  if (result === 'locked') return { status: 423, body: { ...LOCKED_BODY } };
  if (result === 'wrong') {
    return { status: 400, body: { error: 'Current password is incorrect', code: 'WRONG_PASSWORD' } };
  }
  return null;
}

// ─── UPDATE PROFILE ────────────────────────────────────────────
// Body validated by updateProfileSchema (userRoutes).

const updateProfile = async (req, res) => {
  try {
    const { name, email, timezone, picture, emailNotifications, currentPassword, cancelEmailChange } = req.body;
    const user = await User.findById(req.user.userId);

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const wantsEmailChange = email !== undefined && email !== user.email;
    if ((wantsEmailChange || cancelEmailChange) && req.user?.impersonatedBy) {
      // Phase 19B: a support session must never touch the login email.
      return res.status(403).json({ error: 'Cannot change email while impersonating a user' });
    }

    if (wantsEmailChange) {
      if (!isSingleEmail(email)) {
        return res.status(400).json({ error: 'Enter a single valid email address.', code: 'INVALID_EMAIL' });
      }
      // D4: Google-only accounts set a password first (that flow proves the inbox).
      if (!user.hasPassword()) {
        return res.status(400).json({
          error: 'Set a password before changing your email.',
          code: 'SET_PASSWORD_FIRST',
        });
      }
      const reauth = await checkCurrentPassword(user, currentPassword);
      if (reauth) return res.status(reauth.status).json(reauth.body);
    }

    user.profile = user.profile || {};
    if (name !== undefined) {
      user.profile.name = name;
    }
    if (picture !== undefined) {
      // Shape and size checked by the schema (D11).
      user.profile.picture = picture === '' ? null : picture;
    }
    if (timezone !== undefined) {
      user.preferences = user.preferences || {};
      user.preferences.timezone = timezone;
      user.markModified('preferences');
    }
    if (emailNotifications !== undefined) {
      user.preferences = user.preferences || {};
      user.preferences.emailNotifications = emailNotifications;
      user.markModified('preferences');
    }
    // A new request replaces the pending one anyway; clearing first would
    // skip the request cooldown.
    if (cancelEmailChange && !wantsEmailChange) {
      emailChange.clearPendingEmail(user);
    }

    user.lastActive = new Date();

    if (wantsEmailChange) {
      try {
        // Saves the document (with the fields above) and sends both emails.
        await emailChange.requestEmailChange(user, email, req);
      } catch (err) {
        if (err instanceof emailChange.EmailChangeError) {
          return res.status(err.status).json({ error: err.message, code: err.code });
        }
        throw err;
      }
    } else {
      await user.save();
    }

    const pendingEmail = user.pendingEmail || null;
    res.json({
      id: user._id,
      email: user.email,
      name: user.profile?.name,
      picture: user.profile?.picture,
      timezone: user.preferences?.timezone,
      emailNotifications: user.preferences?.emailNotifications ?? true,
      verified: user.verified,
      // The login email only changes once the new address is confirmed.
      emailChanged: false,
      emailChangePending: wantsEmailChange,
      pendingEmail,
    });
  } catch (error) {
    console.error('Update profile error:', error);
    res.status(500).json({ error: 'Failed to update profile' });
  }
};

// ─── CHANGE PASSWORD ───────────────────────────────────────────
// Body validated by changePasswordSchema (D12: 8 chars to 72 bytes).

const changePassword = async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;

    const user = await User.findById(req.user.userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // OAuth users without password
    if (!user.hasPassword()) {
      return res.status(400).json({ error: 'You signed up with OAuth. Set a password first.' });
    }

    const reauth = await checkCurrentPassword(user, currentPassword);
    if (reauth) return res.status(reauth.status).json(reauth.body);

    user.password = newPassword; // hashed by pre-save hook
    user.failedLoginAttempts = 0;
    user.lockUntil = undefined;
    // A pending email change dies with the credential that asked for it.
    emailChange.clearPendingEmail(user);
    await user.invalidateTokens();

    // End all sessions (user must re-authenticate with new password)
    await Session.updateMany(
      { userId: user._id, status: 'active' },
      { status: 'ended' }
    );
    // Outstanding reset links would otherwise still set a password.
    await ResetToken.deleteMany({ userId: user._id });

    sendNotice(user, req, {
      headline: 'Your password was changed',
      message: 'The password on your account was just changed and every session was signed out.',
      note: 'If this was not you, reset your password from the sign-in page right away.',
    });

    res.json({ message: 'Password updated successfully' });
  } catch (error) {
    console.error('Change password error:', error);
    res.status(500).json({ error: 'Failed to change password' });
  }
};

// ─── GET SESSIONS ──────────────────────────────────────────────

/** D9 filter: active, used within 30 days, and not past its expiresAt. */
function liveSessionFilter(userId, now = new Date()) {
  return {
    userId,
    status: 'active',
    lastActivity: { $gte: new Date(now.getTime() - SESSION_IDLE_MS) },
    $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
  };
}

const getSessions = async (req, res) => {
  try {
    const now = new Date();
    const currentSessionId = req.user.sessionId;

    // End stale rows lazily (never the session making this request).
    const staleFilter = {
      userId: req.user.userId,
      status: 'active',
      $or: [
        { lastActivity: { $lt: new Date(now.getTime() - SESSION_IDLE_MS) } },
        { lastActivity: null },
        { expiresAt: { $ne: null, $lte: now } },
      ],
    };
    if (currentSessionId) staleFilter._id = { $ne: currentSessionId };
    await Session.updateMany(staleFilter, { $set: { status: 'ended' } });

    const sessions = await Session.find(liveSessionFilter(req.user.userId, now))
      .select('userAgent lastActivity createdAt updatedAt impersonatorId')
      .sort({ lastActivity: -1 })
      .limit(SESSION_LIST_LIMIT)
      .lean();

    res.json({
      sessions: sessions.map((s) => ({
        id: s._id,
        device: s.userAgent || 'Unknown device',
        lastActive: s.lastActivity || s.updatedAt,
        isCurrent: s._id.toString() === currentSessionId,
        createdAt: s.createdAt,
        impersonation: !!s.impersonatorId,
      })),
    });
  } catch (error) {
    console.error('Get sessions error:', error);
    res.status(500).json({ error: 'Failed to get sessions' });
  }
};

// ─── REVOKE SESSION ────────────────────────────────────────────

const revokeSession = async (req, res) => {
  try {
    const { sessionId } = req.params;

    const session = await Session.findOne({
      _id: sessionId,
      userId: req.user.userId,
    });

    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }

    session.status = 'ended';
    await session.save();

    res.json({ message: 'Session revoked' });
  } catch (error) {
    console.error('Revoke session error:', error);
    res.status(500).json({ error: 'Failed to revoke session' });
  }
};

// ─── DISCONNECT OAUTH ACCOUNT ──────────────────────────────────

const disconnectAccount = async (req, res) => {
  try {
    const { provider } = req.params;

    if (provider !== 'google') {
      return res.status(400).json({ error: 'Unsupported provider' });
    }

    const user = await User.findById(req.user.userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Don't allow disconnect if user has no password (would lock them out)
    if (!user.hasPassword()) {
      return res.status(400).json({
        error: 'Cannot disconnect. Set a password first to keep access to your account.',
      });
    }

    const wasLinked = !!user.socialAccounts?.[provider]?.id;
    user.socialAccounts[provider] = undefined;
    await user.save();

    if (wasLinked) {
      sendNotice(user, req, {
        headline: 'Google sign-in was removed',
        message: 'Google sign-in was disconnected from your account. You can still sign in with your email and password.',
        note: 'If this was not you, change your password and check your sign-in methods under Settings, Security.',
      });
    }

    res.json({ message: `${provider} account disconnected` });
  } catch (error) {
    console.error('Disconnect account error:', error);
    res.status(500).json({ error: 'Failed to disconnect account' });
  }
};

// ─── CONNECT OAUTH ACCOUNT ────────────────────────────────────
// Body validated by connectAccountSchema.

const connectAccount = async (req, res) => {
  try {
    const { provider } = req.params;
    const { credential } = req.body;

    if (provider !== 'google') {
      return res.status(400).json({ error: 'Unsupported provider' });
    }

    const user = await User.findById(req.user.userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    let googleData;
    try {
      googleData = await authMiddleware.verifyGoogleToken(credential);
    } catch (err) {
      return res.status(400).json({ error: 'Google sign-in could not be verified. Please try again.', code: 'INVALID_CREDENTIAL' });
    }
    if (!googleData?.googleId) {
      return res.status(400).json({ error: 'Google sign-in could not be verified. Please try again.', code: 'INVALID_CREDENTIAL' });
    }

    // Same rule as Google sign-in (D3): Google must vouch for the address.
    if (googleData.emailVerified !== true) {
      return res.status(403).json({
        error: 'This Google account has no verified email address.',
        code: 'GOOGLE_EMAIL_UNVERIFIED',
      });
    }

    // Check if this Google account is linked to another user
    const linkedElsewhere = await User.exists({
      'socialAccounts.google.id': googleData.googleId,
      _id: { $ne: user._id },
    });
    if (linkedElsewhere) {
      return res.status(409).json({ error: 'This Google account is already linked to another user' });
    }

    user.socialAccounts = user.socialAccounts || {};
    user.socialAccounts.google = {
      id: googleData.googleId,
      email: googleData.email,
      connected: new Date(),
      lastLogin: new Date(),
    };

    // Update profile picture from Google if user doesn't have one
    if (!user.profile?.picture && googleData.picture) {
      user.profile = user.profile || {};
      user.profile.picture = googleData.picture;
    }

    await user.save();

    const googleEmail = htmlEscape(googleData.email || '');
    sendNotice(user, req, {
      headline: 'Google sign-in was added',
      message: `The Google account <strong>${googleEmail}</strong> can now sign in to your account.`,
      note: 'If this was not you, disconnect it under Settings, Security and change your password.',
    });

    res.json({
      message: 'Google account connected',
      connectedProviders: user.getConnectedProviders(),
    });
  } catch (error) {
    console.error('Connect account error:', error);
    res.status(500).json({ error: 'Failed to connect account' });
  }
};

// ─── SAVE ONBOARDING ──────────────────────────────────────────
// Body validated by onboardingSchema (length and count caps).

const saveOnboarding = async (req, res) => {
  try {
    const user = await User.findById(req.user.userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const { skip, businessType, teamSize, role, interests, referralSources } = req.body;

    user.onboarding = user.onboarding || {};

    if (skip) {
      user.onboarding.skippedAt = new Date();
    } else {
      if (businessType) user.onboarding.businessType = businessType;
      if (teamSize) user.onboarding.teamSize = teamSize;
      if (role) user.onboarding.role = role;
      if (interests) user.onboarding.interests = interests;
      if (referralSources) user.onboarding.referralSources = referralSources;
      user.onboarding.completed = true;
      user.onboarding.completedAt = new Date();
    }

    await user.save();

    // Wave 1 (§4b): answers become durable segmentation properties (rollups
    // outlive the 90d raw TTL); skip is its own event so "skipped but still
    // activated" is measurable.
    const { recordObservation } = require('./observeController');
    if (skip) {
      recordObservation('onboarding_skipped', {}, req.user.userId, req.user.impersonatedBy);
    } else {
      recordObservation('onboarding_completed', {
        answers: { businessType, teamSize, role, interests, referralSources },
      }, req.user.userId, req.user.impersonatedBy);
    }

    res.json({ success: true });
  } catch (error) {
    console.error('Save onboarding error:', error);
    res.status(500).json({ error: 'Failed to save onboarding' });
  }
};

// ─── DELETE ACCOUNT ───────────────────────────────────────────
// D5. Body { currentPassword? } validated by deleteAccountSchema.

const isMissingOnStripe = (err) => err?.code === 'resource_missing' || err?.statusCode === 404;

/** D19 409 body (C11 shape plus the blocking orgs for the modal). */
function ownsOrganizationsBody(orgs) {
  return {
    error: accountDeletion.OWNS_ORGANIZATIONS_MESSAGE
      || 'You own an organization that other people still use. Transfer ownership or remove its members before you delete your account.',
    code: 'OWNS_ORGANIZATIONS',
    orgs: (orgs || []).map((o) => ({
      id: o.id,
      name: o.name,
      ...(o.reasons ? { reasons: o.reasons } : {}),
      ...(o.counts ? { counts: o.counts } : {}),
    })),
  };
}

const deleteAccount = async (req, res) => {
  try {
    const user = await User.findById(req.user.userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // D19 guard: refused while the user owns a team org, or any owned org
    // (personal included) that other people still use: members, pending
    // invites, an active custom domain or a live client subscription. Runs
    // before the password check so a 409 never confirms a guessed password.
    const { blocked, orgs: blockingOrgs } = await accountDeletion.findAccountDeletionBlockers(user._id);
    if (blocked) {
      return res.status(409).json(ownsOrganizationsBody(blockingOrgs));
    }

    if (user.hasPassword()) {
      const reauth = await checkCurrentPassword(user, req.body?.currentPassword);
      if (reauth) return res.status(reauth.status).json(reauth.body);
    }

    const personalOrg = await Organization.findOne({
      ownerId: user._id,
      isPersonal: true,
    }).lean();

    const subs = personalOrg
      ? await Subscription.find({
          organizationId: personalOrg._id,
          status: { $in: ['active', 'trialing', 'past_due', 'incomplete'] },
          stripeSubscriptionId: { $exists: true, $ne: null },
        })
      : [];
    // Deliberately NOT the D4 paid rule: a past_due plan is cancelled now
    // (below), not at period end. Its current period was never paid, and a
    // cancel_at_period_end would let Stripe keep retrying the card of an
    // account that is being deleted.
    const paid = subs.find((s) => s.status === 'active' || s.status === 'trialing');

    if (paid) {
      // Paid plan: access until period end, then the subscription.deleted
      // webhook completes the deletion. The cancel is done here, not by the client.
      if (!paid.cancelAtPeriodEnd) {
        const stripe = stripeClient();
        try {
          try {
            const stripeSub = await stripe.subscriptions.retrieve(paid.stripeSubscriptionId);
            if (stripeSub?.schedule) await stripe.subscriptionSchedules.release(stripeSub.schedule);
          } catch (err) {
            console.error('[account] schedule release before deletion cancel failed:', err.message);
          }
          await stripe.subscriptions.update(paid.stripeSubscriptionId, { cancel_at_period_end: true });
        } catch (err) {
          console.error('[account] Stripe cancel for deletion failed:', err.message);
          return res.status(503).json({
            error: 'We could not cancel your subscription with our billing provider. Nothing was changed. Please try again.',
            code: 'BILLING_UNAVAILABLE',
          });
        }
        paid.cancelAtPeriodEnd = true;
        paid.canceledAt = new Date();
        paid.cancelReason = 'account_deletion';
        await paid.save();
        clearTierCache();
      }

      await User.updateOne({ _id: user._id }, { $set: { status: 'pending_deletion' } });
      const endDate = paid.currentPeriodEnd ? new Date(paid.currentPeriodEnd).toDateString() : 'the end of your billing period';
      sendNotice(user, req, {
        headline: 'Your account is scheduled for deletion',
        message: `Your account will be deleted on ${htmlEscape(endDate)}, when your current billing period ends. Your plan will not renew. You can cancel the deletion under Settings, Security until then.`,
        note: 'If this was not you, sign in, cancel the deletion and change your password.',
      });
      console.log(`[account] Scheduled deletion for paid user=${user._id}`);
      return res.json({ status: 'pending_deletion' });
    }

    // Unpaid but live on Stripe (past_due, incomplete): stop it now so it
    // cannot keep charging a deleted account.
    for (const s of subs) {
      try {
        await stripeClient().subscriptions.cancel(s.stripeSubscriptionId);
      } catch (err) {
        if (!isMissingOnStripe(err)) {
          console.error('[account] Stripe cancel of unpaid subscription failed:', err.message);
          return res.status(503).json({
            error: 'We could not cancel your subscription with our billing provider. Nothing was changed. Please try again.',
            code: 'BILLING_UNAVAILABLE',
          });
        }
      }
      s.status = 'canceled';
      s.cancelAtPeriodEnd = false;
      s.canceledAt = new Date();
      s.cancelReason = 'account_deletion';
      await s.save();
    }
    if (subs.length) clearTierCache();

    try {
      await accountDeletion.finalizeAccountDeletion(user, { personalOrg });
    } catch (err) {
      // The D19 guard re-runs inside (someone may have joined meanwhile).
      if (err?.code === 'OWNS_ORGANIZATIONS') {
        return res.status(409).json(ownsOrganizationsBody(err.orgs || []));
      }
      throw err;
    }

    console.log(`[account] Immediately deleted user=${user._id}`);
    res.json({ status: 'deleted' });
  } catch (error) {
    console.error('Delete account error:', error);
    res.status(500).json({ error: 'Failed to delete account' });
  }
};

// ─── CANCEL DELETION ─────────────────────────────────────────

const cancelDeletion = async (req, res) => {
  try {
    const user = await User.findById(req.user.userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (user.status !== 'pending_deletion') {
      return res.status(400).json({ error: 'Account is not scheduled for deletion' });
    }

    const personalOrg = await Organization.findOne({
      ownerId: user._id,
      isPersonal: true,
    }).lean();

    // Only undo a cancellation the deletion flow made; a plan the user
    // cancelled on the Billing page stays cancelled.
    let subscriptionReactivated = false;
    if (personalOrg) {
      // D4: a plan in its past_due grace still pays for its tier.
      const sub = await Subscription.findOne({
        organizationId: personalOrg._id,
        ...paidStatusQuery(),
        cancelAtPeriodEnd: true,
        cancelReason: 'account_deletion',
        stripeSubscriptionId: { $exists: true, $ne: null },
      });
      if (sub) {
        // Stripe first: the account stays pending_deletion if this fails.
        try {
          await stripeClient().subscriptions.update(sub.stripeSubscriptionId, {
            cancel_at_period_end: false,
          });
        } catch (err) {
          console.error('[account] Failed to reactivate subscription:', err.message);
          return res.status(503).json({
            error: 'We could not resume your subscription with our billing provider. Your account is still scheduled for deletion. Please try again.',
            code: 'BILLING_UNAVAILABLE',
          });
        }
        sub.cancelAtPeriodEnd = false;
        sub.canceledAt = undefined;
        sub.cancelReason = null;
        await sub.save();
        clearTierCache();
        subscriptionReactivated = true;
      }
    }

    await User.updateOne({ _id: user._id, status: 'pending_deletion' }, { $set: { status: 'active' } });

    // Tell the UI when the plan still ends at period end (cancelled by the user).
    const subscriptionWillCancel = personalOrg
      ? !!(await Subscription.exists({
          organizationId: personalOrg._id,
          ...paidStatusQuery(),
          cancelAtPeriodEnd: true,
        }))
      : false;

    console.log(`[account] Cancelled deletion for user=${user._id} subscriptionReactivated=${subscriptionReactivated}`);
    res.json({ status: 'active', subscriptionReactivated, subscriptionWillCancel });
  } catch (error) {
    console.error('Cancel deletion error:', error);
    res.status(500).json({ error: 'Failed to cancel deletion' });
  }
};

module.exports = {
  updateProfile,
  changePassword,
  getSessions,
  revokeSession,
  disconnectAccount,
  connectAccount,
  saveOnboarding,
  deleteAccount,
  cancelDeletion,
  SESSION_IDLE_MS,
};
