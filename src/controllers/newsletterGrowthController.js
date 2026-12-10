/**
 * Admin API for newsletter list growth (signup source analytics).
 * Routes: routes/adminRoutes.js BLOCK F (flat, behind adminMiddleware).
 *
 * The promo settings themselves (pop-up, inline block) are saved through the
 * existing PUT /newsletter/settings with `{ promo }` (BLOCK B, audited there).
 * Errors are `{ error, code? }`.
 */
const growthService = require('../services/newsletter/growthService');
const settingsService = require('../services/newsletter/settingsService');

// GET /newsletter/growth?days=7|30|90
const getGrowth = async (req, res) => {
  try {
    const [stats, settings] = await Promise.all([
      growthService.signupStats({ days: req.query.days }),
      settingsService.getSettings(),
    ]);
    res.set('Cache-Control', 'no-store, private');
    // doubleOptIn: the UI explains the confirm rate (100% when it is off).
    return res.json({ ...stats, doubleOptIn: Boolean(settings.doubleOptIn) });
  } catch (err) {
    if (err && err.status === 400) return res.status(400).json({ error: err.message, ...(err.code && { code: err.code }) });
    console.error('[newsletter growth]', err);
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
};

module.exports = { getGrowth };
