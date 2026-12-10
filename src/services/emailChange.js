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
  const base = await require('./domainService').resolveBaseUrlFromRequest(req || { headers: {} });
  const verifyUrl = `${base}/verify-email?token=${rawToken}`;
  const userName = htmlEscape(user.profile?.name || 'there');
  const { applyCustomTemplate } = require('../controllers/emailPortalController');

  const verifyOptions = { to: newEmail, data: { userName, verifyUrl: htmlEscape(verifyUrl) } };
  await applyCustomTemplate('verify_email_link', verifyOptions, null);
  const verifySend = verifyOptions.subject
    ? emailService.sendEmail(verifyOptions)
    : emailService.sendEmail({
        to: newEmail,
        subject: 'SupaRank: Confirm your new email',
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px;">
            <h2 style="color: #111; margin-bottom: 16px;">Confirm your new email</h2>
            <p style="color: #555; margin-bottom: 24px;">Hi ${userName}, click the button below to make this your SupaRank login email.</p>
            <a href="${htmlEscape(verifyUrl)}" style="display: inline-block; padding: 14px 32px; background-color: #2B5BE8; color: white; text-decoration: none; border-radius: 12px; font-weight: bold; font-size: 14px;">Confirm email</a>
            <p style="color: #888; font-size: 14px; margin-top: 24px;">This link expires in 24 hours. If you did not ask for this, you can ignore this email.</p>
          </div>
        `,
      });

  const noticeSend = emailService.sendEmail({
    to: user.email,
    subject: 'SupaRank: Email change requested',
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px;">
        <h2 style="color: #111; margin-bottom: 16px;">Email change requested</h2>
        <p style="color: #555;">Someone asked to change the login email on your SupaRank account to <strong>${htmlEscape(newEmail)}</strong>.</p>
        <p style="color: #555; margin-top: 16px;">Your login email stays the same until the link sent to that address is opened. The link expires in 24 hours.</p>
        <p style="color: #555; margin-top: 16px;">If this was not you, sign in, cancel the change in Settings, and change your password. You can also contact <a href="mailto:support@suparank.ai">support@suparank.ai</a>.</p>
      </div>
    `,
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

  emailService
    .sendEmail({
      to: previousEmail,
      subject: 'SupaRank: Your login email was changed',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px;">
          <h2 style="color: #111; margin-bottom: 16px;">Login email changed</h2>
          <p style="color: #555;">The login email on your SupaRank account is now <strong>${htmlEscape(newEmail)}</strong>. All sessions were signed out.</p>
          <p style="color: #555; margin-top: 16px;">If this was not you, contact <a href="mailto:support@suparank.ai">support@suparank.ai</a> right away.</p>
        </div>
      `,
    })
    .catch((err) => console.error('[emailChange] old-address notice failed:', err.message));

  return updated;
}

module.exports = {
  requestEmailChange,
  confirmEmailChange,
  clearPendingEmail,
  PENDING_EMAIL_UNSET,
  EmailChangeError,
  PENDING_EMAIL_TTL_MS,
  REQUEST_COOLDOWN_MS,
  _hashToken: hashToken,
};
