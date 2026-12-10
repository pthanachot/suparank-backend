/**
 * Zod schemas for /api/users (Settings, onboarding, account deletion).
 *
 * Unlike authValidators these are .strict(): every field a handler reads is
 * listed, and an unknown key is a 400 rather than a silent pass-through. Caps
 * keep the User document small (authenticateToken and the members lists load
 * it often).
 */
const { z } = require('zod');
// Shared with the auth routes: D12 password policy and the D14 one-address rule.
const {
  newPassword,
  isSingleEmailAddress: isSingleEmail,
  PASSWORD_MAX_BYTES,
  NAME_MAX,
} = require('./authValidators');

// Re-auth input. Length-capped only: the stored hash decides if it is right.
const currentPassword = z
  .string({ invalid_type_error: 'Current password must be a string' })
  .max(200, 'Current password is too long');

// The settings page sends the current email on every save, so the format
// (one address, D14) is checked by the controller only when it changes, where
// it answers 400 INVALID_EMAIL (D4).
const profileEmail = z
  .string({ invalid_type_error: 'Email must be a string' })
  .trim()
  .toLowerCase()
  .max(320, 'Email is too long');

function isValidTimeZone(tz) {
  if (!/^[A-Za-z0-9_+\-/]{1,64}$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// D11: new data URLs only for png/jpeg/webp/gif, max 300 KB decoded;
// https URLs max 2048 chars. null or '' removes the picture.
const PICTURE_MAX_BYTES = 300 * 1024;
const DATA_URL_RE = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;
function decodedBase64Bytes(b64) {
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - pad;
}
const picture = z.union([
  z.null(),
  z.literal(''),
  z
    .string()
    .max(2048, 'Picture URL is too long')
    .refine((s) => {
      try {
        return new URL(s).protocol === 'https:';
      } catch {
        return false;
      }
    }, 'Picture must be an https URL or a PNG, JPEG, WebP or GIF image'),
  z
    .string()
    // Base64 of 300 KB is ~400 KB of text; reject before running the regex.
    .max(Math.ceil((PICTURE_MAX_BYTES * 4) / 3) + 64, 'Picture is larger than 300 KB')
    .refine((s) => DATA_URL_RE.test(s), 'Picture must be an https URL or a PNG, JPEG, WebP or GIF image')
    .refine((s) => decodedBase64Bytes(s.slice(s.indexOf(',') + 1)) <= PICTURE_MAX_BYTES, 'Picture is larger than 300 KB'),
]);

// PUT /api/users/profile
const updateProfileSchema = z
  .object({
    name: z
      .string({ invalid_type_error: 'Name must be a string' })
      .trim()
      .min(1, 'Name is required')
      .max(NAME_MAX, 'Name must be 100 characters or fewer')
      .optional(),
    email: profileEmail.optional(),
    currentPassword: currentPassword.optional(),
    cancelEmailChange: z.boolean().optional(),
    timezone: z
      .string({ invalid_type_error: 'Timezone must be a string' })
      .max(64, 'Timezone is too long')
      .refine(isValidTimeZone, 'Unknown timezone')
      .optional(),
    picture: picture.optional(),
    emailNotifications: z.boolean({ invalid_type_error: 'emailNotifications must be true or false' }).optional(),
  })
  .strict();

// POST /api/users/change-password
const changePasswordSchema = z
  .object({
    currentPassword: currentPassword.min(1, 'Current password is required'),
    newPassword,
  })
  .strict();

// POST /api/users/onboarding. Option keys are short snake_case ids
// (app/(dashboard)/onboarding/page.tsx STEPS); cap length and count.
const onboardingKey = z.string().trim().max(50, 'Value is too long');
const onboardingList = z.array(onboardingKey).max(20, 'Too many values');
const onboardingSchema = z
  .object({
    skip: z.boolean().optional(),
    businessType: onboardingKey.optional(),
    teamSize: onboardingKey.optional(),
    role: onboardingKey.optional(),
    interests: onboardingList.optional(),
    referralSources: onboardingList.optional(),
  })
  .strict();

// POST /api/users/accounts/:provider/connect
const connectAccountSchema = z
  .object({
    credential: z
      .string({ required_error: 'Credential is required', invalid_type_error: 'Credential must be a string' })
      .min(1, 'Credential is required')
      .max(5000, 'Credential is too long'),
  })
  .strict();

// A missing body (DELETE or POST with no content) reads as {}.
const orEmpty = (schema) => z.preprocess((v) => (v == null ? {} : v), schema);

// DELETE /api/users/me (D5). Body is optional for Google-only accounts.
const deleteAccountSchema = orEmpty(
  z.object({ currentPassword: currentPassword.optional() }).strict()
);

// Routes that take no body: accept an empty object only.
const emptyBodySchema = orEmpty(z.object({}).strict());

module.exports = {
  updateProfileSchema,
  changePasswordSchema,
  onboardingSchema,
  connectAccountSchema,
  deleteAccountSchema,
  emptyBodySchema,
  isSingleEmail,
  isValidTimeZone,
  PASSWORD_MAX_BYTES,
  PICTURE_MAX_BYTES,
};
