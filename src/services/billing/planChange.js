/**
 * In-app plan change (px/SPEC.md P10). Stripe's customer portal cannot change
 * the plan of a subscription with more than one product (seats, extra
 * clients), so the app does it: upgrades now (always_invoice), downgrades at
 * the period end through a subscription schedule.
 *
 * Pure helpers: no Stripe, no database.
 */

const { TIERS } = require('../../scripts/configTiers');

const PLAN_RANK = { standard: 1, pro: 2, professional: 2, agency: 3 };

function planParts(planId) {
  const [plan, suffix] = String(planId || '').split('-');
  return { plan: plan === 'professional' ? 'pro' : plan, interval: suffix === 'yearly' ? 'year' : 'month' };
}

function tierCfgFor(plan) {
  const tier = plan === 'pro' ? 'professional' : plan;
  return TIERS.find((t) => t.tier === tier) || null;
}

/**
 * 'upgrade' (charge now) | 'downgrade' (at period end) | 'same'.
 * A higher tier is an upgrade. On the same tier, month -> year is an upgrade
 * (paid now) and year -> month a downgrade (at the end of the paid year).
 */
function changeDirection(fromPlanId, toPlanId) {
  if (fromPlanId === toPlanId) return 'same';
  const a = planParts(fromPlanId);
  const b = planParts(toPlanId);
  const ra = PLAN_RANK[a.plan] || 0;
  const rb = PLAN_RANK[b.plan] || 0;
  if (rb > ra) return 'upgrade';
  if (rb < ra) return 'downgrade';
  if (a.interval === b.interval) return 'same';
  return b.interval === 'year' ? 'upgrade' : 'downgrade';
}

/**
 * The item changes for a plan change.
 *
 * @param {object} args
 * @param {Array}  args.items             Stripe subscription items ([{ id, price: { id }, quantity }])
 * @param {string} args.planItemId        the plan line item id
 * @param {string} args.toPlanId          e.g. 'standard-monthly'
 * @param {string} args.toPriceId         Stripe price of the new plan
 * @param {Function} args.kindOf          priceId -> 'extra-seat' | 'extra-client' | null
 * @param {string|null} args.toSeatPriceId seat price of the new plan (null = no seats)
 * @param {string|null} args.toClientPriceId extra-client price on the new plan (null = none)
 * @returns {{ updateItems: Array, phaseItems: Array, dropped: { seats: number, clients: number } }}
 *   updateItems: for subscriptions.update (immediate)
 *   phaseItems:  the full item list of the next schedule phase (downgrade)
 */
function itemChanges({ items = [], planItemId, toPlanId, toPriceId, kindOf, toSeatPriceId = null, toClientPriceId = null }) {
  const updateItems = [{ id: planItemId, price: toPriceId }];
  const phaseItems = [{ price: toPriceId, quantity: 1 }];
  const dropped = { seats: 0, clients: 0 };
  const toCfg = tierCfgFor(planParts(toPlanId).plan);

  for (const it of items) {
    if (!it || it.id === planItemId) continue;
    const priceId = it.price?.id || it.price;
    const kind = kindOf(priceId);
    const qty = Number(it.quantity) || 0;
    if (kind === 'extra-seat') {
      if (toSeatPriceId && toCfg && toCfg.extraSeatPrice > 0) {
        if (toSeatPriceId !== priceId) updateItems.push({ id: it.id, price: toSeatPriceId, quantity: qty });
        phaseItems.push({ price: toSeatPriceId, quantity: qty });
      } else {
        updateItems.push({ id: it.id, deleted: true });
        dropped.seats += qty;
      }
    } else if (kind === 'extra-client') {
      if (toClientPriceId) {
        if (toClientPriceId !== priceId) updateItems.push({ id: it.id, price: toClientPriceId, quantity: qty });
        phaseItems.push({ price: toClientPriceId, quantity: qty });
      } else {
        updateItems.push({ id: it.id, deleted: true });
        dropped.clients += qty;
      }
    } else if (priceId) {
      // An unknown item: keep it as is on both paths.
      phaseItems.push({ price: priceId, quantity: qty || 1 });
    }
  }
  return { updateItems, phaseItems, dropped };
}

/** end_date (unix seconds) one interval after `startSec`. */
function addInterval(startSec, interval) {
  const d = new Date(startSec * 1000);
  if (interval === 'year') d.setUTCFullYear(d.getUTCFullYear() + 1);
  else d.setUTCMonth(d.getUTCMonth() + 1);
  return Math.floor(d.getTime() / 1000);
}

module.exports = {
  PLAN_RANK,
  planParts,
  changeDirection,
  itemChanges,
  addInterval,
};
