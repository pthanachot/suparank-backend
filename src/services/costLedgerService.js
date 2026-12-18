/**
 * costLedgerService — the one entry point for recording an LLM call's cost.
 *
 * Every LLM call site calls record() with the tokens it observed; this service
 * prices the call via modelRegistry and writes one AiCostLedger row. It is
 * deliberately fire-and-forget and NEVER throws into the caller's hot path —
 * a logging failure must not break content generation, tracking, or audits.
 *
 * Usage:
 *   const costLedger = require('../services/costLedgerService');
 *   costLedger.record({
 *     action: 'tracker_scan',
 *     model: 'gpt-4o-mini',
 *     tokensIn, tokensOut,
 *     organizationId, workspaceId, userId, tier,
 *     metadata: { trackerId, engine: 'chatgpt' },
 *   });
 *
 * record() returns a Promise you may await in tests (to assert a row was
 * written), but production callers should NOT await it — let it run detached.
 */

const AiCostLedger = require('../models/AiCostLedger');
const { costFor } = require('../config/modelRegistry');
const { normalizeFees, openRouterCardFee } = require('../config/vendorFees');

const PRICING = Object.freeze(['registry', 'vendor_reported', 'engine', 'estimate', 'override']);

/**
 * The data vendor a model id names when the registry has no provider for it
 * (engine data-fee rows: 'dataforseo/...', 'serper/search', 'scrappey'), so
 * cost-by-provider splits vendors. '' otherwise.
 */
function inferProvider(model) {
  const m = String(model || '').toLowerCase();
  if (m.startsWith('dataforseo/')) return 'dataforseo';
  if (m.startsWith('serper/')) return 'serper';
  if (m.startsWith('scrappey')) return 'scrappey';
  return '';
}

/** A short id string for runId / promptId, or undefined (the field stays unset). */
function idString(v) {
  if (v == null || v === '') return undefined;
  const s = String(v).slice(0, 64);
  return s || undefined;
}

/**
 * Price and persist one LLM call.
 *
 * @param {Object} p
 * @param {string} p.action                logical activity (see AiCostLedger.action)
 * @param {string} p.model                 model id passed to the provider
 * @param {number} [p.tokensIn=0]
 * @param {number} [p.tokensOut=0]
 * @param {number} [p.images]              for per-image models, image count
 * @param {string|ObjectId} [p.organizationId]
 * @param {string|ObjectId} [p.workspaceId]
 * @param {string|ObjectId} [p.userId]
 * @param {string} [p.tier]
 * @param {boolean} [p.byok=false]         caller used their own key → costUsd forced to 0
 * @param {number} [p.costUsdOverride]      pre-computed USD cost (e.g. the Go engine's
 *                                          pipeline_cost) — used verbatim, skips token pricing
 * @param {Array<{vendor,kind,units,unitUsd,usd}>} [p.fees]  per-request vendor fees
 *                                          (K7, config/vendorFees.js). costUsd = token cost
 *                                          + sum(fees.usd) unless costUsdOverride is given.
 * @param {string} [p.provider]            explicit provider (data vendors: 'dataforseo',
 *                                          'serper'); wins over the registry's
 * @param {string} [p.pricing]             provenance: registry | vendor_reported | engine |
 *                                          estimate | override (derived when absent)
 * @param {string} [p.runId]               the run this call belongs to (tracker: scan id)
 * @param {string} [p.promptId]            tracker prompt id
 * @param {Object} [p.metadata]
 * @returns {Promise<import('mongoose').Document|null>} the row, or null on failure
 */
async function record(p) {
  try {
    if (!p || !p.action || !p.model) {
      console.warn('[costLedger] skipped: missing action/model', {
        action: p?.action,
        model: p?.model,
      });
      return null;
    }

    const tokensIn = Math.max(0, Math.round(p.tokensIn || 0));
    const tokensOut = Math.max(0, Math.round(p.tokensOut || 0));

    const priced = costFor(p.model, tokensIn, tokensOut, { images: p.images });
    const hasOverride = typeof p.costUsdOverride === 'number' && isFinite(p.costUsdOverride);
    const byok = !!p.byok;
    // Ledger fees (K7): clamped, usd recomputed when missing. OpenRouter's card
    // fee rides on a LIST-priced OpenRouter row only (SPEC T5): a cost the
    // vendor or engine reported is booked as reported.
    const fees = normalizeFees(p.fees);
    const tokenCostUsd = byok ? 0 : Math.max(0, Number(priced.costUsd) || 0);
    if (!byok && !hasOverride && priced.known && priced.provider === 'openrouter') {
      fees.push(...openRouterCardFee(tokenCostUsd));
    }
    const feeUsd = byok ? 0 : fees.reduce((s, f) => s + f.usd, 0);
    // A fee-only row (a Serper credit, a DataForSEO task) has no token price by
    // design: its cost is fully known, so it is not an "unknown model".
    const feeOnly = fees.length > 0 && tokensIn === 0 && tokensOut === 0;
    const unknownModel = !priced.known && !hasOverride && !feeOnly;
    if (unknownModel) {
      // Unknown model and no pre-computed cost — still record the call (tokens
      // + context) so it shows on the margin dashboard as un-priced and can be
      // back-filled.
      console.warn(`[costLedger] unknown model "${p.model}" (action=${p.action}) — recorded with costUsd=0`);
    }

    // BYOK: the customer's key paid for it, so our COGS is 0. Tokens are still
    // recorded for volume analytics. Otherwise prefer an explicit override
    // (a service that already priced the call) over registry token pricing.
    const costUsd = byok ? 0 : hasOverride ? Math.max(0, p.costUsdOverride) : tokenCostUsd + feeUsd;
    const pricing = PRICING.includes(p.pricing) ? p.pricing : hasOverride ? 'override' : 'registry';
    // The stored split always sums to costUsd. For a pre-priced row: the fees
    // given, the rest as tokens; with no fees, a call with no tokens (a data
    // vendor's reported cost) is all fee, any other is all tokens.
    let splitTokens = tokenCostUsd;
    let splitFees = feeUsd;
    if (hasOverride && !byok) {
      if (fees.length) {
        splitFees = Math.min(feeUsd, costUsd);
        splitTokens = costUsd - splitFees;
      } else if (tokensIn === 0 && tokensOut === 0) {
        splitFees = costUsd;
        splitTokens = 0;
      } else {
        splitFees = 0;
        splitTokens = costUsd;
      }
    }

    return await AiCostLedger.create({
      organizationId: p.organizationId || null,
      workspaceId: p.workspaceId || null,
      userId: p.userId || null,
      action: p.action,
      model: priced.resolved || p.model,
      provider: (typeof p.provider === 'string' && p.provider) || priced.provider || inferProvider(p.model),
      tokensIn,
      tokensOut,
      // Clamped like the token counts: this is multiplied into per-org totals
      // an operator acts on, and it originates (via the agent path) in an SSE
      // payload. Non-finite or negative would corrupt every sum over the window.
      images: Number.isFinite(Number(p.images)) ? Math.max(0, Math.round(Number(p.images))) : 0,
      costUsd,
      tokenCostUsd: splitTokens,
      feeUsd: splitFees,
      ...(fees.length ? { fees } : {}),
      pricing,
      ...(idString(p.runId) ? { runId: idString(p.runId) } : {}),
      ...(idString(p.promptId) ? { promptId: idString(p.promptId) } : {}),
      unknownModel,
      tier: p.tier || '',
      byok,
      metadata: p.metadata || {},
    });
  } catch (err) {
    // Never propagate — cost logging must not break the request.
    console.error('[costLedger] record failed:', err.message);
    return null;
  }
}

/**
 * Like record(), but resolves organizationId and tier from p.workspaceId when
 * they're not supplied — for call sites (background jobs, fire-and-forget
 * generations) that only have a workspace in hand. Same best-effort contract.
 */
async function recordForWorkspace(p) {
  try {
    let { organizationId, tier } = p;
    if (!organizationId && p.workspaceId) {
      // Lazy requires: keeps module load order independent of model registration.
      const Workspace = require('../models/Workspace');
      const ws = await Workspace.findById(p.workspaceId).select('organizationId').lean();
      organizationId = ws?.organizationId || null;
    }
    if (!tier && organizationId) {
      const tierService = require('./tierService');
      tier = (await tierService.getOrgTierConfig(organizationId))?.tier || '';
    }
    return await record({ ...p, organizationId, tier });
  } catch (err) {
    console.error('[costLedger] recordForWorkspace failed:', err.message);
    return null;
  }
}

/**
 * Convenience pass-through to the aggregation static, for dashboards/tests.
 */
function cogsBy(groupBy, opts) {
  return AiCostLedger.cogsBy(groupBy, opts);
}

module.exports = { record, recordForWorkspace, cogsBy, PRICING, inferProvider };
