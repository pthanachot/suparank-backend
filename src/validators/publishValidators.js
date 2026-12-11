/**
 * Zod schemas for the Publish endpoints (pub/SPEC.md section 5).
 *
 * One schema per endpoint, used with middleware/validateBody. Unknown keys
 * are dropped (zod's default), so a body can never set a field the service
 * does not whitelist. Messages are plain sentences and never echo a value:
 * the credential bodies carry passwords and tokens.
 */

const { z } = require('zod');
const { PROVIDERS, AUTH_METHODS } = require('../models/PublishConnection');

const OBJECT_ID = /^[0-9a-fA-F]{24}$/;
const MAX_FIELD_CHARS = 4096;

const idString = z.string({ invalid_type_error: 'Each id must be text.' }).trim().min(1, 'An id is empty.').max(200, 'An id is too long.');
const idList = (max) => z.array(idString, { invalid_type_error: 'Send a list of ids.' }).max(max, `Send at most ${max} ids.`);

const providerSchema = z.enum(PROVIDERS, { errorMap: () => ({ message: 'Choose a platform.' }) });
const methodSchema = z.enum(AUTH_METHODS, { errorMap: () => ({ message: 'Choose how to connect.' }) });

// Credential fields per method (SPEC section 4). The service keeps only the
// names the adapter declares.
const fieldsSchema = z
  .record(
    z.string({ invalid_type_error: 'Each detail must be text.' }).max(MAX_FIELD_CHARS, 'A detail is too long.'),
    { invalid_type_error: 'Fill in the connection details.', required_error: 'Fill in the connection details.' },
  )
  .refine((o) => Object.keys(o).length > 0, 'Fill in the connection details.')
  .refine((o) => Object.keys(o).length <= 12, 'Too many details were sent.');

// POST /connections
const createConnectionSchema = z.object({
  provider: providerSchema,
  method: methodSchema,
  name: z.string({ invalid_type_error: 'The name must be text.' }).trim().max(120, 'The name must be 120 characters or fewer.').optional(),
  fields: fieldsSchema,
});

// PUT /connections/:connectionId/credentials
const replaceCredentialsSchema = z.object({
  method: methodSchema,
  fields: fieldsSchema,
});

// POST /connections/wordpress/authorize
const wordpressAuthorizeSchema = z.object({
  siteUrl: z
    .string({ required_error: 'Enter the address of the WordPress site.', invalid_type_error: 'Enter the address of the WordPress site.' })
    .trim()
    .min(1, 'Enter the address of the WordPress site.')
    .max(900, 'This address is too long.'),
});

// PATCH /connections/:connectionId
const settingsSchema = z.object({
  defaultMode: z.enum(['draft', 'publish'], { errorMap: () => ({ message: 'Choose draft or publish.' }) }).optional(),
  defaultCategoryIds: idList(100).optional(),
  defaultTagIds: idList(100).optional(),
  defaultAuthorId: idString.nullable().optional(),
  featuredFromFirstImage: z.boolean({ invalid_type_error: 'Choose on or off.' }).optional(),
  uploadImages: z.boolean({ invalid_type_error: 'Choose on or off.' }).optional(),
  collectionId: idString.nullable().optional(),
  // Webflow: part of the post -> field slug ('' or null = not mapped). The
  // whole map is replaced; null rebuilds it from the collection.
  fieldMap: z
    .record(z.string().max(200, 'A field name is too long.').nullable())
    .refine((o) => Object.keys(o).length <= 50, 'Map at most 50 fields.')
    .nullable()
    .optional(),
  blogId: idString.nullable().optional(),
  memberId: idString.nullable().optional(),
}, { invalid_type_error: 'Settings must be an object.' });

const updateConnectionSchema = z
  .object({
    name: z.string({ invalid_type_error: 'The name must be text.' }).trim().min(1, 'Enter a name.').max(120, 'The name must be 120 characters or fewer.').optional(),
    settings: settingsSchema.optional(),
    editorsCanPublish: z.boolean({ invalid_type_error: 'Choose on or off.' }).optional(),
  })
  .refine((b) => b.name !== undefined || b.settings !== undefined || b.editorsCanPublish !== undefined, { message: 'There is nothing to change.' });

// POST /jobs
const jobOptionsSchema = z.object({
  slug: z.string({ invalid_type_error: 'The slug must be text.' }).trim().max(200, 'The slug must be 200 characters or fewer.').optional(),
  categoryIds: idList(50).optional(),
  tagIds: idList(50).optional(),
  tagNames: z.array(z.string().trim().min(1, 'A tag is empty.').max(100, 'A tag is too long.')).max(50, 'Send at most 50 tags.').optional(),
  authorId: idString.optional(),
  blogId: idString.optional(),
  featuredFromFirstImage: z.boolean({ invalid_type_error: 'Choose on or off.' }).optional(),
  trackUrl: z.boolean({ invalid_type_error: 'Choose on or off.' }).optional(),
}, { invalid_type_error: 'Options must be an object.' });

const createJobSchema = z.object({
  contentNumber: z.coerce
    .number({ invalid_type_error: 'Choose an article.' })
    .int('Choose an article.')
    .positive('Choose an article.'),
  connectionId: z.string({ required_error: 'Choose a connected site.', invalid_type_error: 'Choose a connected site.' }).regex(OBJECT_ID, 'Choose a connected site.'),
  mode: z.enum(['draft', 'publish', 'schedule'], { errorMap: () => ({ message: 'Choose draft, publish now or schedule.' }) }),
  // Checked by the service (PUBLISH_SCHEDULE_INVALID): at least 2 minutes ahead, at most a year.
  scheduledAt: z.string({ invalid_type_error: 'Pick a time for the schedule.' }).max(64, 'Pick a time for the schedule.').nullable().optional(),
  options: jobOptionsSchema.optional(),
});

// POST /api/publish/oauth/callback (the provider comes from the signed state)
const oauthCallbackSchema = z.object({
  provider: providerSchema.optional(),
  code: z.string({ required_error: 'The sign-in did not finish.' }).min(1, 'The sign-in did not finish.').max(4096, 'The sign-in did not finish.'),
  state: z.string({ required_error: 'The sign-in link is invalid.' }).min(1, 'The sign-in link is invalid.').max(4096, 'The sign-in link is invalid.'),
  shop: z.string().max(255, 'The store address is too long.').optional(),
  hmacQuery: z
    .record(z.string().max(4096, 'The sign-in link is invalid.'))
    .refine((o) => Object.keys(o).length <= 30, 'The sign-in link is invalid.')
    .optional(),
});

// POST /api/publish/wordpress/callback
const wordpressCallbackSchema = z.object({
  state: z.string({ required_error: 'The sign-in link is invalid.' }).min(1, 'The sign-in link is invalid.').max(4096, 'The sign-in link is invalid.'),
  siteUrl: z.string({ required_error: 'WordPress did not send the site address.' }).min(1, 'WordPress did not send the site address.').max(2048, 'The site address is too long.'),
  userLogin: z.string({ required_error: 'WordPress did not send the user name.' }).min(1, 'WordPress did not send the user name.').max(200, 'The user name is too long.'),
  password: z.string({ required_error: 'WordPress did not send the application password.' }).min(1, 'WordPress did not send the application password.').max(200, 'The application password is too long.'),
});

module.exports = {
  createConnectionSchema,
  replaceCredentialsSchema,
  wordpressAuthorizeSchema,
  updateConnectionSchema,
  createJobSchema,
  oauthCallbackSchema,
  wordpressCallbackSchema,
};
