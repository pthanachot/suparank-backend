/**
 * publicToolsGuard — request guard for the unauthenticated free-tool
 * endpoints. These are the only public compute endpoints in the API, so the
 * posture is deny-by-default: honeypot, per-IP daily cap, then the global
 * daily budget kill-switch. Cache lookups happen INSIDE the guard so cached
 * results stay free and don't consume the caller's daily allowance.
 *
 * Usage:
 *   router.post('/content-score',
 *     publicToolsGuard({ toolId: 'content-score', maxPerDay: 5, cacheInput: (req) => ({ url: req.body.url }) }),
 *     controller.contentScore
 *   );
 *
 * On a cache hit the guard responds directly with the cached payload
 * ({ cached: true, ...payload }) and never calls the controller.
 * When the budget is exhausted, or the tool's global daily run cap is reached
 * (pricing launch S3), it responds 503 { degraded: true } — the frontend
 * shows a "come back tomorrow" state instead of an error.
 *
 * toolGate(endpoint) runs BEFORE Turnstile and this guard on the paid-call
 * routes: a tool switched off by env, or (production) a paid-call tool while
 * Turnstile is not configured, answers 404 TOOL_PAUSED.
 */
const publicToolsService = require('../services/publicToolsService');

const PAUSED_BODY = Object.freeze({
  error: 'This tool is paused right now.',
  code: 'TOOL_PAUSED',
  paused: true,
});

const CAPACITY_BODY = Object.freeze({
  degraded: true,
  message: "Today's free-tool capacity is used up. Come back tomorrow, or sign up free to run it from your account.",
});

/** Per-tool switch + Turnstile readiness for one endpoint (see publicToolsService.TOOL_SWITCHES). */
function toolGate(endpoint) {
  return function gate(req, res, next) {
    const toolId = publicToolsService.toolForRequest(endpoint, req.body);
    // No page tool matches (an unknown engine): the guard's validation answers 400.
    if (!toolId) return next();
    const { available } = publicToolsService.toolAvailability(toolId);
    if (!available) return res.status(404).json({ ...PAUSED_BODY });
    return next();
  };
}

function publicToolsGuard({ toolId, maxPerDay, cacheInput, validate }) {
  if (!toolId || !maxPerDay || typeof cacheInput !== 'function') {
    throw new Error('publicToolsGuard requires toolId, maxPerDay, and cacheInput');
  }

  return async function guard(req, res, next) {
    try {
      // 1. Honeypot: real users never fill the hidden field. Respond with a
      //    generic error (no hint that the field is the reason).
      if (typeof req.body?._hp === 'string' && req.body._hp.length > 0) {
        return res.status(400).json({ error: 'invalid request' });
      }

      // 2. Input validation — BEFORE anything is metered, so malformed
      //    requests never consume the caller's daily allowance.
      if (validate) {
        const problem = validate(req);
        if (problem) return res.status(400).json({ error: problem });
      }

      // 3. Cache — free and unmetered.
      const input = cacheInput(req);
      const cached = await publicToolsService.getCached(toolId, input);
      if (cached) {
        return res.json({ cached: true, ...cached });
      }

      // 4. Global daily budget kill-switch (fee-aware) and the global
      //    per-tool run cap — checked BEFORE the per-IP counter so a
      //    degraded window doesn't burn anyone's allowance.
      if (await publicToolsService.budgetExhausted()) {
        return res.status(503).json({ ...CAPACITY_BODY });
      }
      if (await publicToolsService.globalCapReached(toolId)) {
        return res.status(503).json({ ...CAPACITY_BODY });
      }

      // 5. Per-IP daily cap.
      const { allowed, remaining } = await publicToolsService.consumeRateLimit(
        req.ip,
        toolId,
        maxPerDay
      );
      res.set('X-Tool-Checks-Remaining', String(remaining));
      if (!allowed) {
        return res.status(429).json({
          error: 'daily limit reached',
          message: `You've used today's free checks for this tool. Create a free account for more, or come back tomorrow.`,
        });
      }

      // 6. Take the global run (a race past the read-only check above gives
      //    the visitor's check back).
      if (!(await publicToolsService.consumeGlobalRun(toolId))) {
        await publicToolsService.refundRateLimit(req.ip, toolId, { global: false }).catch(() => {});
        return res.status(503).json({ ...CAPACITY_BODY });
      }

      // Expose plumbing to the controller for caching + cost logging.
      req.publicTool = { toolId, input };
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

publicToolsGuard.toolGate = toolGate;
publicToolsGuard.PAUSED_BODY = PAUSED_BODY;
publicToolsGuard.CAPACITY_BODY = CAPACITY_BODY;

module.exports = publicToolsGuard;
