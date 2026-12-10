/**
 * Zod schemas for the auth endpoints (Phase 20 input-validation rollout).
 *
 * Every schema uses `.passthrough()`: it validates the fields the handler reads
 * but never strips unknown keys, so it cannot accidentally drop a field a
 * controller depends on. Operator-injection keys are already removed upstream
 * by the global mongoSanitize middleware, so passthrough is safe here.
 *
 * Emails are trimmed, lowercased and must be ONE address (D14): a comma or
 * semicolon list would make nodemailer fan one request out to many inboxes.
 * New passwords follow the server policy (D12): at least 8 characters and at
 * most 72 bytes (bcrypt ignores the rest). Login keeps the lenient rule so
 * existing passwords still work.
 */
const { z } = require('zod');

// One address: a single '@', no list separators, whitespace, angle brackets,
// quotes, parentheses or group syntax, and a dot in the domain.
const SINGLE_EMAIL_RE = /^[^\s@,;:<>()"\\[\]]+@[^\s@,;:<>()"\\[\]]+\.[^\s@,;:<>()"\\[\].]+$/;

function isSingleEmailAddress(value) {
  return typeof value === 'string' && value.length <= 320 && SINGLE_EMAIL_RE.test(value);
}

const email = z
  .string({ required_error: 'email is required', invalid_type_error: 'email must be a string' })
  .trim()
  .toLowerCase()
  .min(1, 'email is required')
  .max(320, 'email too long')
  .refine(isSingleEmailAddress, 'Enter a valid email address');

// Login only: any existing password.
const password = z
  .string({ required_error: 'password is required', invalid_type_error: 'password must be a string' })
  .min(1, 'password is required')
  .max(200, 'password too long');

// Signup, reset and change: the server password policy (D12).
const PASSWORD_MAX_BYTES = 72;
const newPassword = z
  .string({ required_error: 'password is required', invalid_type_error: 'password must be a string' })
  .min(8, 'Password must be at least 8 characters')
  .refine((s) => Buffer.byteLength(s, 'utf8') <= PASSWORD_MAX_BYTES, 'Password is too long (72 bytes at most)');

const optToken = z.string().max(1000).optional();

/**
 * Anonymous newsletter attribution the browser reports back at signup
 * (frontend lib/attribution.ts -> backend services/newsletter/attribution.js).
 *
 * `.catch(undefined)` is the whole point: the shape is strict, but a value that
 * does not fit is DROPPED rather than rejected. Signing up must never fail,
 * slow down or 400 because of an analytics extra, and validateBody turns any
 * schema failure into a 400 for the whole request. The controller normalizes
 * again before storing, so nothing here is the only guard.
 */
const attribution = z
  .object({
    source: z.string().max(40),
    campaignId: z.string().max(64).optional(),
    landingPath: z.string().max(300).optional(),
    at: z.string().max(40).optional(),
  })
  .optional()
  .catch(undefined);

// Display name cap, shared with updateProfileSchema and Google sign-up.
const NAME_MAX = 100;

// POST /email-signup — { name, email, password, verificationCode?, inviteToken?, attribution? }
// The handler requires a code or a matching invite (D2).
const emailSignupSchema = z
  .object({
    // Same cap as PUT /api/users/profile, so a new name never blocks a Settings save.
    name: z.string({ invalid_type_error: 'name must be a string' }).trim().max(NAME_MAX, 'Name must be 100 characters or fewer').optional(),
    email,
    password: newPassword,
    verificationCode: z.string().trim().max(20).optional(),
    inviteToken: optToken,
    attribution,
  })
  .passthrough();

// POST /email-login — { email, password }
const emailLoginSchema = z.object({ email, password }).passthrough();

// POST /google-auth — { credential, inviteToken?, attribution? }
const googleAuthSchema = z
  .object({
    credential: z.string({ required_error: 'credential is required', invalid_type_error: 'credential must be a string' }).min(1, 'credential is required').max(5000, 'credential too long'),
    inviteToken: optToken,
    attribution,
  })
  .passthrough();

// POST /refresh-token — { refreshToken }
const refreshTokenSchema = z
  .object({ refreshToken: z.string({ required_error: 'refreshToken is required', invalid_type_error: 'refreshToken must be a string' }).min(1).max(2000) })
  .passthrough();

// POST /verify-email and /reset-password share a token; reset also carries password.
const verifyEmailSchema = z
  .object({ token: z.string({ required_error: 'token is required', invalid_type_error: 'token must be a string' }).min(1).max(500) })
  .passthrough();

const resetPasswordSchema = z
  .object({ token: z.string({ required_error: 'token is required', invalid_type_error: 'token must be a string' }).min(1).max(500), password: newPassword })
  .passthrough();

// Email-only endpoints — /resend-verification, /forgot-password
const emailOnlySchema = z.object({ email }).passthrough();

// POST /send-verification-code — { email, purpose? }. Only signup codes are
// sent here; reset codes go through /forgot-password (D14).
const sendVerificationCodeSchema = z
  .object({ email, purpose: z.enum(['signup'], { errorMap: () => ({ message: 'purpose must be "signup"' }) }).optional() })
  .passthrough();

// POST /verify-reset-code — { email, code }
const verifyResetCodeSchema = z
  .object({ email, code: z.string({ required_error: 'code is required', invalid_type_error: 'code must be a string' }).trim().min(1).max(20) })
  .passthrough();

module.exports = {
  emailSignupSchema,
  emailLoginSchema,
  googleAuthSchema,
  refreshTokenSchema,
  verifyEmailSchema,
  resetPasswordSchema,
  emailOnlySchema,
  sendVerificationCodeSchema,
  verifyResetCodeSchema,
  // Shared with other routers (change password, email change).
  email,
  newPassword,
  isSingleEmailAddress,
  PASSWORD_MAX_BYTES,
  NAME_MAX,
};
