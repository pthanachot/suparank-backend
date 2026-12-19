const mongoose = require('mongoose');

/**
 * Last good v2 price map per Stripe mode (px/SPEC.md P4).
 *
 * services/billing/priceCatalog.js writes it after every successful resolve and
 * reads it at boot when Stripe cannot be reached, so webhooks still map price
 * ids to plans during a Stripe outage. One document per mode ('test' | 'live').
 */
const stripePriceCatalogSchema = new mongoose.Schema(
  {
    mode: { type: String, enum: ['test', 'live'], required: true, unique: true },
    version: { type: String, default: 'v2' },
    // key -> { priceId, unitAmount, currency, interval, lookupKey, source }
    prices: { type: mongoose.Schema.Types.Mixed, default: {} },
    // priceId -> { key, role, planId, source }: v2 (and env) ids that once
    // resolved or were sold and no longer do. Never sellable; they only keep
    // old subscriptions mapped (review fix, P4).
    retired: { type: mongoose.Schema.Types.Mixed, default: {} },
    resolvedAt: { type: Date, default: null },
  },
  { timestamps: true, minimize: false }
);

module.exports = mongoose.model('StripePriceCatalog', stripePriceCatalogSchema);
