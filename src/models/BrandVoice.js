const mongoose = require('mongoose');

const brandVoiceSchema = new mongoose.Schema(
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
    name: { type: String, required: true, default: 'Default' },
    // The voice the editor's AI uses (one per workspace). A voice is off until
    // someone turns it on or saves it (services/activeBrandVoice).
    active: { type: Boolean, default: false },
    // When a user last chose this voice: saved it, or turned it on. null = never
    // (the page's auto-created "Default", a New Voice not saved yet). An active
    // voice with no chosenAt that is still the untouched Default is dormant and
    // reads as off (activeBrandVoice.isDormantDefault).
    chosenAt: { type: Date, default: null },
    locked: { type: Boolean, default: false },
    createdOnPlan: { type: String, enum: ['free', 'paid'], default: 'free' },
    filename: { type: String, default: 'brand_voice.md' },
    b2Key: { type: String, default: '' },
    content: { type: String, default: '' },
    // Image style for the writing engine: a preset name (e.g. "editorial",
    // "photorealistic-warm") or a free-text style prompt. Applied to all
    // AI-generated and AI-modified stock images so the site's visuals stay
    // consistent. Empty = no styling. Pushed per session via
    // writingEngine.pushImageStyle in aiController.setupSession.
    imageStyle: { type: String, default: '' },
    settings: {
      formality: { type: Number, default: 50, min: 0, max: 100 },
      warmth: { type: Number, default: 50, min: 0, max: 100 },
      humor: { type: Number, default: 50, min: 0, max: 100 },
      technicality: { type: Number, default: 50, min: 0, max: 100 },
      perspective: { type: String, default: 'you', enum: ['you', 'we', 'they'] },
      sentenceStyle: { type: String, default: 'mixed', enum: ['short', 'mixed', 'detailed'] },
      formattingHabits: { type: [String], default: [] },
      useWords: { type: [String], default: [] },
      avoidWords: { type: [String], default: [] },
    },
  },
  { timestamps: true }
);

brandVoiceSchema.index({ workspace: 1, active: 1 });

module.exports = mongoose.model('BrandVoice', brandVoiceSchema);
