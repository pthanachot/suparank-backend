/**
 * Zod schemas for sitemap endpoints.
 *
 * One schema per endpoint. The middleware (validateBody) returns 400 with
 * field-level errors when the request body doesn't match — replacing the
 * old pattern of in-controller `if (!field) return 400` chains.
 *
 * This file is the reference template for rolling out Zod across the rest
 * of the API. Each new validator file should follow the same shape:
 *   - one named export per endpoint schema
 *   - field-level `.url()`, `.min()`, `.max()`, etc. for declarative validation
 *   - human-readable error messages that match what the old controllers used
 */

const { z } = require('zod');

// POST /api/workspace/:wn/sitemaps
//
// The controller normalizes URLs (adds https://, strips trailing slash) so
// we accept loose input here — just confirm it's a string with at least a
// hostname. The crawler-level `new URL()` validation in createSitemap will
// catch the remaining bad cases (BUG #9 fix).
const SCHEDULES = ['daily', 'weekly', 'monthly', 'manual'];

const createSitemapSchema = z.object({
  url: z
    .string({ required_error: 'Enter a website or sitemap URL.', invalid_type_error: 'Enter a website or sitemap URL.' })
    .min(1, 'Enter a website or sitemap URL.')
    .max(2048, 'The URL must be 2,048 characters or fewer.'),
  // Same limit as the Sitemap model (S11: the model's raw message leaked).
  label: z.string({ invalid_type_error: 'Label must be text.' }).max(100, 'Label must be 100 characters or fewer.').optional(),
  // Match the Sitemap model's enum. If more schedules are added, update both.
  schedule: z.enum(SCHEDULES, { errorMap: () => ({ message: 'Choose daily, weekly, monthly or manual crawls.' }) }).optional(),
});

// PATCH /api/workspace/:wn/sitemaps/:id (S20): rename, change the URL,
// change the crawl frequency.
const updateSitemapSchema = z.object({
  url: z
    .string({ invalid_type_error: 'Enter a website or sitemap URL.' })
    .min(1, 'Enter a website or sitemap URL.')
    .max(2048, 'The URL must be 2,048 characters or fewer.')
    .optional(),
  label: z.string({ invalid_type_error: 'Label must be text.' }).max(100, 'Label must be 100 characters or fewer.').optional(),
  schedule: z.enum(SCHEDULES, { errorMap: () => ({ message: 'Choose daily, weekly, monthly or manual crawls.' }) }).optional(),
});

module.exports = { createSitemapSchema, updateSitemapSchema };
