/**
 * Account deletion finalisation (D5 immediate path, V-BS-10 partial, V-BS-11).
 *
 * Scrubs the User so it can no longer sign in by any route (password, Google
 * link, reset token, signup code), removes its memberships and the personal
 * org, and emails a notice to the original address. Deep erasure of org data
 * (deletionService.deleteOrgData) is still an open retention decision.
 *
 * wl-fix:
 *  - D19 guard: findAccountDeletionBlockers lists the owned orgs that other
 *    people still use (members, pending invites, an active custom domain, a
 *    live client subscription) plus every non-personal owned org. Deletion
 *    is refused while any exist. finalizeAccountDeletion re-checks it (the
 *    webhook path finalizes weeks after the request, and people can join in
 *    between) and throws a 409 OWNS_ORGANIZATIONS error without changing
 *    anything.
 *  - D20: the personal org goes through orgTeardown.teardownOrganization
 *    (report links, domains, sender domain, brand, invites, client billing)
 *    before its rows are deleted.
 *  - LIFE-4: WorkspaceMember rows of a workspace that moved to another org
 *    are never deleted with this org.
 *  - D14: the notice carries the user's home brand (C2 resolveAccountBrandOrg).
 *    It goes through BE-EML's account_notice trigger (C1, not tenant
 *    overridable): the subject is prefixed with the brand name and the support
 *    line is hidden for a custom brand without a support email.
 *  - CRT-3: every other org the user belonged to gets the connector departure
 *    notice (connectorDeparture) when the user had connected its Search
 *    Console, GA4 or Bing account.
 *
 * Privacy retention (P17): a deleted row keeps only the repeat-signup signals
 * (emailCanonicalHash and signupDeviceId) and its deletion time (deletedAt).
 * The Privacy page promises those signals go 12 months after deletion:
 * purgeExpiredDeletedAccountSignals removes them, run daily from src/index.js.
 */
const User = require('../models/User');
const Session = require('../models/Session');
const ResetToken = require('../models/ResetToken');
const VerificationCode = require('../models/VerificationCode');
const Organization = require('../models/Organization');
const OrgMember = require('../models/OrgMember');
const WorkspaceMember = require('../models/WorkspaceMember');
const Workspace = require('../models/Workspace');
const Invite = require('../models/Invite');
const Domain = require('../models/Domain');
const ClientSubscription = require('../models/ClientSubscription');
const emailService = require('../utils/emailService');
const { htmlEscape, subjectSafe } = require('../utils/htmlEscape');

const OWNS_ORGANIZATIONS_MESSAGE =
  'You own an organization that other people still use. Transfer ownership or remove its members before you delete your account.';

// A client subscription that still exists in Stripe (clientBilling.LIVE_STATUSES,
// BE-SAAS: Connect 'unpaid' is its own status and still bills on retry).
const LIVE_CLIENT_SUB = ['active', 'trialing', 'past_due', 'incomplete', 'paused', 'unpaid'];

/**
 * D19: the owned orgs that block account deletion.
 * @returns {Promise<{ blocked: boolean, orgs: Array<{ id, name, isPersonal, reasons: string[], counts: object }> }>}
 */
async function findAccountDeletionBlockers(userId) {
  const owned = await Organization.find({ ownerId: userId }).select('_id name isPersonal').lean();
  const now = new Date();
  const orgs = [];
  for (const o of owned) {
    // R2-3: only active OrgMember rows count as people who use the org (D19).
    // A per-workspace grant gives access only together with an active
    // OrgMember row (permissions.resolveWorkspaceAccess), so a grant without
    // one is a dead leftover (for example of a user an admin deleted before
    // this pass). It must not block, since nobody can remove it from the
    // Members page. A live grant's user is already counted here.
    const [members, invites, domains, clientSubs] = await Promise.all([
      OrgMember.countDocuments({ organizationId: o._id, userId: { $ne: userId }, status: 'active' }),
      Invite.countDocuments({ organizationId: o._id, expiresAt: { $gt: now } }),
      Domain.countDocuments({ organizationId: o._id, status: 'active' }),
      ClientSubscription.countDocuments({ organizationId: o._id, status: { $in: LIVE_CLIENT_SUB } }),
    ]);
    const reasons = [];
    // Existing rule: only the personal org is removed with the account, so a
    // team org always needs a transfer or a delete first.
    if (o.isPersonal !== true) reasons.push('team_org');
    if (members > 0) reasons.push('members');
    if (invites > 0) reasons.push('pending_invites');
    if (domains > 0) reasons.push('custom_domain');
    if (clientSubs > 0) reasons.push('client_subscriptions');
    if (reasons.length) {
      orgs.push({
        id: o._id,
        name: o.name,
        isPersonal: o.isPersonal === true,
        reasons,
        counts: { members, invites, domains, clientSubscriptions: clientSubs },
      });
    }
  }
  return { blocked: orgs.length > 0, orgs };
}

function _blockedError(orgs) {
  const err = new Error(OWNS_ORGANIZATIONS_MESSAGE);
  err.status = 409;
  err.code = 'OWNS_ORGANIZATIONS';
  err.orgs = orgs.map((o) => ({ id: o.id, name: o.name, reasons: o.reasons, counts: o.counts }));
  return err;
}

/** D14 brand for the notice. Resolved BEFORE memberships go. Never throws. */
async function _noticeBrand(userId, tenantOrgId = null) {
  try {
    const brandService = require('./brandService');
    const orgId = await brandService.resolveAccountBrandOrg(userId, { tenantOrgId });
    const { brand } = await brandService.getBrandForOrg(orgId || null);
    return { orgId: orgId || null, brand: brand || null };
  } catch (err) {
    console.error('[account] notice brand lookup failed:', err.message);
    return { orgId: null, brand: null };
  }
}

const NOTICE_HEADLINE = 'Your account was deleted';
const NOTICE_MESSAGE = 'Your account was deleted. You have been signed out everywhere.';

/** Has a support address the email may show (D6: never SupaRank's for a custom brand). */
function _hasSupport(brand) {
  if (!brand) return true; // platform: support@suparank.ai
  if (brand.isCustom === true) return Boolean(String(brand.supportEmail || '').trim());
  return true;
}

/**
 * The deletion notice through the account_notice trigger (C1). Falls back to
 * the inline HTML when the template cannot be rendered. Never throws.
 */
async function _sendDeletionNotice(to, userName, notice) {
  const note = _hasSupport(notice.brand)
    ? 'If you did not do this, contact us right away.'
    : 'If you did not do this, contact your account provider right away.';
  const emailOptions = {
    to,
    ...(notice.orgId && { orgId: notice.orgId }),
    data: {
      userName: htmlEscape(userName || 'there'),
      headline: htmlEscape(NOTICE_HEADLINE),
      message: htmlEscape(NOTICE_MESSAGE),
      note: htmlEscape(note),
    },
  };
  try {
    const { applyCustomTemplate } = require('../controllers/emailPortalController');
    await applyCustomTemplate('account_notice', emailOptions, notice.orgId || null);
  } catch (err) {
    console.error('[account] deletion notice template failed:', err.message);
  }
  if (!emailOptions.subject || !emailOptions.html) {
    const product = (notice.brand && notice.brand.productName) || 'SupaRank';
    delete emailOptions.data;
    emailOptions.subject = subjectSafe(`Your ${product} account was deleted`);
    emailOptions.html = _deletionNoticeHtml(notice.brand);
  }
  emailOptions.subject = subjectSafe(emailOptions.subject);
  return emailService.sendEmail(emailOptions);
}

function _deletionNoticeHtml(brand) {
  const product = htmlEscape((brand && brand.productName) || 'SupaRank');
  const support = brand ? String(brand.supportEmail || '').trim() : 'support@suparank.ai';
  const contact = support
    ? `<p style="color: #555; margin-top: 16px;">If you did not do this, contact <a href="mailto:${htmlEscape(support)}">${htmlEscape(support)}</a> right away.</p>`
    : '<p style="color: #555; margin-top: 16px;">If you did not do this, contact your account provider right away.</p>';
  return `
          <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px;">
            <h2 style="color: #111; margin-bottom: 16px;">Account deleted</h2>
            <p style="color: #555;">Your ${product} account was deleted and you have been signed out everywhere.</p>
            ${contact}
          </div>
        `;
}

/**
 * @param {object} user  User document (or lean object with _id and email)
 * @param {object} [opts]
 * @param {object|null} [opts.personalOrg]  pass when already loaded
 * @param {boolean} [opts.notify=true]  email the original address
 * @param {boolean} [opts.skipGuard=false]  only for callers that ran the D19 guard in the same request
 * @param {string|null} [opts.tenantOrgId]  the request's verified tenant org (D14), when there is a request
 * @returns {Promise<{ originalEmail: string, teardown: object|null }>}
 * @throws {Error} code OWNS_ORGANIZATIONS (status 409) when the D19 guard blocks; nothing is changed
 */
async function finalizeAccountDeletion(user, { personalOrg, notify = true, skipGuard = false, tenantOrgId = null } = {}) {
  if (!skipGuard) {
    const { blocked, orgs } = await findAccountDeletionBlockers(user._id);
    if (blocked) throw _blockedError(orgs);
  }

  const originalEmail = user.email;
  const org =
    personalOrg !== undefined
      ? personalOrg
      : await Organization.findOne({ ownerId: user._id, isPersonal: true }).lean();

  // D14: decide the brand while the memberships still exist.
  const notice = notify && originalEmail ? await _noticeBrand(user._id, tenantOrgId) : null;
  // CRT-3: the orgs the user belonged to (other than the personal org that
  // goes with the account), read before the memberships are deleted.
  const departedOrgIds = await _memberOrgIds(user._id, org ? org._id : null);
  let userName = '';
  try {
    const full = await User.findById(user._id).select('profile.name').lean();
    userName = full?.profile?.name || '';
  } catch {
    userName = '';
  }

  // P17 review fix: no readable address stays on the row. The plain canonical
  // email and the signup IP hash go; an HMAC of the canonical address stays
  // (with the random sr_did device id) so deleting and signing up again does
  // not earn a second Free bundle (services/freeBundle.js decide()).
  const { canonicalizeEmail } = require('../utils/emailCanonical');
  const { hashCanonicalEmail } = require('./freeBundle');
  // An already-scrubbed row (deleted+<id>@invalid) has no address left to keep.
  const liveEmail = originalEmail && !/@invalid$/i.test(String(originalEmail)) ? originalEmail : '';
  const emailCanonicalHash = hashCanonicalEmail(canonicalizeEmail(liveEmail) || (liveEmail ? user.emailCanonical : ''));

  await User.updateOne(
    { _id: user._id },
    {
      $set: {
        status: 'deleted',
        email: `deleted+${user._id}@invalid`,
        verified: false,
        ...(emailCanonicalHash ? { emailCanonicalHash } : {}),
      },
      // Starts the 12-month clock of the kept signals. $min: a second pass
      // over an already-deleted row keeps the first deletion time.
      $min: { deletedAt: new Date() },
      $unset: {
        emailCanonical: 1,
        signupIpHash: 1,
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

  let teardown = null;
  if (org) {
    // D20: stop everything outsiders still reach (report links, domains,
    // sender domain, brand, invites, client billing). Never throws.
    teardown = await require('./orgTeardown').teardownOrganization(org._id, {
      actorId: user._id,
      reason: 'account_deleted',
    });
    if (!teardown.ok) {
      console.error(`[account] org teardown incomplete for org=${org._id}:`, JSON.stringify(teardown.steps.filter((s) => !s.ok)));
    }
    // Search Console first (Sites fix, decision 19): revoke the Google grant
    // (shared-account rule) and delete the connection, sites, period rows and
    // GSC-derived rows while the workspace ids are still known. Never throws.
    // GA4 / Bing / IndexNow first, for the same reason (ints SPEC decision 12).
    await require('./integrationsPurge').deleteOrgIntegrations(org._id);
    await require('./gscPurge').deleteOrgGscData(org._id);
    // Members of the deleted personal org would otherwise keep a dangling
    // membership that blocks their own org self-heal.
    await OrgMember.deleteMany({ organizationId: org._id });
    // LIFE-4: a workspace moved to another org keeps its grants.
    const wmFilter = await require('./orgTeardown').orgScopedFilter(org._id, WorkspaceMember);
    await WorkspaceMember.deleteMany(wmFilter);
    await Workspace.deleteMany({ organizationId: org._id });
    await Organization.deleteOne({ _id: org._id });
  }

  // CRT-3: tell each org owner to reconnect data sources this user connected.
  // noticeConnectorDeparture never throws.
  if (departedOrgIds.length) {
    const { noticeConnectorDeparture } = require('./connectorDeparture');
    for (const organizationId of departedOrgIds) {
      await noticeConnectorDeparture({
        organizationId,
        userId: user._id,
        email: originalEmail || '',
        reason: 'account_deleted',
        actorId: user._id,
      });
    }
  }

  if (notice) {
    _sendDeletionNotice(originalEmail, userName, notice).catch((err) =>
      console.error('[account] deletion notice failed:', err.message));
  }

  // Our own usage statistics of this account. A miss is repeated every night
  // (services/insights/purge.sweepDeleted).
  try {
    await require('./insights/purge').purgeInsights({ userId: user._id, orgIds: org ? [org._id] : [] });
  } catch (err) {
    console.error('[account] usage statistics not deleted yet:', err.message);
  }

  return { originalEmail, teardown };
}

/** Orgs the user is a member of (org-level or per-workspace), minus `exceptOrgId`. Never throws. */
async function _memberOrgIds(userId, exceptOrgId) {
  try {
    const [orgRows, wsRows] = await Promise.all([
      OrgMember.find({ userId }).select('organizationId').lean(),
      WorkspaceMember.find({ userId }).select('organizationId').lean(),
    ]);
    const ids = new Map();
    for (const r of [...(orgRows || []), ...(wsRows || [])]) {
      if (!r || !r.organizationId) continue;
      const key = String(r.organizationId);
      if (exceptOrgId && key === String(exceptOrgId)) continue;
      ids.set(key, r.organizationId);
    }
    return [...ids.values()];
  } catch (err) {
    console.error('[account] membership lookup for the connector notice failed:', err.message);
    return [];
  }
}

// ─── Privacy retention of the repeat-signup signals ──────────────────────────

/** The Privacy page: "kept for 12 months after deletion". */
const DELETED_SIGNAL_RETENTION_MONTHS = 12;

/**
 * Everything P17 may leave on a deleted row. Deletion already removes the
 * plain canonical address and the IP hash; they are listed so a row deleted
 * by older code (or a partial write) is cleaned the same way.
 */
const DELETED_SIGNAL_FIELDS = Object.freeze(['emailCanonicalHash', 'signupDeviceId', 'signupIpHash', 'emailCanonical']);

/** Accounts deleted at or before this time are past retention. */
function deletedSignalCutoff(now = new Date()) {
  const cutoff = new Date(now.getTime());
  cutoff.setUTCMonth(cutoff.getUTCMonth() - DELETED_SIGNAL_RETENTION_MONTHS);
  return cutoff;
}

/**
 * Removes the repeat-signup signals from accounts deleted more than 12 months
 * ago. After it, signing up again with that email or device gets the Free
 * bundle again (freeBundle.decide no longer finds the old row).
 *
 * Idempotent: a cleaned row no longer matches, so every replica may run it.
 * A deleted row from before `deletedAt` existed falls back to `updatedAt`,
 * which is the deletion write or later, so nothing is removed early.
 * Throws on a database error (the cron logs it and tries again tomorrow).
 *
 * @param {{ now?: Date }} [opts]
 * @returns {Promise<{ cutoff: Date, purged: number }>}
 */
async function purgeExpiredDeletedAccountSignals({ now = new Date() } = {}) {
  const cutoff = deletedSignalCutoff(now);
  const filter = {
    status: 'deleted',
    $and: [
      {
        $or: [
          { deletedAt: { $lte: cutoff } },
          { deletedAt: null, updatedAt: { $lte: cutoff } },
        ],
      },
      { $or: DELETED_SIGNAL_FIELDS.map((field) => ({ [field]: { $exists: true } })) },
    ],
  };
  const $unset = Object.fromEntries(DELETED_SIGNAL_FIELDS.map((field) => [field, 1]));
  const result = await User.updateMany(filter, { $unset });
  return { cutoff, purged: result.modifiedCount || 0 };
}

module.exports = {
  finalizeAccountDeletion,
  findAccountDeletionBlockers,
  OWNS_ORGANIZATIONS_MESSAGE,
  DELETED_SIGNAL_RETENTION_MONTHS,
  DELETED_SIGNAL_FIELDS,
  deletedSignalCutoff,
  purgeExpiredDeletedAccountSignals,
};
