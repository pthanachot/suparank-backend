/**
 * One presenter for the user object every auth response returns (contract C2):
 * signup, login, Google sign-in, refresh, verify and profile. Before this the
 * object was hand-built in seven handlers and drifted (verify and refresh had
 * no `status`, so the pending-deletion banner vanished after a reload).
 */

// Users created before the onboarding feature are treated as onboarded.
const ONBOARDING_LAUNCH = new Date('2026-05-15T00:00:00Z');

function isOnboardingDone(user, onboarding = user?.onboarding) {
  if (onboarding?.completed || onboarding?.skippedAt) return true;
  if (user?.createdAt && new Date(user.createdAt) < ONBOARDING_LAUNCH) return true;
  return false;
}

function connectedProviders(user) {
  if (typeof user?.getConnectedProviders === 'function') return user.getConnectedProviders();
  const providers = [];
  if (user?.socialAccounts?.google?.id) providers.push('google');
  if (user?.password) providers.push('email');
  return providers;
}

function pendingEmailOf(user) {
  if (!user?.pendingEmail) return null;
  const exp = user.pendingEmailExpires ? new Date(user.pendingEmailExpires).getTime() : null;
  if (exp !== null && exp <= Date.now()) return null;
  return user.pendingEmail;
}

/**
 * @param {object} user  User document or lean object.
 * @param {object} [extras]
 * @param {*} [extras.activeWorkspaceId]  Overrides user.activeWorkspaceId (set
 *   by bootstrap or invite acceptance after the in-memory doc was loaded).
 * @param {string|null} [extras.picture]  Overrides user.profile.picture (when
 *   the caller loaded the user without it).
 * @param {object} [extras.onboarding]  Overrides user.onboarding (same reason).
 * @param {boolean} [extras.includeCreatedAt]  Profile only.
 */
function toAuthUser(user, extras = {}) {
  const google = user.socialAccounts?.google;
  const picture = Object.prototype.hasOwnProperty.call(extras, 'picture') ? extras.picture : user.profile?.picture;
  const onboarding = Object.prototype.hasOwnProperty.call(extras, 'onboarding') ? extras.onboarding : user.onboarding;
  const out = {
    id: user._id,
    userId: user.userId,
    email: user.email,
    name: user.profile?.name,
    picture: picture ?? undefined,
    timezone: user.preferences?.timezone,
    emailNotifications: user.preferences?.emailNotifications ?? true,
    verified: user.verified === true,
    status: user.status || 'active',
    connectedProviders: connectedProviders(user),
    socialAccounts: {
      google: google ? { email: google.email, connected: !!google.id } : null,
    },
    activeWorkspaceId: extras.activeWorkspaceId || user.activeWorkspaceId || null,
    onboardingCompleted: isOnboardingDone(user, onboarding),
    // wl-fix D13: the account was created through an org invite. The
    // onboarding gate skips such users and the "not part of any
    // organization" page reads it. Accounts that predate the field are
    // backfilled at login (tenantAccess.healOrgOnLogin).
    joinedViaInvite: user.joinedViaInvite === true,
    pendingEmail: pendingEmailOf(user),
  };
  if (extras.includeCreatedAt) out.createdAt = user.createdAt;
  return out;
}

module.exports = { toAuthUser, isOnboardingDone, ONBOARDING_LAUNCH };
