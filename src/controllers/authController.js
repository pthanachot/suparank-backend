const mongoose = require('mongoose');
const bcrypt = require('bcrypt');
const User = require('../models/User');
const Session = require('../models/Session');
const Counter = require('../models/Counter');
const VerificationCode = require('../models/VerificationCode');
const CodeAttemptBudget = require('../models/CodeAttemptBudget');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { generateTokens, generateAccessToken, generateRefreshToken } = require('../utils/jwt');
const ResetToken = require('../models/ResetToken');
// Called through the module object so tests can stub sendEmail.
const emailService = require('../utils/emailService');
const { applyCustomTemplate } = require('./emailPortalController');
const { appUrl } = require('../config/appUrl');
const { getSettings } = require('../services/systemSettingsService');
const authMiddleware = require('../middleware/auth');
const { bootstrapNewUser } = require('../services/orgBootstrapService');
const inviteService = require('../services/inviteService');
// wl-fix D11-D14: tenant pinning, invite-only tenant signup, account email brand.
const tenantAccess = require('../services/tenantAccess');
const newsletterAttribution = require('../services/newsletter/attribution');

/**
 * Anonymous newsletter attribution reported by the browser, as `User.acquisition`
 * or null. Best effort by contract: acquisitionFrom() has no error path, and a
 * null result simply means we do not know which issue brought this account.
 * Signing up never gets slower, harder or more fragile because of it.
 */
const acquisitionOf = (body) => newsletterAttribution.acquisitionFrom(body && body.attribution);
const { toAuthUser } = require('../services/authUser');
const emailChange = require('../services/emailChange');
// D13 counter, shared with the Settings re-auth checks.
const { reserveLoginAttempt, clearLoginFailures } = require('../services/passwordAttempts');
const { htmlEscape } = require('../utils/htmlEscape');
const { isDuplicateKeyError } = require('../utils/mongoErrors');
const { NAME_MAX } = require('../validators/authValidators');
// P17 Free abuse controls (px/SPEC.md, K8).
const { requireTurnstile } = require('../middleware/turnstile');
const { isDisposableEmail } = require('../config/disposableDomains');
const freeBundle = require('../services/freeBundle');

/**
 * P17: the Turnstile bot check, run inline on the paths that only sometimes
 * create an account (code signup without an invite, a new Google account
 * without an invite). Resolves true when the request may go on; otherwise the
 * gate has already answered (403/503).
 */
const turnstileSignupGate = requireTurnstile({ mode: 'signup' });
async function passTurnstile(req, res) {
  let passed = false;
  await turnstileSignupGate(req, res, () => { passed = true; });
  return passed;
}

const EMAIL_DISPOSABLE_BODY = Object.freeze({
  error: 'This email address is from a throwaway email service. Please sign up with your work or personal email.',
  code: 'EMAIL_DISPOSABLE',
});

// Auto-increment userId
async function getNextUserId() {
  const counter = await Counter.findByIdAndUpdate(
    'userId',
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  );
  return counter.seq + 1000000000;
}

// Generate cryptographically secure 6-digit code (100000–999999).
// Math.random() is a PRNG and not suitable for security-sensitive codes;
// crypto.randomInt is uniformly random and seeded from the OS entropy pool.
function generateCode() {
  return crypto.randomInt(100000, 1000000).toString();
}

const ACTIVE_STATUSES = ['active', 'pending_deletion'];

// Within the Settings name cap, so a stored name never blocks a profile save.
function displayName(name, email) {
  const n = String(name || '').trim() || String(email).split('@')[0];
  return n.slice(0, NAME_MAX);
}
const isActiveStatus = (status) => ACTIVE_STATUSES.includes(status || 'active');

// Default org + workspace provisioning lives in orgBootstrapService:
//   bootstrapNewUser  — atomic create on signup
//   ensureUserHasOrg  — idempotent self-heal on login (via tenantAccess.healOrgOnLogin) / org list

// ─── Verification codes (D2) ───────────────────────────────────

const CODE_TTL_MS = 15 * 60 * 1000;
const CODE_RESEND_MS = 60 * 1000;
const CODE_MAX_ATTEMPTS = 5;

/**
 * Issue a code for (email, type), at most once per 60 s. Atomic: the filter
 * only matches a row whose last send is older than the window, and the unique
 * {email,type} index turns a parallel insert into E11000. Returns
 * { code } or { retryAfter } when throttled.
 */
async function issueCode(email, type) {
  const now = Date.now();
  const code = generateCode();
  try {
    await VerificationCode.findOneAndUpdate(
      {
        email,
        type,
        $or: [{ lastSentAt: { $lte: new Date(now - CODE_RESEND_MS) } }, { lastSentAt: null }],
      },
      {
        $set: {
          code,
          expiresAt: new Date(now + CODE_TTL_MS),
          lastSentAt: new Date(now),
          attempts: 0,
        },
      },
      { upsert: true, new: true }
    );
    return { code };
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    const row = await VerificationCode.findOne({ email, type }).select('lastSentAt').lean();
    const sent = row?.lastSentAt ? new Date(row.lastSentAt).getTime() : now;
    const retryAfter = Math.max(Math.ceil((CODE_RESEND_MS - (now - sent)) / 1000), 1);
    return { retryAfter };
  }
}

function rateLimitedBody(retryAfter) {
  return {
    error: `Please wait ${retryAfter} seconds before requesting a new code`,
    code: 'rate_limited',
    retryAfter,
  };
}

function codesEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Per address and purpose, across every code issued (V-BA-3): a reissue every
// 60 s resets the per-code count, so without this cap 5 guesses a minute
// would go on all day. 20 checks a day is 4 codes' worth.
const CODE_DAILY_MAX_ATTEMPTS = 20;
const CODE_BUDGET_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Take one check from the daily budget. Atomic: the filter matches a row with
 * budget left or an ended window (which restarts at 1). A spent row makes the
 * upsert insert, which the unique {email,type} index refuses. Resolves false
 * when the budget is spent.
 */
async function reserveDailyCodeAttempt(email, type) {
  for (let i = 0; i < 2; i++) {
    const now = new Date();
    const windowEnded = { $lte: [{ $ifNull: ['$windowEndsAt', new Date(0)] }, now] };
    try {
      await CodeAttemptBudget.findOneAndUpdate(
        {
          email,
          type,
          $or: [{ attempts: { $lt: CODE_DAILY_MAX_ATTEMPTS } }, { windowEndsAt: { $lte: now } }],
        },
        [
          {
            $set: {
              attempts: { $cond: [windowEnded, 1, { $add: [{ $ifNull: ['$attempts', 0] }, 1] }] },
              windowEndsAt: {
                $cond: [windowEnded, new Date(now.getTime() + CODE_BUDGET_WINDOW_MS), '$windowEndsAt'],
              },
            },
          },
        ],
        { upsert: true, projection: { _id: 1 } }
      );
      return true;
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
      // Either a parallel first insert (retry matches the new row) or spent.
    }
  }
  return false;
}

const CODE_DAILY_LIMIT_BODY = Object.freeze({
  // Neutral (RBR-11, AUTH-9): tenant hosts show this too.
  error: "This email has used up today's code attempts. Try again tomorrow.",
  code: 'CODE_DAILY_LIMIT',
});

/**
 * Check a code. The attempt is reserved atomically BEFORE the comparison, so a
 * burst of parallel guesses cannot exceed CODE_MAX_ATTEMPTS. A correct code is
 * consumed (deleted) by exactly one caller; the last wrong try burns the code.
 * Every check also spends the address's daily budget ('daily_limit' when out).
 * @returns {Promise<{ ok: true } | { ok: false, reason: 'invalid'|'too_many'|'daily_limit' }>}
 */
async function consumeCode(email, type, code) {
  const rec = await VerificationCode.findOneAndUpdate(
    { email, type, expiresAt: { $gt: new Date() }, attempts: { $lt: CODE_MAX_ATTEMPTS } },
    { $inc: { attempts: 1 } },
    { new: true }
  );
  if (!rec) {
    const burned = await VerificationCode.findOneAndDelete({
      email,
      type,
      expiresAt: { $gt: new Date() },
      attempts: { $gte: CODE_MAX_ATTEMPTS },
    });
    return { ok: false, reason: burned ? 'too_many' : 'invalid' };
  }
  if (!(await reserveDailyCodeAttempt(email, type))) {
    return { ok: false, reason: 'daily_limit' };
  }
  if (codesEqual(rec.code, code)) {
    const del = await VerificationCode.deleteOne({ _id: rec._id });
    if (del.deletedCount === 1) return { ok: true };
    return { ok: false, reason: 'invalid' };
  }
  if (rec.attempts >= CODE_MAX_ATTEMPTS) {
    await VerificationCode.deleteOne({ _id: rec._id });
    return { ok: false, reason: 'too_many' };
  }
  return { ok: false, reason: 'invalid' };
}

// ─── Emails ─────────────────────────────────────────────────────

// Welcome on the FIRST verification only (V-CC-9). A user who has logged in
// before is re-verifying, not new.
const isFirstVerification = (user) => !user.lastLogin;

/**
 * Fire-and-forget; never blocks or fails the request.
 *
 * wl-fix D13/D14: the welcome carries the brand, sender and links of
 * - `orgId` when given (the org whose invite created the account), else
 * - the account's home org (C2 resolveAccountBrandOrg, with the session's
 *   verified tenant org when there is one), else the platform.
 */
const sendWelcomeEmail = async (user, { orgId = null, tenantOrgId = null } = {}) => {
  try {
    if (getSettings().emailNotificationsEnabled === false) return;
    if (user.preferences?.emailNotifications === false) return;
    let brandOrgId;
    let baseUrl;
    if (orgId) {
      brandOrgId = String(orgId);
      baseUrl = await tenantAccess.baseUrlForOrg(brandOrgId);
    } else {
      ({ orgId: brandOrgId, baseUrl } = await tenantAccess.accountEmailContext(user, { tenantOrgId }));
    }
    const emailOptions = {
      to: user.email,
      ...(brandOrgId ? { orgId: brandOrgId } : {}),
      data: {
        // The name is user-controlled and the body is HTML.
        userName: htmlEscape(user.profile?.name || 'there'),
        // Invariant I1: the org's own domain when it has a live one.
        loginUrl: `${baseUrl || appUrl()}/login`,
      },
    };
    await applyCustomTemplate('welcome', emailOptions, brandOrgId || null);
    if (!emailOptions.subject) return;
    await emailService.sendEmail(emailOptions);
    console.log(`[email] Welcome email sent user=${user._id}`);
  } catch (err) {
    console.error(`[email] Failed to send welcome email user=${user._id}:`, err.message);
  }
};

/**
 * The verify-link email (legacy unverified accounts; resend only now). Never
 * throws: resolves true when sent.
 */
async function sendVerifyLinkEmail(user, token, req) {
  try {
    // Invariant I1 + D14: the account's home org (the request's verified
    // tenant when this user belongs there) brands the mail and hosts the link.
    const { orgId, baseUrl: base } = await tenantAccess.accountEmailContext(user, { req });
    const verifyUrl = `${base}/verify-email?token=${encodeURIComponent(token)}`;
    const emailOptions = {
      to: user.email,
      ...(orgId ? { orgId } : {}),
      data: { userName: htmlEscape(user.profile?.name || 'there'), verifyUrl },
    };
    await applyCustomTemplate('verify_email_link', emailOptions, orgId || null);
    if (!emailOptions.subject) {
      // Never name SupaRank in mail sent with an org's brand (D14).
      emailOptions.subject = orgId ? 'Verify your email address' : 'Verify your SupaRank account';
      emailOptions.html = `
        <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px;">
          <h2 style="color: #111; margin-bottom: 16px;">Verify your email</h2>
          <p style="color: #555; margin-bottom: 24px;">Click the button below to verify your email address:</p>
          <a href="${htmlEscape(verifyUrl)}" style="display: inline-block; padding: 14px 32px; background-color: #2B5BE8; color: white; text-decoration: none; border-radius: 12px; font-weight: bold; font-size: 14px;">Verify Email</a>
          <p style="color: #888; font-size: 14px; margin-top: 24px;">This link expires in 24 hours.</p>
        </div>
      `;
      delete emailOptions.data;
    }
    await emailService.sendEmail(emailOptions);
    return true;
  } catch (err) {
    console.error(`[email] verify-link email failed user=${user._id}:`, err.message);
    return false;
  }
}

// ─── New-account provisioning (shared by email signup and Google) ──

/**
 * Resolve + accept an invite during signup/login. Returns the acceptance
 * result, or null when the token is absent/invalid/for another email —
 * callers fall back to the normal bootstrap path in that case.
 */
const tryAcceptInviteForUser = async (inviteToken, user, invite = null, { tenantOrgId = null } = {}) => {
  if (!inviteToken && !invite) return null;
  try {
    const found = invite || (await inviteService.findValidInvite(inviteToken));
    if (!found || found.email !== user.email) return null;
    // D11: on a tenant host only that tenant's invites are accepted.
    if (tenantOrgId && String(found.organizationId) !== String(tenantOrgId)) return null;
    return await inviteService.acceptInvite(found, user);
  } catch (err) {
    console.error(`[auth] Invite acceptance failed for user=${user._id}:`, err.message);
    return null;
  }
};

/**
 * D13: the account was created through an invite. It skips SupaRank's own
 * onboarding questionnaire and is never given a personal Free org by the
 * self-heal. Updates the in-memory doc too, so the response built from it
 * (toAuthUser) already says onboardingCompleted: true.
 */
async function markJoinedViaInvite(user) {
  user.joinedViaInvite = true;
  if (!user.onboarding) user.onboarding = {};
  if (!user.onboarding.completed && !user.onboarding.skippedAt) user.onboarding.skippedAt = new Date();
  try {
    await User.updateOne(
      { _id: user._id },
      { $set: { joinedViaInvite: true, 'onboarding.skippedAt': user.onboarding.skippedAt } }
    );
  } catch (err) {
    console.error(`[auth] Failed to mark invite signup user=${user._id}:`, err.message);
  }
}

/**
 * Join the inviting org, else bootstrap a personal org + workspace (which also
 * grants the one-time Free sample pool). Sends the welcome email. Returns the
 * workspace id to make active, or null.
 *
 * On a tenant host (tenantOrgId) no personal org is ever created (D11/D12):
 * signup there only exists through that tenant's invite.
 */
async function provisionNewAccount(user, { invite = null, inviteToken = null, tenantOrgId = null } = {}) {
  // Invited users join the inviting org instead of getting their own —
  // no personal org, no stray free workspace (white-label Phase 3).
  const inviteResult = await tryAcceptInviteForUser(inviteToken, user, invite, { tenantOrgId });
  let bootstrapResult = null;
  if (inviteResult) {
    await markJoinedViaInvite(user);
  } else if (!tenantOrgId) {
    try {
      bootstrapResult = await bootstrapNewUser(user._id, user.profile?.name);
    } catch (err) {
      console.error(`[auth] Failed to bootstrap org/workspace for user=${user._id}:`, err.message);
    }
  }
  // D13: the welcome comes from the inviting org (brand, sender, its domain).
  sendWelcomeEmail(user, inviteResult?.org?._id ? { orgId: inviteResult.org._id } : { tenantOrgId });
  return inviteResult?.workspace?._id || bootstrapResult?.workspace?._id || null;
}

function createSession(req, user, tenantOrgId = null) {
  return Session.create({
    userId: user._id,
    userAgent: req.headers['user-agent'],
    ip: req.ip,
    // D11: pinned to the verified tenant host the session was created on.
    ...(tenantOrgId ? { tenantOrgId } : {}),
  });
}

/** D11/C11 bodies. */
const TENANT_ACCESS_DENIED_BODY = Object.freeze({
  error: 'This account does not have access here. Ask your team for an invite.',
  code: 'TENANT_ACCESS_DENIED',
});
const INVITE_REQUIRED_BODY = Object.freeze({
  error: 'Accounts here are created by invitation. Ask your team for an invite.',
  code: 'INVITE_REQUIRED',
});
/**
 * D11b: the request named a tenant host but the lookup failed (database
 * error, not "no such tenant"). Minting would give an unpinned session on an
 * agency's domain, so nothing is minted.
 */
const TENANT_LOOKUP_FAILED_BODY = Object.freeze({
  error: 'We could not check this address. Try again in a moment.',
  code: 'TENANT_LOOKUP_FAILED',
});
const EMAIL_NOT_VERIFIED_BODY = Object.freeze({
  error: 'Please verify your email before logging in',
  code: 'EMAIL_NOT_VERIFIED',
});

/**
 * One body for an unknown email and a wrong password (no account oracle).
 * AUTH-12: tenant hosts offer no Google button, so a Google-only account there
 * can only get in by setting a password. The hint is static: it is sent for
 * every failed login on a tenant host, whatever the account.
 */
function invalidCredentialsBody(tenant) {
  if (!tenant) return { error: 'Invalid email or password', code: 'INVALID_CREDENTIALS' };
  return {
    error: 'Invalid email or password. Signed up with Google? Use Forgot password to set a password.',
    code: 'INVALID_CREDENTIALS',
    hint: 'GOOGLE_SET_PASSWORD',
  };
}

// ─── EMAIL SIGNUP ───────────────────────────────────────────────

const emailSignup = async (req, res) => {
  try {
    const { name, password, verificationCode, inviteToken } = req.body;
    const email = String(req.body.email || '').trim().toLowerCase();

    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    // D2: proof of the inbox first: a matching invite or a valid code. Nothing
    // is created without one, and the 409 below is only visible to the owner.
    // D12: on a verified tenant host signup is invite-only, and only that
    // tenant's invite counts (no code signup, no cross-agency invite).
    const { tenant, failed: tenantLookupFailed } = await tenantAccess.resolveTenantStrict(req);
    if (tenantLookupFailed) return res.status(503).json({ ...TENANT_LOOKUP_FAILED_BODY });

    let invite = null;
    if (inviteToken) {
      const candidate = await inviteService.findValidInvite(inviteToken);
      if (candidate && candidate.email === email) invite = candidate;
      else if (!verificationCode && !tenant) {
        return res.status(400).json({
          error: 'This invitation has expired or is for another email',
          code: 'INVITE_INVALID',
        });
      }
    }
    if (tenant && (!invite || String(invite.organizationId) !== tenant.orgId)) {
      return res.status(403).json({ ...INVITE_REQUIRED_BODY });
    }
    if (!invite) {
      if (!verificationCode) {
        return res.status(400).json({ error: 'Verification code required', code: 'CODE_REQUIRED' });
      }
      // P17: the bot check before the code is spent (an invite skips both).
      if (!(await passTurnstile(req, res))) return undefined;
      const check = await consumeCode(email, 'signup', verificationCode);
      if (check.reason === 'daily_limit') return res.status(429).json(CODE_DAILY_LIMIT_BODY);
      if (!check.ok) {
        return res.status(400).json({
          error: check.reason === 'too_many'
            ? 'Too many attempts. Request a new code.'
            : 'Invalid or expired verification code',
        });
      }
    }

    if (await User.exists({ email })) {
      return res.status(409).json({ error: 'Email is already registered' });
    }

    const userId = await getNextUserId();
    const user = new User({
      userId,
      email,
      password,
      profile: { name: displayName(name, email) },
      verified: true, // the code or the invite proved the inbox
      // Which newsletter issue brought this account, when the browser knows.
      // Part of the same insert: no extra round trip, no extra failure mode.
      acquisition: acquisitionOf(req.body),
      // P17: canonical email, sr_did device id, hashed IP (repeat detection).
      ...freeBundle.signalsFromRequest(req, email),
    });
    await user.save();

    const tenantOrgId = tenant ? tenant.orgId : null;
    const activeWorkspaceId = await provisionNewAccount(user, { invite, tenantOrgId });

    const session = await createSession(req, user, tenantOrgId);
    const tokens = generateTokens(user, session._id, { tenantOrgId });

    res.status(201).json({
      user: toAuthUser(user, { activeWorkspaceId }),
      ...tokens,
      isNewUser: true,
    });
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      return res.status(409).json({ error: 'Email is already registered' });
    }
    console.error('Signup error:', error.message);
    res.status(500).json({ error: 'Signup failed' });
  }
};

// ─── EMAIL LOGIN ────────────────────────────────────────────────

// Unknown emails still pay one bcrypt compare, so timing does not reveal
// which addresses have accounts (D13).
let dummyHashPromise = null;
function dummyHash() {
  if (!dummyHashPromise) dummyHashPromise = bcrypt.hash(crypto.randomBytes(16).toString('hex'), 10);
  return dummyHashPromise;
}

const emailLogin = async (req, res) => {
  try {
    const { password } = req.body;
    const email = String(req.body.email || '').trim().toLowerCase();

    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    // Resolved for every attempt (known or unknown email), so it adds no
    // timing difference between the two. A failed lookup (D11b) stops here,
    // before anything about the account is checked.
    const { tenant, failed: tenantLookupFailed } = await tenantAccess.resolveTenantStrict(req);
    if (tenantLookupFailed) return res.status(503).json({ ...TENANT_LOOKUP_FAILED_BODY });

    const user = await User.findOne({ email });
    if (!user) {
      await bcrypt.compare(String(password), await dummyHash());
      return res.status(401).json(invalidCredentialsBody(tenant));
    }

    const reserved = user.isLocked() ? null : await reserveLoginAttempt(user._id);
    if (!reserved) {
      return res.status(423).json({ error: 'Account is locked. Try again later.' });
    }

    const isValid = await user.comparePassword(password);
    if (!isValid) {
      return res.status(401).json(invalidCredentialsBody(tenant));
    }

    // Right password: clear the counter the reservation bumped. lastLogin only
    // moves when the login goes through.
    const loginAllowed = isActiveStatus(user.status) && user.verified === true;
    await clearLoginFailures(user._id, loginAllowed ? { lastLogin: new Date() } : {});

    if (!isActiveStatus(user.status)) {
      return res.status(403).json({ error: 'This account is not active. Contact support for help.' });
    }

    if (!user.verified) {
      return res.status(403).json({ ...EMAIL_NOT_VERIFIED_BODY });
    }

    // D11: only after the password proved the account, so membership is never
    // revealed to someone who does not hold it.
    if (tenant && !(await tenantAccess.hasTenantAccess(user, tenant.orgId))) {
      return res.status(403).json({ ...TENANT_ACCESS_DENIED_BODY });
    }

    // Self-heal: guarantee the user has an org (covers legacy / failed-bootstrap
    // accounts). Never on a tenant host and never for invite-joined accounts
    // (CRT-2, D13). No-op when they already have one.
    const healed = await tenantAccess.healOrgOnLogin(user, { tenant });

    const tenantOrgId = tenant ? tenant.orgId : null;
    const session = await createSession(req, user, tenantOrgId);
    const tokens = generateTokens(user, session._id, { tenantOrgId });

    res.json({
      user: toAuthUser(user, { activeWorkspaceId: healed?.workspace?._id }),
      ...tokens,
    });
  } catch (error) {
    console.error('Login error:', error.message);
    res.status(500).json({ error: 'Login failed' });
  }
};

// ─── VERIFY EMAIL (token-based) ────────────────────────────────

/**
 * AUTH-17: the 400 body for a verify link that did not work.
 * - EMAIL_CHANGE_LINK_EXPIRED: an email-change link that is still on file but
 *   expired. The change must be requested again in Settings.
 * - VERIFY_LINK_EXPIRED: an account verification link past its expiry. A new
 *   link can be requested (resend-verification takes the email address).
 * - LINK_INVALID: anything else (used, voided or never issued).
 * Lookup failures fall back to LINK_INVALID.
 */
async function expiredLinkBody(token) {
  const generic = { error: 'Invalid or expired verification token', code: 'LINK_INVALID' };
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/i.test(token)) return generic;
  try {
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    if (await User.exists({ pendingEmailTokenHash: hash })) {
      return {
        error: 'This email change link has expired. Request the change again in Settings.',
        code: 'EMAIL_CHANGE_LINK_EXPIRED',
      };
    }
    if (await User.exists({ verificationToken: token, verified: { $ne: true } })) {
      return {
        error: 'This verification link has expired. Request a new link.',
        code: 'VERIFY_LINK_EXPIRED',
      };
    }
  } catch (err) {
    console.error('Verify link lookup error:', err.message);
  }
  return generic;
}

const verifyEmail = async (req, res) => {
  try {
    const { token } = req.body;

    if (!token) {
      return res.status(400).json({ error: 'Token is required' });
    }

    // Returns the doc as it was BEFORE the update, to tell a first
    // verification apart from a re-verification.
    const before = await User.findOneAndUpdate(
      { verificationToken: token, verificationExpires: { $gt: new Date() } },
      { $set: { verified: true }, $unset: { verificationToken: 1, verificationExpires: 1 } },
      { new: false }
    );

    if (!before) {
      // C1: the same link page confirms a pending email change.
      const { confirmEmailChange } = require('../services/emailChange');
      const changed = await confirmEmailChange(token);
      if (changed) {
        return res.json({ message: 'Email updated', emailChanged: true });
      }
      // AUTH-17: tell the page which kind of link died, so it can point to the
      // action that works (Settings for an email change, a new link otherwise).
      // Only the holder of the 64-hex token learns this.
      return res.status(400).json(await expiredLinkBody(token));
    }

    if (before.verified !== true && isFirstVerification(before)) {
      before.verified = true;
      sendWelcomeEmail(before);
    }

    res.json({ message: 'Email verified successfully' });
  } catch (error) {
    console.error('Verify email error:', error.message);
    res.status(500).json({ error: 'Verification failed' });
  }
};

// ─── RESEND VERIFICATION EMAIL ─────────────────────────────────

const RESEND_GENERIC = { message: 'If the email exists and is unverified, a new link has been sent' };

const resendVerification = async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();

    // One answer for every case (unknown, verified, throttled, sent), so this
    // endpoint does not reveal which addresses have unverified accounts.
    const user = await User.findOne({ email });
    if (!user || user.verified || !isActiveStatus(user.status)) {
      return res.json(RESEND_GENERIC);
    }

    // 1 resend per 60 s per account, derived from the token expiry
    // (verificationExpires = issuedAt + 24h). Atomic: the filter only matches
    // when the previous link is older than the window.
    const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const token = crypto.randomBytes(32).toString('hex');
    const updated = await User.findOneAndUpdate(
      {
        _id: user._id,
        verified: { $ne: true },
        $or: [
          { verificationExpires: null },
          { verificationExpires: { $lte: new Date(now + TOKEN_TTL_MS - 60 * 1000) } },
        ],
      },
      { $set: { verificationToken: token, verificationExpires: new Date(now + TOKEN_TTL_MS) } },
      { new: true }
    );
    if (updated) {
      // Off the request path: the answer does not depend on the send.
      sendVerifyLinkEmail(updated, token, req);
    }

    res.json(RESEND_GENERIC);
  } catch (error) {
    console.error('Resend verification error:', error.message);
    res.status(500).json({ error: 'Failed to resend verification' });
  }
};

// ─── SEND VERIFICATION CODE ────────────────────────────────────

const sendVerificationCode = async (req, res) => {
  try {
    // Validated as ONE address and purpose 'signup' only (D14).
    const email = String(req.body.email || '').trim().toLowerCase();
    if (!email) {
      return res.status(400).json({ error: 'Email is required' });
    }
    const type = 'signup';

    // D12: a signup code is only for open signup, which tenant hosts do not
    // offer (an invite proves the inbox without a code). Refused before a code
    // is issued, so tenant hosts never send platform signup-code mail.
    // A failed host lookup fails closed (D11b): no code is issued either.
    const { tenant: codeTenant, failed: codeLookupFailed } = await tenantAccess.resolveTenantStrict(req);
    if (codeLookupFailed) return res.status(503).json({ ...TENANT_LOOKUP_FAILED_BODY });
    if (codeTenant) {
      return res.status(403).json({ ...INVITE_REQUIRED_BODY });
    }

    // P17: no code for a throwaway address, and the bot check before a mail
    // goes out (the disposable check first, so it never spends a token).
    if (isDisposableEmail(email)) {
      return res.status(400).json({ ...EMAIL_DISPOSABLE_BODY });
    }
    if (!(await passTurnstile(req, res))) return undefined;

    const issued = await issueCode(email, type);
    if (issued.retryAfter) {
      return res.status(429).json(rateLimitedBody(issued.retryAfter));
    }

    // Awaited so the user hears about a dead relay; the SMTP timeouts bound
    // the wait. A failed send frees the throttle so a retry works at once.
    const emailOptions = { to: email, data: { code: issued.code, expiresIn: '15 minutes' } };
    try {
      await applyCustomTemplate('verify_email', emailOptions);
      if (emailOptions.subject) {
        await emailService.sendEmail(emailOptions);
      } else {
        await emailService.sendVerificationCodeEmail(email, issued.code);
      }
    } catch (err) {
      await VerificationCode.updateOne({ email, type }, { $set: { lastSentAt: new Date(0) } }).catch(() => {});
      throw err;
    }

    res.json({ message: 'Verification code sent' });
  } catch (error) {
    console.error('Send verification code error:', error.message);
    res.status(500).json({ error: 'Failed to send verification code' });
  }
};

// ─── FORGOT PASSWORD ───────────────────────────────────────────

/**
 * The reset-code email, branded and sent for the account's home org (D14,
 * C1: applyCustomTemplate orgId, sendEmail orgId, fallback opts).
 */
async function sendPasswordResetCode(user, code, req) {
  const { orgId, baseUrl } = await tenantAccess.accountEmailContext(user, { req });
  const emailOptions = {
    to: user.email,
    ...(orgId ? { orgId } : {}),
    data: { code, expiresIn: '15 minutes' },
  };
  await applyCustomTemplate('password_reset', emailOptions, orgId || null);
  if (emailOptions.subject) return emailService.sendEmail(emailOptions);
  return emailService.sendPasswordResetCodeEmail(user.email, code, { orgId, baseUrl });
}

const forgotPassword = async (req, res) => {
  try {
    const lcEmail = String(req.body.email || '').trim().toLowerCase();
    if (!lcEmail) {
      return res.status(400).json({ error: 'Email is required' });
    }

    // Throttled per email BEFORE the user-existence check, so an attacker
    // can't probe account existence via differential responses. Rows are
    // created even for unknown emails; they expire via the TTL index.
    const issued = await issueCode(lcEmail, 'password_reset');
    if (issued.retryAfter) {
      return res.status(429).json(rateLimitedBody(issued.retryAfter));
    }

    // Send only if the user exists, off the request path, so the response
    // and its timing are the same either way. The brand lookup (D14: the
    // verified tenant host when this user belongs there, else the home org)
    // runs inside that off-path chain for the same reason.
    const user = await User.findOne({ email: lcEmail }).select('_id email').lean();
    if (user) {
      sendPasswordResetCode(user, issued.code, req)
        .catch((err) => console.error('Failed to send reset email:', err.message));
    }

    res.json({ message: 'If an account exists, a reset code has been sent' });
  } catch (error) {
    console.error('Forgot password error:', error.message);
    res.status(500).json({ error: 'Failed to process request' });
  }
};

// ─── VERIFY RESET CODE → returns a reset token ────────────────

const verifyResetCode = async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const { code } = req.body;

    const check = await consumeCode(email, 'password_reset', code);
    if (check.reason === 'daily_limit') return res.status(429).json(CODE_DAILY_LIMIT_BODY);
    if (!check.ok) {
      return res.status(400).json({
        error: check.reason === 'too_many' ? 'Too many attempts. Request a new code.' : 'Invalid or expired code',
      });
    }

    const user = await User.findOne({ email });
    if (!user) {
      return res.status(400).json({ error: 'User not found' });
    }

    // One live reset token per user.
    await ResetToken.deleteMany({ userId: user._id });
    const resetToken = await user.generatePasswordResetToken();

    res.json({ resetToken });
  } catch (error) {
    console.error('Verify reset code error:', error.message);
    res.status(500).json({ error: 'Verification failed' });
  }
};

// ─── VALIDATE RESET TOKEN ──────────────────────────────────────

const validateResetToken = async (req, res) => {
  try {
    const { token } = req.query;

    if (!token || typeof token !== 'string') {
      return res.json({ valid: false });
    }

    const hashedToken = crypto.createHash('sha256').update(token).digest('hex');
    const resetTokenDoc = await ResetToken.findOne({
      hashedToken,
      expiresAt: { $gt: Date.now() },
    });

    res.json({ valid: !!resetTokenDoc });
  } catch (error) {
    res.json({ valid: false });
  }
};

// ─── RESET PASSWORD ────────────────────────────────────────────

const resetPassword = async (req, res) => {
  try {
    const { token, password } = req.body;

    if (!token || !password) {
      return res.status(400).json({ error: 'Token and password are required' });
    }

    const user = await User.findByResetToken(token);
    if (!user) {
      return res.status(400).json({ error: 'Invalid or expired reset token' });
    }

    // The code went to user.email, which proves the inbox. Whoever held an
    // unverified account before that did not prove it, so a Google link they
    // made is dropped along with their sessions.
    if (!user.verified && user.socialAccounts?.google) {
      user.socialAccounts.google = undefined;
    }
    user.password = password; // hashed by pre-save hook
    user.verified = true;
    user.verificationToken = undefined;
    user.verificationExpires = undefined;
    // A pending email change was asked for by whoever held the old password.
    emailChange.clearPendingEmail(user);
    user.failedLoginAttempts = 0;
    user.lockUntil = undefined;
    await user.invalidateTokens(); // bumps tokenVersion and saves

    // End all sessions
    await Session.updateMany(
      { userId: user._id, status: 'active' },
      { status: 'ended' }
    );

    // Every reset token of this user, not only the one used.
    await ResetToken.deleteMany({ userId: user._id });

    res.json({ message: 'Password reset successful' });
  } catch (error) {
    console.error('Reset password error:', error.message);
    res.status(500).json({ error: 'Failed to reset password' });
  }
};

// ─── GOOGLE OAUTH ──────────────────────────────────────────────

/**
 * D3: an UNVERIFIED account matched by email was never proven by whoever made
 * it, so Google is the first proof of the inbox. Remove everything the
 * creator controls (password, sessions, reset and verify tokens, pending email
 * change) before linking. The caller saves.
 */
async function resetPlantedAccount(user) {
  user.password = undefined;
  user.tokenVersion = (user.tokenVersion || 0) + 1;
  user.verificationToken = undefined;
  user.verificationExpires = undefined;
  emailChange.clearPendingEmail(user);
  user.failedLoginAttempts = 0;
  user.lockUntil = undefined;
  await Session.updateMany({ userId: user._id, status: 'active' }, { $set: { status: 'ended' } });
  await ResetToken.deleteMany({ userId: user._id });
  console.warn(`[auth] Google sign-in claimed unverified account user=${user._id}; password and sessions cleared`);
}

const googleAuth = async (req, res) => {
  try {
    const { credential, inviteToken } = req.body;

    if (!credential) {
      return res.status(400).json({ error: 'Google credential is required' });
    }

    let googleUser;
    try {
      googleUser = await authMiddleware.verifyGoogleToken(credential);
    } catch (err) {
      console.error('Google token verification failed:', err.message);
      return res.status(401).json({ error: 'Google authentication failed' });
    }
    const { name, picture, googleId } = googleUser;
    const googleEmail = String(googleUser.email || '').trim().toLowerCase();

    if (googleUser.emailVerified !== true || !googleEmail || !googleId) {
      return res.status(403).json({
        error: 'Your Google email address is not verified',
        code: 'GOOGLE_EMAIL_UNVERIFIED',
      });
    }

    // D11/D12: the verified tenant host this sign-in arrived on, if any.
    // D11b: a failed lookup mints nothing.
    const { tenant, failed: tenantLookupFailed } = await tenantAccess.resolveTenantStrict(req);
    if (tenantLookupFailed) return res.status(503).json({ ...TENANT_LOOKUP_FAILED_BODY });
    const tenantOrgId = tenant ? tenant.orgId : null;

    // D3: the stable subject first, then the primary email.
    let user = await User.findOne({ 'socialAccounts.google.id': googleId });
    if (!user) user = await User.findOne({ email: googleEmail });

    let isNewUser = false;
    let activeWorkspaceId = null;

    if (user) {
      if (user.status === 'suspended') {
        return res.status(403).json({ error: 'This account is suspended. Contact support for help.' });
      }
      if (!isActiveStatus(user.status)) {
        return res.status(403).json({ error: 'This account has been deleted.' });
      }

      // D11: checked before anything about the account changes.
      if (tenant && !(await tenantAccess.hasTenantAccess(user, tenantOrgId))) {
        return res.status(403).json({ ...TENANT_ACCESS_DENIED_BODY });
      }

      // Only a Google email equal to the primary email proves it (V-CC-1).
      const provesPrimary = googleEmail === user.email;
      const wasUnverified = user.verified !== true;
      if (wasUnverified && provesPrimary) await resetPlantedAccount(user);

      user.socialAccounts = user.socialAccounts || {};
      user.socialAccounts.google = {
        id: googleId,
        email: googleUser.email,
        connected: new Date(),
        lastLogin: new Date(),
      };
      if (!user.profile?.name) {
        user.profile = user.profile || {};
        user.profile.name = displayName(name, googleEmail);
      }
      // Never replace a picture the user chose; only fill an empty one.
      if (picture && !user.profile?.picture) {
        user.profile = user.profile || {};
        user.profile.picture = picture;
      }
      if (wasUnverified && provesPrimary) {
        user.verified = true;
        user.verificationToken = undefined;
        user.verificationExpires = undefined;
      }
      await user.save();

      // Existing user clicking an invite link — accept before the org
      // self-heal so the membership (not a fresh personal org) wins.
      const inviteResult = await tryAcceptInviteForUser(inviteToken, user, null, { tenantOrgId });

      // After the invite, so a first verification through an invite gets the
      // inviting org's welcome (AUTH-2), not the platform's.
      if (wasUnverified && provesPrimary && isFirstVerification(user)) {
        sendWelcomeEmail(user, inviteResult?.org?._id ? { orgId: inviteResult.org._id } : { tenantOrgId });
      }

      // Self-heal: guarantee an existing Google user has an org (legacy /
      // failed-bootstrap accounts). Never on a tenant host and never for
      // invite-joined accounts (CRT-2, D13). No-op when they already have one.
      const healedResult = await tenantAccess.healOrgOnLogin(user, { tenant });
      activeWorkspaceId = inviteResult?.workspace?._id || healedResult?.workspace?._id || null;
    } else {
      // D12: a new account on a tenant host needs that tenant's invite for
      // this Google address. Checked before the account is created.
      let tenantInvite = null;
      if (tenant) {
        tenantInvite = inviteToken ? await inviteService.findValidInvite(inviteToken) : null;
        if (!tenantInvite || tenantInvite.email !== googleEmail || String(tenantInvite.organizationId) !== tenantOrgId) {
          return res.status(403).json({ ...INVITE_REQUIRED_BODY });
        }
      }
      // P17: a self-serve Google account (no invite for this address) passes
      // the disposable check and the bot check before it is created.
      let platformInvite = null;
      if (!tenant && inviteToken) {
        const candidate = await inviteService.findValidInvite(inviteToken).catch(() => null);
        if (candidate && candidate.email === googleEmail) platformInvite = candidate;
      }
      if (!tenant && !platformInvite) {
        if (isDisposableEmail(googleEmail)) return res.status(400).json({ ...EMAIL_DISPOSABLE_BODY });
        if (!(await passTurnstile(req, res))) return undefined;
      }
      isNewUser = true;
      const userId = await getNextUserId();
      user = await User.create({
        userId,
        email: googleEmail,
        profile: { name: displayName(name, googleEmail), picture },
        socialAccounts: {
          google: { id: googleId, email: googleUser.email, connected: new Date() },
        },
        verified: true,
        // Only on the account that is being CREATED. An existing user signing
        // in from a newsletter click keeps the first touch they were created
        // with; a login is not an acquisition.
        acquisition: acquisitionOf(req.body),
        // P17: canonical email, sr_did device id, hashed IP (repeat detection).
        ...freeBundle.signalsFromRequest(req, googleEmail),
      });
      activeWorkspaceId = await provisionNewAccount(user, { inviteToken, invite: tenantInvite || platformInvite, tenantOrgId });
    }

    const session = await createSession(req, user, tenantOrgId);
    const tokens = generateTokens(user, session._id, { tenantOrgId });

    res.json({
      user: toAuthUser(user, { activeWorkspaceId }),
      ...tokens,
      isNewUser,
    });
  } catch (error) {
    console.error('Google auth error:', error.message);
    res.status(500).json({ error: 'Google authentication failed' });
  }
};

// ─── REFRESH TOKEN ─────────────────────────────────────────────

const JWT_ERRORS = new Set(['JsonWebTokenError', 'TokenExpiredError', 'NotBeforeError']);

function verifyRefreshJwt(token) {
  // Pin algorithm and validate audience/issuer claims (set by generateRefreshToken)
  // to mitigate algorithm-confusion and cross-system token reuse.
  return jwt.verify(token, process.env.REFRESH_TOKEN_SECRET, {
    algorithms: ['HS256'],
    audience: process.env.JWT_AUDIENCE || 'SupaRank',
    issuer: process.env.JWT_ISSUER || 'SupaRank',
  });
}

const refreshToken = async (req, res) => {
  const { refreshToken: token } = req.body;
  if (!token) {
    return res.status(400).json({ error: 'Refresh token is required' });
  }

  let decoded;
  try {
    decoded = verifyRefreshJwt(token);
  } catch (error) {
    if (!JWT_ERRORS.has(error?.name)) console.error('Refresh token error:', error.message);
    return res.status(401).json({ error: 'Invalid refresh token' });
  }

  // D16: past this point a failure is the database, not the token. Answer
  // 503 so the Next proxy keeps the cookies through a DB blip.
  try {
    const validSession = mongoose.isValidObjectId(decoded.sessionId);
    const [user, session] = await Promise.all([
      User.findById(decoded.userId),
      validSession ? Session.findById(decoded.sessionId) : Promise.resolve(null),
    ]);
    if (!user) {
      return res.status(401).json({ error: 'User not found' });
    }

    if (user.tokenVersion !== decoded.tokenVersion) {
      return res.status(401).json({ error: 'Token has been revoked' });
    }

    if (!isActiveStatus(user.status)) {
      return res.status(401).json({ error: 'Account is not active' });
    }

    if (!session || session.status === 'ended' || String(session.userId) !== String(user._id)) {
      return res.status(401).json({ error: 'Session has been revoked' });
    }

    // D11: the tenant pin travels with the session. A token whose claim
    // disagrees with its session is refused, and a session pinned to one
    // tenant is never refreshed from another tenant's host. An unpinned
    // session refreshed on a verified tenant host becomes pinned to it
    // (pinning only ever narrows what the session can reach).
    const claim = decoded.tid ? String(decoded.tid) : null;
    let pinned = session.tenantOrgId ? String(session.tenantOrgId) : null;
    if (claim !== pinned) {
      return res.status(401).json({ error: 'Session has been revoked' });
    }
    const { tenant, failed: tenantLookupFailed } = await tenantAccess.resolveTenantStrict(req);
    // D11b: an unpinned session is never refreshed on a host we could not
    // check (it might be a tenant host). A pinned session keeps its pin, so
    // refreshing it is safe; only the cross-host check is skipped.
    if (tenantLookupFailed && !pinned) {
      return res.status(503).json({ ...TENANT_LOOKUP_FAILED_BODY });
    }
    if (tenant && pinned && tenant.orgId !== pinned) {
      return res.status(401).json({ error: 'Session has been revoked' });
    }
    const sessionUpdate = { lastActivity: new Date() };
    if (tenant && !pinned) {
      pinned = tenant.orgId;
      sessionUpdate.tenantOrgId = tenant.orgId;
    }

    await Session.updateOne({ _id: session._id }, { $set: sessionUpdate });

    // Sliding-expiry refresh: issue a fresh refresh token alongside the access
    // token so the refresh-token lifetime renews on every use. (Not full
    // rotation-with-reuse-detection — the old token remains valid until JWT
    // expiry; tracking issued-token nonces in DB would be required for that.)
    const accessToken = generateAccessToken(user, decoded.sessionId, { tenantOrgId: pinned });
    const newRefreshToken = generateRefreshToken(user, decoded.sessionId, { tenantOrgId: pinned });

    res.json({
      accessToken,
      refreshToken: newRefreshToken,
      user: toAuthUser(user),
    });
  } catch (error) {
    console.error('Refresh token error:', error.message);
    res.status(503).json({ error: 'Service temporarily unavailable' });
  }
};

// ─── LOGOUT ────────────────────────────────────────────────────

/**
 * C3: no authenticateToken in front. Ends the session named by a valid Bearer
 * access token, else by a valid body.refreshToken. Always 200, so a client
 * with an expired access token still ends its session.
 */
const logout = async (req, res) => {
  let claims = null;
  const authHeader = req.headers['authorization'];
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    try {
      claims = jwt.verify(authHeader.slice(7), process.env.ACCESS_TOKEN_SECRET, { algorithms: ['HS256'] });
    } catch { /* fall through to the refresh token */ }
  }
  if (!claims?.sessionId && typeof req.body?.refreshToken === 'string' && req.body.refreshToken) {
    try {
      claims = verifyRefreshJwt(req.body.refreshToken);
    } catch { /* nothing to end */ }
  }

  if (claims?.sessionId && mongoose.isValidObjectId(claims.sessionId) && mongoose.isValidObjectId(claims.userId)) {
    try {
      await Session.updateOne(
        { _id: claims.sessionId, userId: claims.userId },
        { $set: { status: 'ended' } }
      );
    } catch (error) {
      console.error('Logout error:', error.message);
    }
  }
  res.json({ message: 'Logged out successfully' });
};

// ─── GET PROFILE / VERIFY ──────────────────────────────────────

/**
 * The user authenticateToken already loaded (no picture, no onboarding), plus
 * one small read for those two. Falls back to a full read when the request did
 * not come through authenticateToken.
 */
async function loadAuthUserView(req) {
  const doc = req._authUserDoc;
  if (doc && String(doc._id) === String(req.user.userId)) {
    const extra = await User.findById(doc._id).select('profile.picture onboarding').lean();
    if (!extra) return null;
    return { user: doc, extras: { picture: extra.profile?.picture, onboarding: extra.onboarding } };
  }
  const user = await User.findById(req.user.userId);
  return user ? { user, extras: {} } : null;
}

const getProfile = async (req, res) => {
  try {
    const view = await loadAuthUserView(req);
    if (!view) {
      return res.status(404).json({ error: 'User not found' });
    }
    res.json(toAuthUser(view.user, { ...view.extras, includeCreatedAt: true }));
  } catch (error) {
    console.error('Get profile error:', error.message);
    res.status(500).json({ error: 'Failed to get profile' });
  }
};

const verify = async (req, res) => {
  try {
    // authenticateToken already refused an ended session; it skips that check
    // for a token without sessionId, so refuse those here.
    if (!req.user.sessionId) {
      return res.status(401).json({ error: 'Session has been revoked' });
    }

    const view = await loadAuthUserView(req);
    if (!view) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({ valid: true, user: toAuthUser(view.user, view.extras) });
  } catch (error) {
    console.error('Verify error:', error.message);
    res.status(500).json({ error: 'Verification failed' });
  }
};

module.exports = {
  emailSignup,
  emailLogin,
  verifyEmail,
  resendVerification,
  sendVerificationCode,
  forgotPassword,
  verifyResetCode,
  validateResetToken,
  resetPassword,
  googleAuth,
  refreshToken,
  logout,
  getProfile,
  verify,
  // Exported for tests.
  _internals: { issueCode, consumeCode, reserveLoginAttempt, reserveDailyCodeAttempt, CODE_MAX_ATTEMPTS, CODE_DAILY_MAX_ATTEMPTS },
};
