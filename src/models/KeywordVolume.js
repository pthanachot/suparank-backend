const mongoose = require('mongoose');

/**
 * Pricing launch A3: the SEO engine's keyword-volume cache, kept here so it
 * survives engine redeploys (the engine has no database and every push to
 * main restarts it, which used to re-bill DataForSEO for every keyword it had
 * looked up). services/volumeCacheSync pulls new engine entries into this
 * collection and pushes them back after an engine restart.
 *
 * _id is the engine's cache key "locationCode|languageCode|keyword".
 * Zero-volume rows are real negative entries (DataForSEO had no data); they
 * keep the engine from re-billing those keywords after a restart.
 */
const keywordVolumeSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    locationCode: { type: Number, default: 0 },
    languageCode: { type: String, default: '' },
    keyword: { type: String, required: true },
    searchVolume: { type: Number, default: 0 },
    competition: { type: String, default: '' },
    cpc: { type: Number, default: 0 },
    difficulty: { type: Number, default: 0 },
    fetchedAt: { type: Date, required: true },
    // fetchedAt + 30 days (the engine's cache TTL); the TTL index deletes it.
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false, timestamps: false, collection: 'keywordvolumes' },
);

keywordVolumeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.KeywordVolume || mongoose.model('KeywordVolume', keywordVolumeSchema);
