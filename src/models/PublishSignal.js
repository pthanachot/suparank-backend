const mongoose = require('mongoose');

/**
 * A provider change seen in live traffic (pub/SPEC.md D17.4, section 3):
 * deprecation / sunset headers, a Shopify deprecated reason, an API version
 * mismatch, response shape drift or a status that suggests a removed
 * endpoint. Written only by services/publish/signals.js (buffered, at most
 * one write per key per minute per process). One row per { provider, key }
 * where key = kind + endpoint + normalized value; count sums the hits.
 * Rows expire 90 days after they were last seen.
 *
 * connectionIds holds up to MAX_CONNECTION_IDS distinct connections that
 * saw the signal. The monitor counts their organizations: a WordPress
 * signal alerts only when sites of 2 or more organizations show it (one
 * customer's plugin is not a WordPress change).
 *
 * value and endpoint never hold query strings, ids or secrets.
 */
const { Schema } = mongoose;

const KINDS = ['deprecation', 'sunset', 'deprecated_reason', 'version_mismatch', 'contract_drift', 'unexpected_status'];
const TTL_SECONDS = 90 * 24 * 60 * 60;
const MAX_CONNECTION_IDS = 20;

const publishSignalSchema = new Schema(
  {
    provider: { type: String, required: true },
    kind: { type: String, enum: KINDS, required: true },
    key: { type: String, required: true },
    value: { type: String, default: '', set: (v) => (v == null ? v : String(v).slice(0, 500)) },
    endpoint: { type: String, default: '' },
    count: { type: Number, default: 0 },
    firstSeenAt: { type: Date, default: Date.now },
    lastSeenAt: { type: Date, default: Date.now },
    sampleConnectionId: { type: Schema.Types.ObjectId, ref: 'PublishConnection', default: null },
    connectionIds: { type: [{ type: Schema.Types.ObjectId, ref: 'PublishConnection' }], default: undefined },
  },
  { timestamps: false }
);

publishSignalSchema.index({ provider: 1, key: 1 }, { unique: true });
publishSignalSchema.index({ lastSeenAt: 1 }, { expireAfterSeconds: TTL_SECONDS });

module.exports = mongoose.models.PublishSignal || mongoose.model('PublishSignal', publishSignalSchema);
module.exports.KINDS = KINDS;
module.exports.TTL_SECONDS = TTL_SECONDS;
module.exports.MAX_CONNECTION_IDS = MAX_CONNECTION_IDS;
