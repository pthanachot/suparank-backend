/**
 * Account deletion finalisation (D5 immediate path, V-BS-10 partial, V-BS-11).
 *
 * Scrubs the User so it can no longer sign in by any route (password, Google
 * link, reset token, signup code), removes its memberships and the personal
 * org, and emails a notice to the original address. Deep erasure of org data
 * (deletionService.deleteOrgData) is still an open retention decision.
 */
const User = require('../models/User');
const Session = require('../models/Session');
const ResetToken = require('../models/ResetToken');
const VerificationCode = require('../models/VerificationCode');
const Organization = require('../models/Organization');
const OrgMember = require('../models/OrgMember');
const WorkspaceMember = require('../models/WorkspaceMember');
const Workspace = require('../models/Workspace');
const emailService = require('../utils/emailService');

/**
 * @param {object} user  User document (or lean object with _id and email)
 * @param {object} [opts]
 * @param {object|null} [opts.personalOrg]  pass when already loaded
 * @param {boolean} [opts.notify=true]  email the original address
 * @returns {Promise<{ originalEmail: string }>}
 */
async function finalizeAccountDeletion(user, { personalOrg, notify = true } = {}) {
  const originalEmail = user.email;
  const org =
    personalOrg !== undefined
      ? personalOrg
      : await Organization.findOne({ ownerId: user._id, isPersonal: true }).lean();

  await User.updateOne(
    { _id: user._id },
    {
      $set: { status: 'deleted', email: `deleted+${user._id}@invalid`, verified: false },
      $unset: {
        password: 1,
        socialAccounts: 1,
        verificationToken: 1,
        verificationExpires: 1,
        pendingEmail: 1,
        pendingEmailTokenHash: 1,
        pendingEmailExpires: 1,
        pendingEmailTokenVersion: 1,
        failedLoginAttempts: 1,
        lockUntil: 1,
      },
      $inc: { tokenVersion: 1 },
    }
  );

  await Session.deleteMany({ userId: user._id });
  await ResetToken.deleteMany({ userId: user._id });
  if (originalEmail) await VerificationCode.deleteMany({ email: String(originalEmail).toLowerCase() });

  await OrgMember.deleteMany({ userId: user._id });
  await WorkspaceMember.deleteMany({ userId: user._id });

  if (org) {
    // Search Console first (Sites fix, decision 19): revoke the Google grant
    // (shared-account rule) and delete the connection, sites, period rows and
    // GSC-derived rows while the workspace ids are still known. Never throws.
    // GA4 / Bing / IndexNow first, for the same reason (ints SPEC decision 12).
    await require('./integrationsPurge').deleteOrgIntegrations(org._id);
    await require('./gscPurge').deleteOrgGscData(org._id);
    // Members of the deleted personal org would otherwise keep a dangling
    // membership that blocks their own org self-heal.
    await OrgMember.deleteMany({ organizationId: org._id });
    await WorkspaceMember.deleteMany({ organizationId: org._id });
    await Workspace.deleteMany({ organizationId: org._id });
    await Organization.deleteOne({ _id: org._id });
  }

  if (notify && originalEmail) {
    emailService
      .sendEmail({
        to: originalEmail,
        subject: 'Your SupaRank account was deleted',
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px;">
            <h2 style="color: #111; margin-bottom: 16px;">Account deleted</h2>
            <p style="color: #555;">Your SupaRank account was deleted and you have been signed out everywhere.</p>
            <p style="color: #555; margin-top: 16px;">If you did not do this, contact <a href="mailto:support@suparank.ai">support@suparank.ai</a> right away.</p>
          </div>
        `,
      })
      .catch((err) => console.error('[account] deletion notice failed:', err.message));
  }

  return { originalEmail };
}

module.exports = { finalizeAccountDeletion };
