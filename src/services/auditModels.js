'use strict';

/**
 * The model list shared by Content Audit / Writing Quality and the AI Tracker
 * analyzer (QA B35). OpenRouter tries `models` in order, so a provider outage
 * degrades to the next model instead of failing. Override with AUDIT_MODELS
 * (comma separated, first is primary); at most 3 are sent.
 */
const AUDIT_DEFAULT_MODELS = ['moonshotai/kimi-k2-0905', 'moonshotai/kimi-k2.6', 'google/gemini-2.5-flash'];

function auditModels() {
  const fromEnv = (process.env.AUDIT_MODELS || '').split(',').map((m) => m.trim()).filter(Boolean);
  return (fromEnv.length ? fromEnv : AUDIT_DEFAULT_MODELS).slice(0, 3);
}

module.exports = { AUDIT_DEFAULT_MODELS, auditModels };
