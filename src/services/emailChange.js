/**
 * Pending email change (D4, contract C1).
 *
 * The login email never changes on request. PUT /api/users/profile (after
 * re-auth in the controller) calls requestEmailChange, which stores the new
 * address as `pendingEmail` with the sha256 of a link token and mails the link
 * to the NEW address plus a notice to the CURRENT one. The swap happens only in
 * confirmEmailChange, called by POST /api/auth/verify-email with the raw token.
 */
const crypto = require('crypto');
const User = require('../models/User');
const Session = require('../models/Session');
const ResetToken = require('../models/ResetToken');
const emailService = require('../utils/emailService');
const { htmlEscape } = require('../utils/htmlEscape');
const { isAdminEmail } = require('../utils/adminEmails');
const { isSingleEmail } = require('../validators/userValidators');

const PLATFORM_MAIL_BRAND = Object.freeze({ orgId: null, productName: 'SupaRank', supportEmail: 'support@suparank.ai' });

/**
 * D14 (wl-fix SPEC): the brand of account email. The request's verified
 * tenant org, else the user's single white-label membership when they own no
 * org, else the platform (tenantAccess.accountEmailContext, contract C2). A
 * custom brand never shows platform identity (D6): its support line is hidden
 * when the org set no support email. `baseUrl` is the link base for that org
 * (its live domain), or '' for the platform. Never throws.
 */
async function resolveMailBrand(userId, tenantOrgId = null) {
  try {
    const brandService = require('./brandService');
    const tenantAccess = require('./tenantAccess');
    const { orgId, baseUrl } = await tenantAccess.accountEmailContext(
      { _id: userId },
      { tenantOrgId: tenantOrgId || null }
    );
    if (orgId) {
      const { brand } = await brandService.getBrandForOrg(orgId);
      if (brand?.isCustom === true) {
        return {
          orgId,
          baseUrl: baseUrl || '',
          productName: brand.productName || PLATFORM_MAIL_BRAND.productName,
          supportEmail: brand.supportEmail || '',
        };
      }
    }
    const platform = await brandService.getPlatformBrand();
    return {
      orgId: null,
      baseUrl: '',
      productName: platform?.productName || PLATFORM_MAIL_BRAND.productName,
      supportEmail: platform?.supportEmail || PLATFORM_MAIL_BRAND.supportEmail,
    };
  } catch (err) {
    console.error('[emailChange] brand lookup failed, using platform brand:', err.message);
    return { ...PLATFORM_MAIL_BRAND, baseUrl: '' };
  }
}

function supportLine(brand, lead) {
  if (!brand.supportEmail) return '';
  const addr = htmlEscape(brand.supportEmail);
  return ` ${lead} <a href="mailto:${addr}">${addr}</a>.`;
}

/** One-line subject (no header injection through a brand name). */
function subjectOf(brand, text) {
  return `${brand.productName}: ${text}`.replace(/[\r\n]+/g, ' ');
}

/**
 * An account notice through BE-EML's account_notice trigger (C1): branded with
 * the D14 org and sent with its sender identity, never tenant-overridable, so
 * an agency template cannot drop the "if this was not you" line. The template
 * prefixes the brand name to the subject and adds the support line (hidden
 * when the brand has no support email).
 *
 * @param {object} p
 * @param {string} p.to
 * @param {object} p.brand    from resolveMailBrand
 * @param {string} p.userName already escaped
 * @param {string} p.headline plain text, no product name
 * @param {string} p.message  HTML the caller escaped
 * @param {string} p.note     plain text
 */
async function sendAccountNotice({ to, brand, userName, headline, message, note }) {
  const { applyCustomTemplate } = require('../controllers/emailPortalController');
  const emailOptions = {
    to,
    ...(brand.orgId && { orgId: brand.orgId }),
    data: { userName, headline: htmlEscape(headline), message, note: htmlEscape(note) },
  };
  await applyCustomTemplate('account_notice', emailOptions, brand.orgId || null);
  if (!emailOptions.subject) {
    // The template could not be rendered: send the same words with the brand.
    delete emailOptions.data;
    emailOptions.subject = subjectOf(brand, headline);
    emailOptions.html = `
      <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px;">
        <h2 style="color: #111; margin-bottom: 16px;">${htmlEscape(headline)}</h2>
        <p style="color: #555;">Hi ${userName},</p>
        <p style="color: #555; margin-top: 16px;">${message}</p>
        <p style="color: #555; margin-top: 16px;">${htmlEscape(note)}${supportLine(brand, 'Questions? Contact')}</p>
      </div>
    `;
  }
  return emailService.sendEmail(emailOptions);
}

const PENDING_EMAIL_TTL_MS = 24 * 60 * 60 * 1000;
// One request per minute per user: each request mails an address the user picks.
const REQUEST_COOLDOWN_MS = 60 * 1000;

class EmailChangeError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const hashToken = (raw) => crypto.createHash('sha256').update(String(raw)).digest('hex');

function normalize(email) {
  return String(email ?? '').trim().toLowerCase();
}

/**
 * Store a pending change on `user` (a User document; other modified fields are
 * saved with it) and send the two emails. Re-auth is the caller's job.
 * Throws EmailChangeError (status + code) when the address cannot be used.
 * Resolves to { pendingEmail, pendingEmailExpires }.
 */
async function requestEmailChange(user, newEmail, req) {
  const email = normalize(newEmail);
  if (!isSingleEmail(email)) {
    throw new EmailChangeError(400, 'INVALID_EMAIL', 'Enter a single valid email address.');
  }
  if (email === user.email) {
    throw new EmailChangeError(400, 'INVALID_EMAIL', 'This is already your email address.');
  }
  // D1: admin identity comes from the DB email, so it must not be claimable.
  if (isAdminEmail(email)) {
    throw new EmailChangeError(400, 'INVALID_EMAIL', 'This email address cannot be used.');
  }
  const taken = await User.exists({ email, _id: { $ne: user._id } });
  if (taken) {
    throw new EmailChangeError(409, 'EMAIL_IN_USE', 'Email is already in use');
  }
  const prevExpires = user.pendingEmailExpires ? new Date(user.pendingEmailExpires).getTime() : 0;
  if (prevExpires && prevExpires - PENDING_EMAIL_TTL_MS > Date.now() - REQUEST_COOLDOWN_MS) {
    throw new EmailChangeError(429, 'EMAIL_CHANGE_THROTTLED', 'Please wait a minute before requesting another email change.');
  }

  const rawToken = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + PENDING_EMAIL_TTL_MS);
  user.pendingEmail = email;
  user.pendingEmailTokenHash = hashToken(rawToken);
  user.pendingEmailExpires = expires;
  user.pendingEmailTokenVersion = user.tokenVersion || 0;
  await user.save();

  sendChangeEmails(user, email, rawToken, req).catch((err) =>
    console.error('[emailChange] notification failed:', err.message)
  );

  return { pendingEmail: email, pendingEmailExpires: expires };
}

async function sendChangeEmails(user, newEmail, rawToken, req) {
  const brand = await resolveMailBrand(user._id, req?.user?.tenantOrgId || null);
  // D14: links follow the brand org (its live domain). Platform mail keeps the
  // request's host rule.
  const base =
    brand.orgId && brand.baseUrl
      ? brand.baseUrl
      : await require('./domainService').resolveBaseUrlFromRequest(req || { headers: {} });
  const verifyUrl = `${base}/verify-email?token=${rawToken}`;
  const userName = htmlEscape(user.profile?.name || 'there');
  const { applyCustomTemplate } = require('../controllers/emailPortalController');
  const productName = htmlEscape(brand.productName);

  const verifyOptions = { to: newEmail, data: { userName, verifyUrl: htmlEscape(verifyUrl) } };
  if (brand.orgId) verifyOptions.orgId = brand.orgId;
  await applyCustomTemplate('verify_email_link', verifyOptions, brand.orgId);
  const verifySend = verifyOptions.subject
    ? emailService.sendEmail(verifyOptions)
    : emailService.sendEmail({
        to: newEmail,
        ...(brand.orgId && { orgId: brand.orgId }),
        subject: subjectOf(brand, 'Confirm your new email'),
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px;">
            <h2 style="color: #111; margin-bottom: 16px;">Confirm your new email</h2>
            <p style="color: #555; margin-bottom: 24px;">Hi ${userName}, click the button below to make this your ${productName} login email.</p>
            <a href="${htmlEscape(verifyUrl)}" style="display: inline-block; padding: 14px 32px; background-color: #2B5BE8; color: white; text-decoration: none; border-radius: 12px; font-weight: bold; font-size: 14px;">Confirm email</a>
            <p style="color: #888; font-size: 14px; margin-top: 24px;">This link expires in 24 hours. If you did not ask for this, you can ignore this email.</p>
          </div>
        `,
      });

  const noticeSend = sendAccountNotice({
    to: user.email,
    brand,
    userName,
    headline: 'Email change requested',
    message: `Someone asked to change the login email on your account to <strong>${htmlEscape(newEmail)}</strong>. Your login email stays the same until the link sent to that address is opened. The link expires in 24 hours.`,
    note: 'If this was not you, sign in, cancel the change in Settings, and change your password.',
  });

  await Promise.allSettled([verifySend, noticeSend]).then((results) => {
    for (const r of results) {
      if (r.status === 'rejected') console.error('[emailChange] send failed:', r.reason?.message);
    }
  });
}

// Every pending-change field, for $unset.
const PENDING_EMAIL_UNSET = Object.freeze({
  pendingEmail: 1,
  pendingEmailTokenHash: 1,
  pendingEmailExpires: 1,
  pendingEmailTokenVersion: 1,
});

/**
 * Drop a pending change on a User document (saved by the caller). Used by
 * cancelEmailChange and by every credential reset: a password reset or change
 * must also void a link the old credential holder asked for.
 */
function clearPendingEmail(user) {
  user.pendingEmail = undefined;
  user.pendingEmailTokenHash = undefined;
  user.pendingEmailExpires = undefined;
  user.pendingEmailTokenVersion = undefined;
}

const RAW_TOKEN_RE = /^[a-f0-9]{64}$/;

/**
 * Confirm a pending change by its raw link token. Swaps the login email,
 * marks it verified, bumps tokenVersion, ends every session and drops
 * outstanding reset tokens. Resolves to the updated User, or null when the
 * token matches nothing, has expired, the address was taken meanwhile, or
 * tokenVersion moved since the request (reset, password change, revoke-all).
 */
async function confirmEmailChange(rawToken) {
  if (typeof rawToken !== 'string' || !RAW_TOKEN_RE.test(rawToken)) return null;
  const tokenHash = hashToken(rawToken);
  const user = await User.findOne({
    pendingEmailTokenHash: tokenHash,
    pendingEmailExpires: { $gt: new Date() },
  });
  if (!user || !user.pendingEmail) return null;
  if (user.status !== 'active' && user.status !== 'pending_deletion') return null;

  const newEmail = user.pendingEmail;
  const previousEmail = user.email;
  const tokenVersion = user.tokenVersion || 0;
  if (user.pendingEmailTokenVersion !== tokenVersion) {
    await User.updateOne({ _id: user._id, pendingEmailTokenHash: tokenHash }, { $unset: PENDING_EMAIL_UNSET });
    return null;
  }
  const taken = isAdminEmail(newEmail) || (await User.exists({ email: newEmail, _id: { $ne: user._id } }));
  if (taken) {
    await User.updateOne({ _id: user._id, pendingEmailTokenHash: tokenHash }, { $unset: PENDING_EMAIL_UNSET });
    return null;
  }

  let updated;
  try {
    updated = await User.findOneAndUpdate(
      {
        _id: user._id,
        pendingEmailTokenHash: tokenHash,
        // A reset between the read and this write also voids the link.
        tokenVersion: tokenVersion === 0 ? { $in: [0, null] } : tokenVersion,
      },
      {
        $set: { email: newEmail, verified: true },
        $unset: { ...PENDING_EMAIL_UNSET, verificationToken: 1, verificationExpires: 1 },
        $inc: { tokenVersion: 1 },
      },
      { new: true }
    );
  } catch (err) {
    if (err?.code === 11000) return null; // claimed by a signup in between
    throw err;
  }
  if (!updated) return null;

  await Session.updateMany({ userId: updated._id, status: 'active' }, { $set: { status: 'ended' } });
  await ResetToken.deleteMany({ userId: updated._id });

  await propagateEmailChange(updated._id, previousEmail, newEmail);

  sendChangedNotice(updated._id, previousEmail, newEmail, updated.profile?.name || 'there').catch((err) =>
    console.error('[emailChange] old-address notice failed:', err.message)
  );

  return updated;
}

async function sendChangedNotice(userId, previousEmail, newEmail, userName = 'there') {
  const brand = await resolveMailBrand(userId, null);
  await sendAccountNotice({
    to: previousEmail,
    brand,
    userName: htmlEscape(userName),
    headline: 'Your login email was changed',
    message: `The login email on your account is now <strong>${htmlEscape(newEmail)}</strong>. All sessions were signed out.`,
    note: 'If this was not you, reset your password right away.',
  });
}

/**
 * Critic note (wl-fix audit): the denormalized copies of the login email
 * follow the change, so rosters, audit metadata and invite matching use the
 * new address. Pending invites sent to the old address move to the new one
 * (the account proved it owns the old address); when an invite to the new
 * address already exists for that org, the old one is dropped. Best effort:
 * the swap itself already succeeded, so failures are logged, not thrown.
 */
async function propagateEmailChange(userId, previousEmail, newEmail) {
  try {
    const OrgMember = require('../models/OrgMember');
    const WorkspaceMember = require('../models/WorkspaceMember');
    const Invite = require('../models/Invite');
    await OrgMember.updateMany({ userId }, { $set: { email: newEmail } });
    await WorkspaceMember.updateMany({ userId }, { $set: { email: newEmail } });
    const invites = await Invite.find({ email: previousEmail }).select('_id').lean();
    for (const inv of invites) {
      try {
        await Invite.updateOne({ _id: inv._id }, { $set: { email: newEmail } });
      } catch (err) {
        if (err?.code !== 11000) throw err;
        await Invite.deleteOne({ _id: inv._id });
      }
    }
  } catch (err) {
    console.error('[emailChange] membership email update failed:', err.message);
  }
}

module.exports = {
  requestEmailChange,
  propagateEmailChange,
  resolveMailBrand,
  confirmEmailChange,
  clearPendingEmail,
  PENDING_EMAIL_UNSET,
  EmailChangeError,
  PENDING_EMAIL_TTL_MS,
  REQUEST_COOLDOWN_MS,
  _hashToken: hashToken,
};
