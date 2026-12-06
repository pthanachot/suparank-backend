const mongoose = require('mongoose');

const uploadSchema = new mongoose.Schema(
  {
    originalName: { type: String, required: true },
    b2Key: { type: String, required: true },
    size: { type: Number, required: true },
    words: { type: Number, default: 0 },
    summary: { type: String, default: '' },
    status: { type: String, enum: ['learning', 'learned', 'failed'], default: 'learning' },
  },
  { _id: true }
);

const avatarSchema = new mongoose.Schema(
  {
    workspace: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Workspace',
      required: true,
      index: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    filename: { type: String, default: 'avatar.md' },
    b2Key: { type: String, default: '' },
    content: { type: String, default: '' },
    // 1 to 60 characters, trimmed (Brand Voice QA D7; the controller checks
    // first and answers with a readable message). Counted in characters (code
    // points) as the controller and the editor count them: maxlength counts
    // UTF-16 units, so a name with emoji that both accept failed here with a
    // raw database message.
    name: {
      type: String,
      required: true,
      trim: true,
      validate: {
        validator: (v) => typeof v !== 'string' || [...v].length <= 60,
        message: 'Name must be 60 characters or fewer.',
      },
    },
    emoji: { type: String, default: '✍️' },
    // Design v3.1 SVG icon id (av1–av9). When set, the frontend renders it in
    // preference to emoji + avatarImage (useAvatars.ts AvatarAPI). Persisted so
    // the icon picker sticks across reloads.
    avatarIconId: { type: String, default: '', trim: true, maxlength: 20 },
    role: { type: String, trim: true, maxlength: 100, default: '' },
    experience: { type: String, trim: true, maxlength: 50, default: '' },
    tagline: { type: String, trim: true, maxlength: 200, default: '' },
    traits: { type: [String], default: [] },
    writingQuirks: { type: String, default: '' },
    toneOverrides: {
      formality: { type: Number, default: null, min: 0, max: 100 },
      warmth: { type: Number, default: null, min: 0, max: 100 },
      humor: { type: Number, default: null, min: 0, max: 100 },
    },
    vocabulary: {
      uses: { type: [String], default: [] },
      avoids: { type: [String], default: [] },
    },
    openingStyle: { type: String, default: '' },
    sample: { type: String, default: '' },
    background: { type: String, trim: true, default: '' },
    avatarImage: { type: String, default: '' },
    generatedSample: { type: String, default: '' },
    generatedComparison: { type: String, default: '' },
    previewsStale: { type: Boolean, default: false },
    previewsGenerating: { type: Boolean, default: false },
    previewRegenCount: { type: Number, default: 0 },
    previewRegenWindowStart: { type: Date, default: null },
    // Hash of the voice + avatar guide the current samples were written from.
    // A save that leaves it unchanged skips regeneration (nothing that shapes
    // the samples changed). Empty = unknown, so the next save regenerates.
    previewSourceHash: { type: String, default: '' },
    active: { type: Boolean, default: true },
    uploads: {
      type: [uploadSchema],
      default: [],
      validate: [arr => arr.length <= 5, 'Maximum 5 uploads per avatar'],
    },

    // Downgrade locking — locked avatars are read-only until the org upgrades
    locked: { type: Boolean, default: false },
    createdOnPlan: { type: String, enum: ['free', 'paid'], default: 'free' },
  },
  { timestamps: true }
);

avatarSchema.index({ workspace: 1, name: 1 });

module.exports = mongoose.model('Avatar', avatarSchema);
