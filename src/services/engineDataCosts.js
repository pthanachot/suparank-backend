'use strict';

/**
 * Pricing launch A6: the SEO engine's billed vendor calls (Serper searches,
 * the DataForSEO volume task, Scrappey) as cost-ledger rows.
 *
 * POST /api/discover answers `data_costs` (rows shaped like analyze's
 * pipeline_steps: { step, model, cost }), on success and, since the A6 review,
 * on its error answers too (the searches billed before the failure). Every
 * backend caller of /api/discover records them here, with its own action and
 * metadata. An older engine sends none and nothing is recorded.
 *
 * Callers: analysisController.runAnalysis (action "analyze") and
 * driftService (action "drift"). publicToolsController books a flat estimate
 * per content-brief run today (switchon lane); the integrator switches it to
 * this helper once the ledger lane's fees land (see the lane NOTES).
 */

const costLedger = require('./costLedgerService');

/** The data_costs rows of a discover answer (an Array, else []). */
function dataCostRowsOf(body) {
  return body && Array.isArray(body.data_costs) ? body.data_costs : [];
}

/**
 * Records each priced row. Best effort, never throws. Returns how many rows
 * were handed to the ledger.
 *
 * @param {object} body       the discover answer (ok or error body)
 * @param {object} ctx
 * @param {string} ctx.action the ledger action ("analyze", "drift", ...)
 * @param {*} [ctx.orgId]
 * @param {*} [ctx.workspaceId]
 * @param {string} [ctx.tier]
 * @param {object} [ctx.metadata] merged into each row's metadata
 */
function recordDiscoverDataCosts(body, { action, orgId = null, workspaceId = null, tier = '', metadata = {} } = {}) {
  let n = 0;
  try {
    for (const r of dataCostRowsOf(body)) {
      const cost = Number(r && r.cost);
      if (!r || !r.model || !Number.isFinite(cost) || cost <= 0) continue;
      // LEDGER-FEES: a vendor data fee (step data:serper or
      // data:dataforseo_volume) booked through costUsdOverride. Convert to
      // `fees: [{ vendor, kind, units, unitUsd, usd }]` (contract K7).
      void costLedger.record({
        action,
        organizationId: orgId || null,
        workspaceId: workspaceId || null,
        tier: tier || '',
        model: String(r.model),
        tokensIn: 0,
        tokensOut: 0,
        costUsdOverride: cost,
        metadata: { ...metadata, step: String(r.step || ''), call: 'discover' },
      });
      n++;
    }
  } catch (e) {
    console.warn('[costLedger] discover data costs skipped:', e && e.message);
  }
  return n;
}

/**
 * The data_costs of a failed discover answer: reads its JSON body when there
 * is one. Never throws; [] when the body is not JSON.
 */
async function errorBodyOf(res) {
  try {
    const text = await res.text();
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

module.exports = { recordDiscoverDataCosts, dataCostRowsOf, errorBodyOf };
