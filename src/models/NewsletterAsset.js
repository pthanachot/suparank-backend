const mongoose = require('mongoose');

/**
 * One image uploaded from the newsletter editor (services/newsletter/imageService.js).
 *
 * The bytes live in B2 under `key` (images/newsletter/<yyyy>/<mm>/<16 hex>.<ext>),
 * served by the public /api/b2-image/* route. The public URL is NOT stored:
 * it is built from the key with appUrl() when the image is listed, so a domain
 * change does not leave stale URLs in the library. Emails keep the URL that was
 * inserted at the time (that is what "in use" looks for: the key path).
 *
 * `sha256` is unique: uploading the same bytes again returns the existing image
 * instead of storing a second copy.
 */
const CONTENT_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

const newsletterAssetSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, maxlength: 200 },
    filename: { type: String, default: '', maxlength: 200 },
    contentType: { type: String, enum: CONTENT_TYPES, required: true },
    bytes: { type: Number, required: true, min: 1 },
    width: { type: Number, required: true, min: 1 },
    height: { type: Number, required: true, min: 1 },
    sha256: { type: String, required: true, unique: true },
    uploadedBy: { type: String, default: '', maxlength: 320 },
  },
  { timestamps: true }
);

newsletterAssetSchema.index({ createdAt: -1 });

module.exports = mongoose.model('NewsletterAsset', newsletterAssetSchema);
module.exports.CONTENT_TYPES = CONTENT_TYPES;
