const mongoose = require('mongoose');

/**
 * What one article looks like on one connected site (pub/SPEC.md D8, D9,
 * D16, section 3). One row per { contentId, connectionId }: the remote post
 * id, its remote status, the live URL, the media already uploaded (so an
 * update reuses them) and the slug, categories, tags and author the last
 * send set. "Unlink" deletes the row; deleting a connection keeps
 * its rows with connectionDeleted: true (history).
 */
const { Schema } = mongoose;

const MAX_WARNINGS = 10;

function capWarnings(v) {
  if (!Array.isArray(v)) return v;
  return v.slice(0, MAX_WARNINGS).map((s) => String(s).slice(0, 300));
}

const publishRecordSchema = new Schema(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    workspaceId: { type: Schema.Types.ObjectId, ref: 'Workspace', required: true, index: true },
    contentId: { type: Schema.Types.ObjectId, ref: 'Content', required: true, index: true },
    contentNumber: { type: Number, default: null },
    connectionId: { type: Schema.Types.ObjectId, ref: 'PublishConnection', required: true, index: true },
    provider: { type: String, required: true },
    remoteId: { type: String, default: null },
    remoteStatus: { type: String, enum: ['draft', 'scheduled', 'published', 'unknown'], default: 'unknown' },
    url: { type: String, default: null },
    editUrl: { type: String, default: null },
    slug: { type: String, default: null },
    // What the last send set on the post (absent / null = not known yet).
    // Each is written only by a send that sent it: an update that left the
    // post's categories, tags or author alone keeps the values from before.
    categoryIds: { type: [String], default: undefined },
    tagIds: { type: [String], default: undefined },
    authorId: { type: String, default: null },
    scheduledAt: { type: Date, default: null },
    firstPublishedAt: { type: Date, default: null },
    lastPublishedAt: { type: Date, default: null },
    lastSentAt: { type: Date, default: null },
    contentRevision: { type: Number, default: null },
    trackUrl: { type: Boolean, default: true },
    // { <sha256 of bytes or src>: { remoteId, url } } (D12).
    mediaMap: { type: Schema.Types.Mixed, default: () => ({}) },
    lastJobId: { type: Schema.Types.ObjectId, ref: 'PublishJob', default: null },
    lastError: {
      code: { type: String, default: null },
      message: { type: String, default: null },
      at: { type: Date, default: null },
    },
    connectionDeleted: { type: Boolean, default: false },
    warnings: { type: [String], default: [], set: capWarnings },
  },
  { timestamps: true, minimize: false }
);

publishRecordSchema.index({ contentId: 1, connectionId: 1 }, { unique: true });

module.exports = mongoose.models.PublishRecord || mongoose.model('PublishRecord', publishRecordSchema);
module.exports.MAX_WARNINGS = MAX_WARNINGS;
