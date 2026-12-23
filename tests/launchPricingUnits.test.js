'use strict';

/**
 * Launch pricing (px/SPEC.md P3-P16, K2, K5): the pure parts, no database.
 *
 *  - P14 credit packs: catalog, paid-only flag, and the invariant that a pack
 *    never sells a credit for less than the highest paid plan's monthly price.
 *  - P4 v2 price catalog resolver: env override (and a mismatching override
 *    ignored), lookup keys in batches of 10, mismatch rejection, test-mode
 *    auto-create (idempotent: lookup_key, transfer_lookup_key, idempotency
 *    key), live mode never creates, the static legacy map, the ready gate,
 *    and the stripePrices facade.
 *  - K2 entitlement overlay (tierService.buildEffectiveConfig).
 *  - P10 plan change item math, P12 refund math.
 */

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { TIERS } = require('../src/scripts/configTiers');
const { CREDIT_PACKS, PACKS_REQUIRE_PAID_TIER, getPackById } = require('../src/config/creditPacks');
const { buildPriceManifest, LEGACY_PRICE_IDS } = require('../src/config/stripeCatalog');
const priceCatalog = require('../src/services/billing/priceCatalog');
const stripePrices = require('../src/config/stripePrices');
const { buildEffectiveConfig, isPaidSubscription, paidStatusQuery } = require('../src/services/tierService');
const planChange = require('../src/services/billing/planChange');
const { refundAmountFor, allocateRefund, currentPeriodInvoices } = require('../src/services/billing/refundPolicy');
const billingPolicy = require('../src/config/billingPolicy');

const tier = (t) => TIERS.find((x) => x.tier === t);

afterEach(() => priceCatalog._resetForTests());

// ─── P14 credit packs ───────────────────────────────────────────

describe('P14 credit packs', () => {
  test('catalog is 1,000 / $25, 3,000 / $69, 10,000 / $219', () => {
    assert.deepEqual(
      CREDIT_PACKS.map((p) => [p.id, p.credits, p.priceUsd]),
      [['credits-1k', 1000, 25], ['credits-3k', 3000, 69], ['credits-10k', 10000, 219]],
    );
    assert.equal(getPackById('credits-5k'), null, 'old pack ids are not sold');
  });

  test('INVARIANT: every pack price per credit >= the highest paid plan monthly price per credit', () => {
    const planRates = TIERS
      .filter((t) => t.tier !== 'free' && t.monthlyPrice > 0 && t.creditsPerMonth > 0)
      .map((t) => t.monthlyPrice / t.creditsPerMonth);
    const highest = Math.max(...planRates);
    assert.ok(highest > 0);
    for (const p of CREDIT_PACKS) {
      assert.ok(p.priceUsd / p.credits >= highest,
        `${p.id}: ${(p.priceUsd / p.credits).toFixed(4)} per credit is below the plan rate ${highest.toFixed(4)}`);
    }
  });

  test('packs are paid-plan only and never serialise their Stripe price id', () => {
    assert.equal(PACKS_REQUIRE_PAID_TIER, true);
    for (const p of CREDIT_PACKS) {
      assert.equal(p.requiresPaidTier, true);
      assert.equal(Object.keys(p).includes('stripePriceId'), false);
      assert.equal(JSON.stringify(p).includes('price_'), false);
    }
  });

  test('a pack price id comes from the catalog (null until resolved)', () => {
    assert.equal(getPackById('credits-1k').stripePriceId, null);
    priceCatalog._setForTests({ 'credits-1k': 'price_one_k' });
    assert.equal(getPackById('credits-1k').stripePriceId, 'price_one_k');
  });
});

// ─── P4 resolver against a fake Stripe ──────────────────────────

function priceFor(m, overrides = {}) {
  return {
    id: `price_${m.key.replace(/-/g, '_')}`,
    lookup_key: m.lookupKey,
    unit_amount: m.unitAmount,
    currency: 'usd',
    recurring: m.interval ? { interval: m.interval } : null,
    livemode: false,
    active: true,
    ...overrides,
  };
}

function fakeStripe({ prices = [], retrieve = {}, products = [] } = {}) {
  const calls = { list: [], create: [], createOpts: [], productCreate: [], retrieve: [] };
  const stripe = {
    calls,
    prices: {
      list: async (params) => {
        calls.list.push(params);
        return { data: prices.filter((p) => params.lookup_keys.includes(p.lookup_key)) };
      },
      retrieve: async (id) => {
        calls.retrieve.push(id);
        if (!retrieve[id]) throw Object.assign(new Error('No such price'), { statusCode: 404, code: 'resource_missing' });
        return retrieve[id];
      },
      create: async (params, opts) => {
        calls.create.push(params);
        calls.createOpts.push(opts);
        return { id: `price_created_${params.lookup_key}`, ...params };
      },
    },
    products: {
      list: () => ({
        async* [Symbol.asyncIterator]() { for (const p of products) yield p; },
      }),
      create: async (params, opts) => {
        calls.productCreate.push({ params, opts });
        return { id: `prod_${params.metadata.suparank_product}` };
      },
    },
  };
  return stripe;
}

describe('P4 price catalog resolver', () => {
  const manifest = buildPriceManifest();

  test('resolves every manifest key by lookup key, 10 keys per prices.list call', async () => {
    const stripe = fakeStripe({ prices: manifest.map((m) => priceFor(m)) });
    const { resolved, problems } = await priceCatalog.resolveAll({ stripe, env: {}, mode: 'test', autoCreate: false });
    assert.equal(Object.keys(resolved).length, manifest.length);
    assert.equal(problems.length, 0);
    assert.equal(stripe.calls.list.length, Math.ceil(manifest.length / 10));
    for (const c of stripe.calls.list) {
      assert.ok(c.lookup_keys.length <= 10);
      assert.equal(c.active, true);
    }
    assert.equal(resolved['pro-monthly'].source, 'lookup');
  });

  test('an env override that matches the manifest wins', async () => {
    const pro = manifest.find((m) => m.key === 'pro-monthly');
    const stripe = fakeStripe({
      prices: manifest.map((m) => priceFor(m)),
      retrieve: { price_env_pro: priceFor(pro, { id: 'price_env_pro', lookup_key: null }) },
    });
    const { resolved } = await priceCatalog.resolveAll({ stripe, env: { STRIPE_PRO_MONTHLY_PRICE_ID: 'price_env_pro' }, mode: 'test' });
    assert.equal(resolved['pro-monthly'].priceId, 'price_env_pro');
    assert.equal(resolved['pro-monthly'].source, 'env');
  });

  test('an env override at the OLD amount ($99 Pro) is ignored; the v2 lookup key is used', async () => {
    const pro = manifest.find((m) => m.key === 'pro-monthly');
    const stripe = fakeStripe({
      prices: manifest.map((m) => priceFor(m)),
      retrieve: { price_old99: priceFor(pro, { id: 'price_old99', unit_amount: 9900 }) },
    });
    const { resolved, problems } = await priceCatalog.resolveAll({ stripe, env: { STRIPE_PRO_MONTHLY_PRICE_ID: 'price_old99' }, mode: 'test' });
    assert.equal(resolved['pro-monthly'].priceId, 'price_pro_monthly');
    assert.equal(problems.length, 0, 'the key resolved, so no open problem');
  });

  test('a lookup-key price with the wrong amount or livemode is rejected (not mapped)', async () => {
    const prices = manifest.map((m) => priceFor(m));
    prices.find((p) => p.lookup_key === 'suparank_v2_agency_monthly').unit_amount = 1;
    prices.find((p) => p.lookup_key === 'suparank_v2_standard_monthly').livemode = true;
    const stripe = fakeStripe({ prices });
    const { resolved, problems } = await priceCatalog.resolveAll({ stripe, env: {}, mode: 'test', autoCreate: false });
    assert.equal(resolved['agency-monthly'], undefined);
    assert.equal(resolved['standard-monthly'], undefined);
    assert.ok(problems.some((p) => p.key === 'agency-monthly' && /amount/.test(p.problem)));
    assert.ok(problems.some((p) => p.key === 'standard-monthly' && /livemode/.test(p.problem)));
  });

  test('TEST mode auto-creates missing prices, idempotently (lookup_key, transfer_lookup_key, idempotency key)', async () => {
    const present = manifest.filter((m) => m.role === 'plan').map((m) => priceFor(m));
    const stripe = fakeStripe({ prices: present, products: [{ id: 'prod_seat', metadata: { suparank_product: 'extra-seat' } }] });
    const { resolved, problems } = await priceCatalog.resolveAll({ stripe, env: {}, mode: 'test', autoCreate: true, logger: () => {} });
    assert.equal(problems.length, 0);
    assert.equal(Object.keys(resolved).length, manifest.length);
    const created = stripe.calls.create.map((c) => c.lookup_key).sort();
    assert.deepEqual(created, manifest.filter((m) => m.role !== 'plan').map((m) => m.lookupKey).sort());
    for (let i = 0; i < stripe.calls.create.length; i++) {
      assert.equal(stripe.calls.create[i].transfer_lookup_key, true);
      assert.match(stripe.calls.createOpts[i].idempotencyKey, /^suparank-price-suparank_v2_/);
    }
    // The seat product was reused by its metadata tag; the others were created once each.
    const madeProducts = stripe.calls.productCreate.map((p) => p.params.metadata.suparank_product).sort();
    assert.deepEqual(madeProducts, ['credit-pack', 'extra-client']);
    assert.equal(resolved['agency-extra-client-monthly'].source, 'created');
  });

  test('LIVE mode never creates unless STRIPE_CATALOG_AUTOCREATE=on', async () => {
    assert.equal(priceCatalog.autoCreateAllowed('test', {}), true);
    assert.equal(priceCatalog.autoCreateAllowed('live', {}), false);
    assert.equal(priceCatalog.autoCreateAllowed('live', { STRIPE_CATALOG_AUTOCREATE: 'on' }), true);
    assert.equal(priceCatalog.autoCreateAllowed('test', { STRIPE_CATALOG_AUTOCREATE: 'off' }), false);
    const stripe = fakeStripe({ prices: [] });
    const { resolved, problems } = await priceCatalog.resolveAll({ stripe, env: {}, mode: 'live', autoCreate: false });
    assert.equal(Object.keys(resolved).length, 0);
    assert.equal(stripe.calls.create.length, 0);
    assert.equal(problems.length, manifest.length);
  });
});

describe('review fix: a price id is never forgotten once it resolved (retired map)', () => {
  const manifest = buildPriceManifest();
  const KEY = 'sk_test_retired';

  test('a re-resolve that moves a key to a new price retires the old id (role and plan kept, never sellable)', async () => {
    const prices = manifest.map((m) => priceFor(m));
    assert.equal(await priceCatalog.init({ stripe: fakeStripe({ prices }), env: { STRIPE_SECRET_KEY: KEY } }), true);
    const oldPro = priceCatalog.priceIdFor('pro-monthly');
    const oldClient = priceCatalog.priceIdFor('agency-extra-client-monthly');
    const oldSeat = priceCatalog.priceIdFor('agency-extra-seat-monthly');
    // The owner archived those prices and new ones took the lookup keys.
    for (const p of prices) {
      if ([oldPro, oldClient, oldSeat].includes(p.id)) p.id = `${p.id}_v2b`;
    }
    await priceCatalog.init({ stripe: fakeStripe({ prices }), env: { STRIPE_SECRET_KEY: KEY } });
    assert.equal(priceCatalog.priceIdFor('pro-monthly'), `${oldPro}_v2b`);
    assert.equal(priceCatalog.planForPriceId(oldPro), 'pro-monthly');
    assert.equal(priceCatalog.isSellable(oldPro), false);
    assert.equal(priceCatalog.addOnKindForPriceId(oldClient), 'extra-client');
    assert.equal(stripePrices.EXTRA_SEAT_PRICE_SET.has(oldSeat), true);
    assert.equal(stripePrices.PRICE_TO_PLAN[oldPro], 'pro-monthly');
    assert.equal(priceCatalog.status().retired, 3);
    // A third resolve still knows them.
    await priceCatalog.init({ stripe: fakeStripe({ prices }), env: { STRIPE_SECRET_KEY: KEY } });
    assert.equal(priceCatalog.planForPriceId(oldPro), 'pro-monthly');
  });

  test('ignored env overrides (old v4.1 ids) and retired env vars (Agency yearly) stay mapped, never sellable', async () => {
    const pro = manifest.find((m) => m.key === 'pro-monthly');
    const stripe = fakeStripe({
      prices: manifest.map((m) => priceFor(m)),
      retrieve: { price_old99: priceFor(pro, { id: 'price_old99', unit_amount: 9900 }) },
    });
    const env = {
      STRIPE_SECRET_KEY: KEY,
      STRIPE_PRO_MONTHLY_PRICE_ID: 'price_old99',
      STRIPE_AGENCY_YEARLY_PRICE_ID: 'price_agency_yearly_env',
      STRIPE_AGENCY_EXTRA_SEAT_YEARLY_PRICE_ID: 'price_agency_seat_yearly_env',
    };
    const { retired } = await priceCatalog.resolveAll({ stripe, env, mode: 'test' });
    assert.deepEqual(retired.price_old99, { key: 'pro-monthly', role: 'plan', planId: 'pro-monthly', source: 'env-ignored' });
    await priceCatalog.init({ stripe, env });
    assert.equal(priceCatalog.planForPriceId('price_old99'), 'pro-monthly');
    assert.equal(priceCatalog.isSellable('price_old99'), false);
    assert.equal(priceCatalog.planForPriceId('price_agency_yearly_env'), 'agency-yearly');
    assert.equal(priceCatalog.addOnKindForPriceId('price_agency_seat_yearly_env'), 'extra-seat');
    assert.equal(priceCatalog.isKnownPriceId('price_never_seen'), false);
  });

  test('a mismatching price that holds a lookup key is retired, not dropped', async () => {
    const prices = manifest.map((m) => priceFor(m));
    prices.find((p) => p.lookup_key === 'suparank_v2_agency_monthly').unit_amount = 1;
    const { resolved, retired } = await priceCatalog.resolveAll({ stripe: fakeStripe({ prices }), env: {}, mode: 'test', autoCreate: false });
    assert.equal(resolved['agency-monthly'], undefined);
    assert.equal(retired.price_agency_monthly.planId, 'agency-monthly');
    assert.equal(retired.price_agency_monthly.source, 'lookup-mismatch');
  });
});

describe('P4 catalog readers, legacy map and facade', () => {
  test('not ready: waitReady times out false; priceIdFor is null', async () => {
    assert.equal(priceCatalog.isReady(), false);
    assert.equal(await priceCatalog.waitReady(20), false);
    assert.equal(priceCatalog.priceIdFor('pro-monthly'), null);
  });

  test('a waiter resolves true as soon as the catalog is seeded', async () => {
    const waiting = priceCatalog.waitReady(2000);
    priceCatalog._setForTests();
    assert.equal(await waiting, true);
  });

  test('v2 ids are sellable; legacy ids resolve to their plan but are never sellable', () => {
    priceCatalog._setForTests();
    const pro = priceCatalog.planPriceId('pro', 'month');
    assert.equal(priceCatalog.planForPriceId(pro), 'pro-monthly');
    assert.equal(priceCatalog.isSellable(pro), true);
    const old99 = 'price_1TqgFlPViW8Lznb83LUTC8zG';
    assert.equal(LEGACY_PRICE_IDS[old99].planId, 'pro-monthly');
    assert.equal(priceCatalog.planForPriceId(old99), 'pro-monthly');
    assert.equal(priceCatalog.isSellable(old99), false, 'the old $99 Pro price can never be sold');
    assert.equal(priceCatalog.planPriceId('agency', 'year'), null, 'no Agency yearly');
  });

  test('add-on kinds: seats (v2 + legacy) and extra clients; packs and plans are not add-ons', () => {
    priceCatalog._setForTests();
    assert.equal(priceCatalog.addOnKindForPriceId(priceCatalog.priceIdFor('pro-extra-seat-yearly')), 'extra-seat');
    assert.equal(priceCatalog.addOnKindForPriceId('price_1TWnQNPViW8Lznb8af18ejPg'), 'extra-seat');
    assert.equal(priceCatalog.addOnKindForPriceId(priceCatalog.priceIdFor('agency-extra-client-monthly')), 'extra-client');
    assert.equal(priceCatalog.addOnKindForPriceId(priceCatalog.priceIdFor('credits-1k')), null);
    assert.equal(priceCatalog.planForPriceId(priceCatalog.priceIdFor('credits-1k')), null);
    assert.equal(priceCatalog.extraClientPriceIdForPlan('agency-monthly'), priceCatalog.priceIdFor('agency-extra-client-monthly'));
    assert.equal(priceCatalog.extraClientPriceIdForPlan('pro-monthly'), null);
  });

  test('stripePrices facade: PRICE_TO_PLAN is a live view, seat prices follow the catalog', () => {
    assert.equal(stripePrices.PRICE_TO_PLAN.price_1TWnXePViW8Lznb8eesFJjnR, 'agency-monthly', 'legacy ids stay mapped');
    assert.equal(stripePrices.EXTRA_SEAT_PRICES['pro-yearly'], null);
    priceCatalog._setForTests();
    const pro = priceCatalog.planPriceId('pro', 'month');
    assert.equal(stripePrices.PRICE_TO_PLAN[pro], 'pro-monthly');
    assert.equal(stripePrices.getPlanFromPriceId(pro), 'pro-monthly');
    assert.equal(stripePrices.EXTRA_SEAT_PRICES['pro-yearly'], priceCatalog.priceIdFor('pro-extra-seat-yearly'));
    assert.equal(stripePrices.EXTRA_SEAT_PRICES['standard-monthly'], null, 'Standard sells no seats');
    assert.equal(stripePrices.EXTRA_SEAT_PRICES['agency-yearly'], null);
    assert.equal(stripePrices.EXTRA_SEAT_PRICE_SET.has('price_1TWnYAPViW8Lznb8it4FshGA'), true);
    assert.equal(stripePrices.EXTRA_SEAT_PRICE_SET.has(pro), false);
  });

  test('status() reports booleans and counts only', () => {
    priceCatalog._setForTests({ 'credits-10k': null });
    const st = priceCatalog.status();
    assert.equal(st.ready, true);
    assert.equal(st.allResolved, false);
    assert.equal(st.resolved, st.total - 1);
  });
});

// ─── K2 entitlement overlay ─────────────────────────────────────

describe('K2 effective entitlement overlay', () => {
  const agency = { ...tier('agency') };
  const pro = { ...tier('professional') };

  test('extra clients: +1 workspace, +10 daily prompts, +100 new prompts/mo each', () => {
    const cfg = buildEffectiveConfig(agency, { tier: 'agency', sub: { status: 'active', purchasedExtraClients: 3 } });
    assert.equal(cfg.maxWorkspaces, 15 + 3);
    assert.equal(cfg.maxAiTrackerDailyPrompts, 150 + 30);
    assert.equal(cfg.maxAiTrackerPromptsPerMonth, agency.maxAiTrackerPromptsPerMonth + 300);
    assert.deepEqual({ ...cfg.effective }, { baseTier: 'agency', extraClients: 3, trial: null, overrides: false });
  });

  test('extras clamp to maxExtraClients (25) and never apply on plans without the add-on', () => {
    const cfg = buildEffectiveConfig(agency, { tier: 'agency', sub: { status: 'active', purchasedExtraClients: 99 } });
    assert.equal(cfg.maxWorkspaces, 40, '15 + 25 = 40 clients');
    const p = buildEffectiveConfig(pro, { tier: 'professional', sub: { status: 'active', purchasedExtraClients: 4 } });
    assert.equal(p.maxWorkspaces, 5);
    assert.equal(p.effective.extraClients, 0);
  });

  test('trial caps: 3 workspaces, 10 articles, min(plan, 75) daily prompts, 1,000 credits; no add-ons', () => {
    const endsAt = new Date('2027-01-01T00:00:00Z');
    const a = buildEffectiveConfig(agency, { tier: 'agency', sub: { status: 'trialing', purchasedExtraClients: 5, trialEndsAt: endsAt } });
    assert.equal(a.maxWorkspaces, 3);
    assert.equal(a.maxArticlesPerMonth, 10);
    assert.equal(a.maxAiTrackerDailyPrompts, 75);
    assert.equal(a.creditsPerMonth, 1000);
    assert.equal(a.effective.extraClients, 0, 'no add-ons while trialing');
    assert.equal(a.effective.trial.endsAt, endsAt);
    assert.equal(a.custom.whiteLabel, true, 'white-label stays on for an Agency trial');
    const p = buildEffectiveConfig(pro, { tier: 'professional', sub: { status: 'trialing' } });
    assert.equal(p.maxAiTrackerDailyPrompts, 50, 'min(plan 50, cap 75)');
    assert.equal(p.maxWorkspaces, 3);
  });

  test('AI Audits: 5 in a trial, and a plan row without the field stays without it (never 5)', () => {
    const trialing = { status: 'trialing', trialEndsAt: new Date('2027-01-01T00:00:00Z') };
    const cap = (config) => buildEffectiveConfig(config, { tier: 'agency', sub: trialing }).maxVisibilityAuditsPerMonth;
    assert.equal(cap({ ...agency, maxVisibilityAuditsPerMonth: 100 }), 5);
    assert.equal(cap({ ...agency, maxVisibilityAuditsPerMonth: 2 }), 2, 'min(plan, cap)');
    assert.equal(cap({ ...agency, maxVisibilityAuditsPerMonth: null }), 5);
    const { maxVisibilityAuditsPerMonth, ...without } = agency;
    assert.equal(cap(without), undefined);
  });

  test('review fix: a trial that never converted stays capped when its first charge fails (past_due)', () => {
    const trial = { trialStartedAt: new Date('2026-12-01'), trialEndsAt: new Date('2026-12-15'), trialConvertedAt: null, purchasedExtraClients: 2 };
    for (const status of ['past_due', 'incomplete', 'unpaid']) {
      const cfg = buildEffectiveConfig(agency, { tier: 'agency', sub: { ...trial, status } });
      assert.deepEqual(
        [cfg.maxWorkspaces, cfg.maxArticlesPerMonth, cfg.maxAiTrackerDailyPrompts, cfg.creditsPerMonth, cfg.effective.extraClients],
        [3, 10, 75, 1000, 0], status);
    }
    const active = buildEffectiveConfig(agency, { tier: 'agency', sub: { ...trial, status: 'active' } });
    assert.equal(active.maxWorkspaces, 17, 'active: the first payment went through (full plan + extras)');
    const converted = buildEffectiveConfig(agency, { tier: 'agency', sub: { ...trial, trialConvertedAt: new Date(), status: 'past_due' } });
    assert.equal(converted.maxWorkspaces, 17, 'a converted subscription in dunning keeps the plan (D4)');
  });

  test('review fix: paid rule (D4) gives no past_due grace to a trial that never converted', () => {
    const now = new Date('2026-12-20T00:00:00Z');
    const recent = { status: 'past_due', pastDueSince: new Date('2026-12-19T00:00:00Z') };
    assert.equal(isPaidSubscription(recent, now), true, 'an ordinary failed renewal keeps the grace');
    assert.equal(isPaidSubscription({ ...recent, trialStartedAt: new Date('2026-12-05') }, now), false);
    assert.equal(isPaidSubscription({ ...recent, trialEndsAt: new Date('2026-12-19') }, now), false);
    assert.equal(isPaidSubscription({ ...recent, trialStartedAt: new Date('2026-12-05'), trialConvertedAt: new Date('2026-12-19') }, now), true);
    assert.equal(isPaidSubscription({ status: 'trialing', trialStartedAt: new Date('2026-12-05') }, now), true);
    const q = paidStatusQuery(now);
    const pastDue = q.$or.find((b) => b.status === 'past_due');
    assert.deepEqual(pastDue.$nor, [
      { trialStartedAt: { $ne: null }, trialConvertedAt: null },
      { trialEndsAt: { $ne: null }, trialConvertedAt: null },
    ]);
  });

  test('admin entitlementOverrides apply last (numbers and custom flags), above 40 clients too', () => {
    const cfg = buildEffectiveConfig(agency, {
      tier: 'agency',
      sub: { status: 'active', purchasedExtraClients: 30 },
      overrides: { maxExtraClients: 35, maxSeats: 30, custom: { monthlyClientEmails: false }, tier: 'free', bogus: 7 },
    });
    assert.equal(cfg.maxWorkspaces, 15 + 30, 'the override raised the extra-client clamp to 35');
    assert.equal(cfg.maxSeats, 30);
    assert.equal(cfg.custom.monthlyClientEmails, false);
    assert.equal(cfg.tier, 'agency', 'tier is never overridden');
    assert.equal('bogus' in cfg, false, 'unknown fields are ignored');
    assert.equal(cfg.effective.overrides, true);
  });

  test('returns a frozen copy: the cached tier config is never mutated; seats are not folded in', () => {
    const base = { ...agency, custom: { ...agency.custom } };
    const snapshot = JSON.stringify(base);
    const cfg = buildEffectiveConfig(base, { tier: 'agency', sub: { status: 'active', purchasedExtraClients: 2, purchasedExtraSeats: 4 } });
    assert.equal(JSON.stringify(base), snapshot);
    assert.ok(Object.isFrozen(cfg));
    assert.ok(Object.isFrozen(cfg.custom));
    assert.equal(cfg.maxSeats, agency.maxSeats, 'extra seats stay at their four call sites');
    assert.equal(buildEffectiveConfig(null, {}), null);
  });
});

// ─── P10 plan change, P12 refund math ───────────────────────────

describe('P10 plan change item math', () => {
  test('direction: higher tier or month->year is an upgrade; the rest waits for the period end', () => {
    assert.equal(planChange.changeDirection('standard-monthly', 'pro-monthly'), 'upgrade');
    assert.equal(planChange.changeDirection('pro-monthly', 'pro-yearly'), 'upgrade');
    assert.equal(planChange.changeDirection('pro-yearly', 'pro-monthly'), 'downgrade');
    assert.equal(planChange.changeDirection('agency-monthly', 'pro-yearly'), 'downgrade');
    assert.equal(planChange.changeDirection('pro-monthly', 'pro-monthly'), 'same');
  });

  test('leaving Agency drops the extra-client item; Standard drops seats; month->year moves seats to the yearly seat price', () => {
    const kindOf = (id) => ({ p_seat_m: 'extra-seat', p_client: 'extra-client' }[id] || null);
    const items = [
      { id: 'si_plan', price: { id: 'p_agency' }, quantity: 1 },
      { id: 'si_seat', price: { id: 'p_seat_m' }, quantity: 2 },
      { id: 'si_client', price: { id: 'p_client' }, quantity: 4 },
    ];
    const toPro = planChange.itemChanges({ items, planItemId: 'si_plan', toPlanId: 'pro-yearly', toPriceId: 'p_pro_y', kindOf, toSeatPriceId: 'p_seat_y' });
    assert.deepEqual(toPro.updateItems, [
      { id: 'si_plan', price: 'p_pro_y' },
      { id: 'si_seat', price: 'p_seat_y', quantity: 2 },
      { id: 'si_client', deleted: true },
    ]);
    assert.deepEqual(toPro.phaseItems, [{ price: 'p_pro_y', quantity: 1 }, { price: 'p_seat_y', quantity: 2 }]);
    assert.deepEqual(toPro.dropped, { seats: 0, clients: 4 });

    const toStd = planChange.itemChanges({ items, planItemId: 'si_plan', toPlanId: 'standard-monthly', toPriceId: 'p_std', kindOf, toSeatPriceId: null });
    assert.deepEqual(toStd.dropped, { seats: 2, clients: 4 });
    assert.deepEqual(toStd.phaseItems, [{ price: 'p_std', quantity: 1 }]);
  });

  test('addInterval moves a unix time by one month or one year', () => {
    const jan31 = Date.UTC(2027, 0, 15) / 1000;
    assert.equal(planChange.addInterval(jan31, 'month'), Date.UTC(2027, 1, 15) / 1000);
    assert.equal(planChange.addInterval(jan31, 'year'), Date.UTC(2028, 0, 15) / 1000);
  });
});

describe('P12 refund by usage', () => {
  test('usage under 20% refunds the whole invoice', () => {
    const r = refundAmountFor({ invoiceAmount: 299, articleShare: 0.1, creditShare: 0.19 });
    assert.equal(r.fullRefund, true);
    assert.equal(r.refundAmount, 299);
  });

  test('otherwise amount x (1 - usage), usage = max(article share, credit share)', () => {
    const r = refundAmountFor({ invoiceAmount: 129, articleShare: 0.25, creditShare: 0.5 });
    assert.equal(r.fullRefund, false);
    assert.equal(r.usage, 0.5);
    assert.equal(r.refundAmount, 64.5);
    assert.equal(refundAmountFor({ invoiceAmount: 129, articleShare: 1.4 }).refundAmount, 0, 'never below 0');
  });

  test('review fix: a yearly plan keeps the used share of ONE month (usage / 12), not of the whole year', () => {
    const half = refundAmountFor({ invoiceAmount: 1290, creditShare: 0.5, periodMonths: 12 });
    assert.equal(half.fullRefund, false);
    assert.equal(half.usage, 0.5);
    assert.equal(half.refundAmount, 1236.25, '1,290 x (1 - 0.5 / 12)');
    assert.equal(refundAmountFor({ invoiceAmount: 1290, articleShare: 1, periodMonths: 12 }).refundAmount, 1182.5);
    assert.equal(refundAmountFor({ invoiceAmount: 1290, articleShare: 0.1, periodMonths: 12 }).refundAmount, 1290, 'under 20% of the month: all of it');
    assert.equal(refundAmountFor({ invoiceAmount: 129, creditShare: 0.5, periodMonths: 1 }).refundAmount, 64.5, 'monthly unchanged');
  });

  test('money review: a yearly plan keeps a used month at the MONTHLY list price (never below the monthly plan)', () => {
    // Pro yearly $1,290, all of month one used: keeps $129 (the monthly price), not $107.50.
    const full = refundAmountFor({ invoiceAmount: 1290, articleShare: 1, periodMonths: 12, monthlyListPrice: 129 });
    assert.equal(full.refundAmount, 1161);
    assert.equal(full.kept, 129);
    const half = refundAmountFor({ invoiceAmount: 1290, creditShare: 0.5, periodMonths: 12, monthlyListPrice: 129 });
    assert.equal(half.refundAmount, 1225.5, '1,290 - 129 x 0.5');
    // Standard yearly $290 at 40%: keeps 29 x 0.4.
    assert.equal(refundAmountFor({ invoiceAmount: 290, articleShare: 0.4, periodMonths: 12, monthlyListPrice: 29 }).refundAmount, 278.4);
    assert.equal(refundAmountFor({ invoiceAmount: 1290, articleShare: 0.1, periodMonths: 12, monthlyListPrice: 129 }).refundAmount, 1290, 'under 20%: all of it');
  });

  test('money review: scheduled tracker scans count as usage (max of article, credit, tracker share)', () => {
    // A Pro org that tracked its full prompt pool all month but wrote little.
    const r = refundAmountFor({ invoiceAmount: 129, articleShare: 0.1, creditShare: 0.1, trackerShare: 0.97 });
    assert.equal(r.fullRefund, false);
    assert.equal(r.usage, 0.97);
    assert.equal(r.refundAmount, 3.87);
    assert.equal(refundAmountFor({ invoiceAmount: 129, trackerShare: 0.1 }).fullRefund, true, 'light tracking alone stays under 20%');
  });

  test('review fix: the refund covers every paid invoice of the period, split so the cents add up', () => {
    const start = new Date('2026-12-01T00:00:00Z');
    const paid = [
      { invoiceId: 'in_prev', amount: 299, date: new Date('2026-11-01T00:00:00Z'), billingReason: 'subscription_create' },
      { invoiceId: 'in_plan', amount: 299, date: new Date('2026-11-30T23:30:00Z'), billingReason: 'subscription_cycle' },
      { invoiceId: 'in_client', amount: 12.26, date: new Date('2026-12-05T00:00:00Z'), billingReason: 'subscription_update' },
    ];
    const period = currentPeriodInvoices(paid, start);
    assert.deepEqual(period.map((p) => p.invoiceId), ['in_plan', 'in_client'], 'the renewal drafted just before the boundary counts');
    const parts = allocateRefund(period, 155.63);
    assert.equal(Math.round(parts.reduce((s, p) => s + p.refundAmount, 0) * 100), 15563);
    assert.ok(parts[0].refundAmount > parts[1].refundAmount);
    const full = allocateRefund(period, 311.26);
    assert.deepEqual(full.map((p) => p.refundAmount), [299, 12.26]);
    assert.deepEqual(currentPeriodInvoices(paid, null).map((p) => p.invoiceId), ['in_plan'], 'no period start: the newest PLAN invoice');
  });

  test('policy constants', () => {
    assert.equal(billingPolicy.REFUND_FULL_BELOW, 0.2);
    assert.equal(billingPolicy.REFUND_WINDOW_DAYS, 30);
    assert.equal(billingPolicy.TRIAL_DAYS, 14);
    assert.equal(billingPolicy.FOUNDING_SLOTS, 50);
    assert.deepEqual([...billingPolicy.THREE_DS_TIERS], ['agency']);
  });
});

describe('deploy review: test-mode checkout guard (pure)', () => {
  const { testModeCheckoutBlocked, SALES_CONTACT_URL } = require('../src/config/billingPolicy');
  test('blocks only production on a test key, unless allowlisted', () => {
    const prod = { NODE_ENV: 'production', STRIPE_SECRET_KEY: 'sk_test_x' };
    assert.equal(testModeCheckoutBlocked({ env: prod, email: 'a@b.io', orgId: 'o1' }), true);
    assert.equal(testModeCheckoutBlocked({ env: { ...prod, BILLING_TEST_CHECKOUT_ALLOWLIST: 'A@B.io' }, email: 'a@b.io' }), false);
    assert.equal(testModeCheckoutBlocked({ env: { ...prod, BILLING_TEST_CHECKOUT_ALLOWLIST: 'o1,o2' }, orgId: 'o2' }), false);
    assert.equal(testModeCheckoutBlocked({ env: { ...prod, BILLING_TEST_CHECKOUT_ALLOWLIST: '*' } }), false);
    assert.equal(testModeCheckoutBlocked({ env: { ...prod, STRIPE_SECRET_KEY: 'sk_live_x' } }), false, 'live key: open');
    assert.equal(testModeCheckoutBlocked({ env: { ...prod, STRIPE_SECRET_KEY: 'rk_test_x' } }), true, 'restricted test key too');
    assert.equal(testModeCheckoutBlocked({ env: { NODE_ENV: 'development', STRIPE_SECRET_KEY: 'sk_test_x' } }), false, 'dev and staging: open');
  });

  test('one "Talk to sales" mailbox: support@, the pricing page address', () => {
    assert.equal(SALES_CONTACT_URL, 'mailto:support@suparank.ai?subject=More%20than%2040%20clients');
    // When the frontend checkout sits next to this repo (px worktrees), its
    // pricing page link must use the same mailbox.
    const fs = require('node:fs');
    const path = require('node:path');
    const planData = path.join(__dirname, '..', '..', 'suparank', 'app', 'pricing', 'planData.ts');
    if (!fs.existsSync(planData)) return;
    const m = fs.readFileSync(planData, 'utf8').match(/SALES_HREF\s*=\s*["'`]mailto:([^?"'`]+)/);
    if (m) assert.equal(m[1], 'support@suparank.ai');
  });
});

describe('copy review: the plan is "Pro" wherever it is printed', () => {
  test('tier display name, Stripe product name, upgrade hint and tracker refusals', () => {
    const { TIERS } = require('../src/scripts/configTiers');
    assert.equal(TIERS.find((t) => t.tier === 'professional').displayName, 'Pro');
    const { buildPriceManifest } = require('../src/config/stripeCatalog');
    const pro = buildPriceManifest().find((m) => m.key === 'pro-monthly');
    assert.equal(pro.product.name, 'SupaRank Pro');
    const tierService = require('../src/services/tierService');
    assert.equal(tierService._upgradeHint('standard'), 'Upgrade to Pro for higher limits.');
    const { planLabel, promptChurnMessage } = require('../src/controllers/aiTrackerController').__test;
    assert.equal(planLabel('professional'), 'Pro');
    assert.equal(promptChurnMessage('standard', { maxAiTrackerPromptsPerMonth: 50 }, 50),
      'Your Standard plan adds up to 50 new prompts a month. You added 50 this month.');
    assert.equal(promptChurnMessage('free', { maxAiTrackerPromptsPerMonth: 5, aiTrackerPromptLimitType: 'lifetime' }, 5),
      'Your Free plan includes 5 AI Tracker prompts. You have used 5.');
    assert.doesNotMatch(promptChurnMessage('professional', { maxAiTrackerPromptsPerMonth: 500 }, 3), /professional|\u2014/);
  });
});
