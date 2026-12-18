const mongoose = require('mongoose');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const ResetToken = require('./ResetToken');

const socialAccountSchema = new mongoose.Schema(
  {
    id: String,
    email: String,
    connected: { type: Date, default: Date.now },
    lastLogin: Date,
  },
  { _id: false }
);

/**
 * Anonymous first-touch acquisition, written once at signup and never again.
 *
 * It answers one question for the owner: which newsletter issue brought this
 * account. It holds NO subscriber identity: no email, no subscriber id, no
 * token. A newsletter subscriber and a user stay separate records that are
 * never joined (see services/newsletter/attribution.js).
 *
 * `null` means "we do not know", which is the normal case: the browser only
 * remembers the campaign when the reader accepted analytics cookies, so counts
 * built on this are a floor, never a total.
 *
 * NOT the same thing as `onboarding.referralSources`, which is the person's own
 * answer to "how did you hear about us".
 *
 * No `required` and no `enum` on purpose: a surprise value must never be able
 * to fail validation and take a signup down with it. The values are normalized
 * by attribution.acquisitionFrom() before they get here.
 */
const acquisitionSchema = new mongoose.Schema(
  {
    source: String,
    campaignId: mongoose.Schema.Types.ObjectId,
    landingPath: String,
    at: Date,
  },
  { _id: false }
);

const userSchema = new mongoose.Schema(
  {
    userId: { type: Number, required: true, unique: true },
    email: { type: String, required: true, unique: true, trim: true, lowercase: true },
    password: String,
    verified: { type: Boolean, default: false },
    verificationToken: String,
    verificationExpires: Date,

    // Pending email change (Settings > Profile). The login email stays
    // `email` until the new address is confirmed through the emailed link
    // (services/emailChange.js). Only the sha256 of the link token is stored.
    pendingEmail: { type: String, trim: true, lowercase: true, default: undefined },
    pendingEmailTokenHash: { type: String, default: undefined },
    pendingEmailExpires: { type: Date, default: undefined },
    // tokenVersion when the change was requested. A password reset, password
    // change or revoke-all bumps tokenVersion, which voids the link.
    pendingEmailTokenVersion: { type: Number, default: undefined },
    status: {
      type: String,
      enum: ['active', 'suspended', 'deleted', 'pending_deletion'],
      default: 'active',
    },
    roles: { type: [String], default: ['member'] },
    tokenVersion: { type: Number, default: 0 },

    profile: {
      name: String,
      picture: String,
    },

    preferences: {
      timezone: String,
      emailNotifications: { type: Boolean, default: true },
    },

    socialAccounts: {
      google: socialAccountSchema,
    },

    stripeCustomerId: String,
    // One 14-day platform trial per owner (px/SPEC.md P11).
    trialUsedAt: { type: Date, default: null },
    // Deploy review: the Stripe mode the trial ran in (a TEST-mode trial on
    // the pre-cutover production key does not refuse a live trial) and the
    // org it was for (one trial per owner, checked atomically at the webhook).
    trialUsedLive: { type: Boolean, default: null },
    trialOrgId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', default: null },
    activeWorkspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', default: null },

    lastLogin: Date,
    lastActive: Date,
    failedLoginAttempts: { type: Number, default: 0 },
    lockUntil: Date,

    // In-app notification "seen" marker. Advanced to now() when the user opens
    // the bell; the unread badge counts announcements + notifications newer than
    // this (clamped to createdAt so a new signup never sees historical news).
    // A single timestamp, deliberately not per-item read state in v1. Must be a
    // declared field — Mongoose strict mode silently drops undeclared paths.
    notificationsSeenAt: { type: Date, default: null },

    // wl-fix D13: the account was CREATED through an org invite (email or
    // Google signup that accepted the invite). Such users skip SupaRank's own
    // onboarding questionnaire and are never auto-given a personal Free org by
    // the login self-heal (services/tenantAccess.healOrgOnLogin). Accounts that
    // predate the field are inferred from the member.join audit trail.
    joinedViaInvite: { type: Boolean, default: false },

    onboarding: {
      completed: { type: Boolean, default: false },
      skippedAt: Date,
      completedAt: Date,
      businessType: String,
      teamSize: String,
      role: String,
      interests: [String],
      referralSources: [String],
    },

    // See acquisitionSchema above. Stored as null when nothing is known, so
    // `acquisition.campaignId` is simply absent and the sparse index below
    // only ever holds the accounts we can actually attribute.
    acquisition: { type: acquisitionSchema, default: null },

    // ── P17 Free abuse controls (px/SPEC.md; services/freeBundle.js) ──
    // The address with gmail dots and any "+tag" removed
    // (utils/emailCanonical.js). Detection only: `email` stays the login.
    // Set at signup; older rows by src/scripts/migrateEmailCanonical.js.
    emailCanonical: { type: String, default: undefined },
    // Only on a DELETED account: HMAC of the canonical address, kept instead
    // of the plain one so a repeat signup is still recognised (freeBundle.js).
    // Removed with signupDeviceId 12 months after deletedAt (Privacy page;
    // accountDeletion.purgeExpiredDeletedAccountSignals, daily cron).
    emailCanonicalHash: { type: String, default: undefined },
    // When the account was deleted (accountDeletion.finalizeAccountDeletion).
    deletedAt: { type: Date, default: undefined },
    // The browser's first-party `sr_did` cookie at signup (a random id).
    signupDeviceId: { type: String, default: undefined },
    // HMAC-SHA256 of the signup IP (never the IP itself). Stored for review,
    // not used to withhold: offices and mobile networks share IPs.
    signupIpHash: { type: String, default: undefined },
    // This device or canonical email already had the Free bundle, so this
    // account got none: no sample credits and a Free article, keyword,
    // audit and tracker allowance of 0. Paid plans are not affected.
    freeBundleWithheld: { type: Boolean, default: false },
    freeBundleWithheldReason: { type: String, enum: ['email', 'device', 'admin'], default: undefined },
    freeBundleWithheldAt: { type: Date, default: undefined },
  },
  { timestamps: true }
);

// Indexes
userSchema.index({ 'socialAccounts.google.email': 1 });
userSchema.index({ stripeCustomerId: 1 }, { sparse: true });
// Google sign-in looks up by the stable subject first (D3). Not unique: older
// rows may hold duplicates from the email-keyed linking.
userSchema.index({ 'socialAccounts.google.id': 1 }, { sparse: true });
// Public POST /api/auth/verify-email looks up by this token.
userSchema.index({ verificationToken: 1 }, { sparse: true });
// ...and, when that misses, by the pending email change token (C1).
userSchema.index({ pendingEmailTokenHash: 1 }, { sparse: true });
// "How many accounts did this issue bring?" (newsletter campaign report and
// the growth tab). Sparse: attributed accounts are a small minority.
userSchema.index({ 'acquisition.campaignId': 1 }, { sparse: true });
// P17: repeat-signup lookups (services/freeBundle.js). Partial, not unique: a
// repeat is allowed an account, it only gets no Free bundle, and older rows
// may already share a canonical address.
userSchema.index(
  { emailCanonical: 1 },
  { partialFilterExpression: { emailCanonical: { $type: 'string' } } }
);
userSchema.index(
  { signupDeviceId: 1 },
  { partialFilterExpression: { signupDeviceId: { $type: 'string' } } }
);
userSchema.index(
  { emailCanonicalHash: 1 },
  { partialFilterExpression: { emailCanonicalHash: { $type: 'string' } } }
);

// Hash password before save
userSchema.pre('save', async function (next) {
  if (!this.isModified('password') || !this.password) return next();
  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(this.password, salt);
  next();
});

// Compare password
userSchema.methods.comparePassword = async function (candidatePassword) {
  if (!this.password) return false;
  return bcrypt.compare(candidatePassword, this.password);
};

// Check if account is locked
userSchema.methods.isLocked = function () {
  return !!(this.lockUntil && this.lockUntil > Date.now());
};

// Track login attempts
userSchema.methods.registerLoginAttempt = async function (success) {
  if (success) {
    this.failedLoginAttempts = 0;
    this.lockUntil = undefined;
    this.lastLogin = new Date();
  } else {
    this.failedLoginAttempts = (this.failedLoginAttempts || 0) + 1;
    if (this.failedLoginAttempts >= 5) {
      this.lockUntil = new Date(Date.now() + 30 * 60 * 1000); // 30 min lock
    }
  }
  await this.save();
};

// Check if user has a password set
userSchema.methods.hasPassword = function () {
  return !!this.password;
};

// Get connected OAuth providers
userSchema.methods.getConnectedProviders = function () {
  const providers = [];
  if (this.socialAccounts?.google?.id) providers.push('google');
  if (this.hasPassword()) providers.push('email');
  return providers;
};

// Generate password reset token
userSchema.methods.generatePasswordResetToken = async function () {
  const resetToken = crypto.randomBytes(32).toString('hex');
  const hashedToken = crypto.createHash('sha256').update(resetToken).digest('hex');

  await ResetToken.create({
    userId: this._id,
    hashedToken,
    expiresAt: Date.now() + 60 * 60 * 1000, // 1 hour
  });

  return resetToken;
};

// Find user by reset token
userSchema.statics.findByResetToken = async function (token) {
  const hashedToken = crypto.createHash('sha256').update(token).digest('hex');
  const resetTokenDoc = await ResetToken.findOne({
    hashedToken,
    expiresAt: { $gt: Date.now() },
  });
  if (!resetTokenDoc) return null;
  return this.findById(resetTokenDoc.userId);
};

// Invalidate all tokens
userSchema.methods.invalidateTokens = async function () {
  this.tokenVersion = (this.tokenVersion || 0) + 1;
  return this.save();
};

// Update last active
// Called (fire-and-forget) on every authenticated request. Throttled to one
// write a minute per user and written as a single-field update: a full
// save() per request was a write on every API call, and a whole-document
// save racing another save of the same user could overwrite its changes.
const LAST_ACTIVE_THROTTLE_MS = 60 * 1000;
userSchema.methods.updateLastActive = function () {
  const now = Date.now();
  const prev = this.lastActive instanceof Date ? this.lastActive.getTime() : 0;
  if (prev && now - prev < LAST_ACTIVE_THROTTLE_MS) return Promise.resolve(this);
  this.lastActive = new Date(now);
  return this.constructor.updateOne({ _id: this._id }, { $set: { lastActive: this.lastActive } }).exec();
};
userSchema.statics.LAST_ACTIVE_THROTTLE_MS = LAST_ACTIVE_THROTTLE_MS;

// Defense-in-depth: strip sensitive fields from any serialization (res.json,
// JSON.stringify, etc.) so a future controller that accidentally passes a
// raw User document downstream doesn't leak credentials. Controllers today
// already build explicit response objects — this is a belt-and-suspenders
// guard against regression.
userSchema.set('toJSON', {
  transform: (_doc, ret) => {
    delete ret.password;
    delete ret.verificationToken;
    delete ret.verificationExpires;
    delete ret.pendingEmailTokenHash;
    delete ret.pendingEmailExpires;
    delete ret.pendingEmailTokenVersion;
    delete ret.tokenVersion;
    delete ret.failedLoginAttempts;
    delete ret.lockUntil;
    // P17 abuse signals stay server side.
    delete ret.signupDeviceId;
    delete ret.signupIpHash;
    delete ret.emailCanonicalHash;
    delete ret.__v;
    return ret;
  },
});

module.exports = mongoose.model('User', userSchema);
