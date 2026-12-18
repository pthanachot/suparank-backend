'use strict';

/**
 * The model list shared by Content Audit / Writing Quality and the AI Tracker
 * analyzer (QA B35). OpenRouter tries `models` in order, so a provider outage
 * degrades to the next model instead of failing. Override with AUDIT_MODELS
 * (comma separated, first is primary); at most 3 are sent.
 *
 * Models lane 2026-12-18 (SPEC M3): moonshotai/kimi-k2-0905 and
 * google/gemini-2.5-flash returned zero OpenRouter endpoints, so every audit
 * quietly ran on the second entry (kimi-k2.6, thinking on). The list is now
 * kimi-k2.5 (same Kimi K2 line, $0.50/$2.50), kimi-k2.6, then DeepSeek V4
 * Flash. All three accept reasoning switched off; do not put a Gemini 3.5+
 * model here (its reasoning is mandatory, see auditReasoning).
 */
const AUDIT_DEFAULT_MODELS = ['moonshotai/kimi-k2.5', 'moonshotai/kimi-k2.6', 'deepseek/deepseek-v4-flash'];

function auditModels() {
  const fromEnv = (process.env.AUDIT_MODELS || '').split(',').map((m) => m.trim()).filter(Boolean);
  return (fromEnv.length ? fromEnv : AUDIT_DEFAULT_MODELS).slice(0, 3);
}

// OpenRouter models whose reasoning cannot be switched off (catalogue
// `reasoning.mandatory`, 2026-12-18): sending {enabled:false} to them is a 400.
const MANDATORY_REASONING = [
  /^google\/gemini-3\.[5-9]-flash/,
  /^google\/gemini-3(\.\d+)?-pro/,
  /^google\/gemini-([4-9]|\d{2,})\./,
  /^anthropic\/claude-(sonnet|opus)-5\.5/,
  /^anthropic\/claude-(fable|mythos)/,
];

function reasoningIsMandatory(model) {
  const m = String(model || '').trim().toLowerCase();
  return MANDATORY_REASONING.some((re) => re.test(m));
}

/**
 * The OpenRouter `reasoning` field for an audit/analyzer request over
 * `models` (https://openrouter.ai/docs/guides/best-practices/reasoning-tokens):
 * `{ enabled: false }`, so Kimi K2.5/K2.6 (which think by default) answer
 * without thinking tokens. Thinking costs output tokens, adds latency, and can
 * eat the analyzer's max_tokens so the JSON comes back cut off. The same
 * value goes to every model in the fallback list, so when an AUDIT_MODELS
 * override names a model that cannot switch reasoning off, the field is left
 * out (undefined) rather than failing that hop with a 400.
 *
 * Spread into the body: `...auditReasoning(models)`.
 *
 * @param {string[]} models
 * @returns {{ reasoning?: { enabled: false } }}
 */
function auditReasoning(models = auditModels()) {
  if ((models || []).some(reasoningIsMandatory)) return {};
  return { reasoning: { enabled: false } };
}

/**
 * OpenRouter's own charge for a call (usage.cost, USD), or undefined when the
 * usage object does not carry a usable one. Book it as costUsdOverride: it is
 * right whichever endpoint served the call (SPEC M7 / models.md D10).
 */
function openRouterUsageCost(usage) {
  const c = usage && typeof usage.cost === 'number' ? usage.cost : NaN;
  return Number.isFinite(c) && c > 0 ? c : undefined;
}

module.exports = { AUDIT_DEFAULT_MODELS, auditModels, auditReasoning, reasoningIsMandatory, openRouterUsageCost };
