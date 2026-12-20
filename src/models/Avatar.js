const mongoose = require('mongoose');

const uploadSchema = new mongoose.Schema(
  {
    originalName: { type: String, required: true },
    // The archived copy in B2 (best effort since the UX pass: '' when B2 failed).
    b2Key: { type: String, default: '' },
    size: { type: Number, required: true },
    words: { type: Number, default: 0 },
    summary: { type: String, default: '' },
    status: { type: String, enum: ['learning', 'learned', 'failed'], default: 'learning' },
    // UX pass (issue 25): how the sample came in. Older records are files.
    kind: { type: String, enum: ['file', 'google_doc', 'web_page', 'text'], default: 'file' },
    sourceUrl: { type: String, default: '' },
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
      // UX pass (issue 24): the brand voice's fourth slider, same 0 to 100 scale.
      technicality: { type: Number, default: null, min: 0, max: 100 },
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
    // Brand Voice QA round 3: what the current samples were written about.
    // previewTopic is the workspace's own topic (its articles' keywords or
    // titles, or its site); previewGenericText is the plain "without the
    // avatar" text the comparison rewrote, so the page shows the same text.
    // Empty = an older sample (the page shows its old generic text).
    previewTopic: { type: String, default: '' },
    // Where previewTopic came from (workspaceTopic's source: 'keywords',
    // 'titles', 'site', or 'none' for the general fallback topic), so the page
    // only says "from this workspace" when it is (round 3 trace, N2).
    previewTopicSource: { type: String, default: '' },
    // UX pass (issue 26): the topic the user chose for the samples in Preview
    // & Test (PATCH …/avatars/:id/preview-topic). '' = automatic: the
    // writer's role or background, then the workspace's topic. When set, the
    // samples are about it (previewTopicSource 'user').
    previewTopicCustom: { type: String, trim: true, maxlength: 80, default: '' },
    previewGenericText: { type: String, default: '' },
    // Never-use words (voice and avatar) the samples still hold after their
    // one repair pass (M8). Empty = the samples follow the word lists.
    previewBannedWords: { type: [String], default: [] },
    // Tracer fix: the brand voice the current samples were written under
    // (findAvatarVoice at the time), so the page names that voice, and says so
    // when today's voice is another one. '' = written with no voice (a sample
    // run always sets both). Verifier fix: no default, so samples from before
    // this field read as "unknown" (absent), not as "no voice".
    previewVoiceId: { type: String },
    previewVoiceName: { type: String },
    active: { type: Boolean, default: true },
    // CE10 Major 8: when the writer was last switched on. New articles start
    // with the writer switched on most recently (contentVoice.findDefaultAvatar).
    // A writer never toggled counts from createdAt. UX pass (issue 23): new
    // writers start off (createAvatar sets active false unless asked).
    activatedAt: { type: Date },
    // Counts saves of the editor's persona fields (round 3, two-tabs check):
    // a save names the revision it was edited from and gets 409
    // AVATAR_CHANGED when someone saved since. Uploads, samples and the active
    // switch do not move it. Older records have none (read as 0).
    revision: { type: Number, default: 0 },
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
