/**
 * Public free-tool endpoints (mounted at /api/public/tools in index.js).
 * UNAUTHENTICATED by design — every route must:
 *   - go through toolGate (per-tool switch; production needs Turnstile set up),
 *     requireTurnstile (K8) and publicToolsGuard (honeypot + budget + global
 *     run cap + IP cap + cache)
 *   - validate input strictly (these routes touch paid provider APIs)
 *   - never read or return tenant data
 *   - log provider spend to AiCostLedger with action = publicToolsService.LEDGER_ACTION
 *
 * Tool endpoints land here in Phase 3.1+ (content-score, visibility checkers,
 * brief generator, share-of-voice).
 */
const express = require('express');
const router = express.Router();
const publicToolsService = require('../services/publicToolsService');
const publicToolsGuard = require('../middleware/publicToolsGuard');
const publicToolsController = require('../controllers/publicToolsController');
// K8 (abuse lane): Cloudflare Turnstile on the three paid-call endpoints.
const { requireTurnstile } = require('../middleware/turnstile');
const { toolGate, PAUSED_BODY } = publicToolsGuard;
const {
  validateVisibilityCheck,
  visibilityCacheInput,
  validateContentBrief,
  contentBriefCacheInput,
  validateShareOfVoice,
  shareOfVoiceCacheInput,
} = publicToolsController;

// MASTER KILL SWITCH (pricing launch S3: default ON). Everything under
// /api/public/tools 404s when PUBLIC_TOOLS_ENABLED=off|false|0 (read
// per-request so ops can flip it without a code change; the frontend twin is
// NEXT_PUBLIC_TOOLS_ENABLED, components/tools/registry.ts). Per-tool switches:
// publicToolsService.TOOL_SWITCHES.
router.use((req, res, next) => {
  if (publicToolsService.toolsEnabled()) return next();
  return res.status(404).json({ ...PAUSED_BODY });
});

const ENDPOINTS = ['visibility-check', 'content-brief', 'share-of-voice'];

/**
 * GET /api/public/tools/status
 * Health + degradation state for the tool pages. The frontend reads this on
 * tool-page load: `degraded: true` (budget used up) or a tool's
 * `available: false` switches its panel to a paused / come-back-tomorrow
 * state. Returns no spend numbers and no config detail.
 *   tools: { [pageSlug]: { available, paused } }
 *     paused     switched off (env) or, in production, Turnstile not set up
 *     available  not paused and today's budget and run cap still have room
 */
router.get('/status', async (req, res, next) => {
  try {
    const degraded = await publicToolsService.budgetExhausted();
    const capped = {};
    for (const ep of ENDPOINTS) capped[ep] = await publicToolsService.globalCapReached(ep);
    const tools = {};
    for (const [id, t] of Object.entries(publicToolsService.TOOL_SWITCHES)) {
      const { available } = publicToolsService.toolAvailability(id);
      tools[id] = { available: available && !degraded && !capped[t.endpoint], paused: !available };
    }
    res.json({ ok: true, degraded, tools });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/public/tools/visibility-check — one-shot AI visibility check:
 * one engine, up to 3 prompts, cited/mentioned/absent per prompt.
 * 3 checks/day/IP; results cached 24h.
 */
router.post(
  '/visibility-check',
  toolGate('visibility-check'),
  requireTurnstile({ mode: 'tool' }),
  publicToolsGuard({
    toolId: 'visibility-check',
    maxPerDay: 3,
    validate: validateVisibilityCheck,
    cacheInput: visibilityCacheInput,
  }),
  publicToolsController.visibilityCheck
);

/**
 * POST /api/public/tools/content-brief — free SEO brief from the live SERP:
 * LLM outline drawn from the top-10 titles + People-Also-Ask + related
 * searches. 2 briefs/day/IP; cached 7 days per keyword.
 */
router.post(
  '/content-brief',
  toolGate('content-brief'),
  requireTurnstile({ mode: 'tool' }),
  publicToolsGuard({
    toolId: 'content-brief',
    maxPerDay: 2,
    validate: validateContentBrief,
    cacheInput: contentBriefCacheInput,
  }),
  publicToolsController.contentBrief
);

/**
 * POST /api/public/tools/share-of-voice — your brand vs up to 3 competitors,
 * one prompt across all four AI engines; SoV computed from the same answers.
 * 2 runs/day/IP; full-coverage results cached 24h.
 */
router.post(
  '/share-of-voice',
  toolGate('share-of-voice'),
  requireTurnstile({ mode: 'tool' }),
  publicToolsGuard({
    toolId: 'share-of-voice',
    maxPerDay: 2,
    validate: validateShareOfVoice,
    cacheInput: shareOfVoiceCacheInput,
  }),
  publicToolsController.shareOfVoice
);

module.exports = router;
