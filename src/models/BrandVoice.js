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
    // When a user chose this voice: first saved it, or last turned it on. null = never
    // (the page's auto-created "Default", a New Voice not saved yet). An active
    // voice with no chosenAt that is still the untouched Default is dormant and
    // reads as off (activeBrandVoice.isDormantDefault).
    chosenAt: { type: Date, default: null },
    // When a user last turned this voice OFF with its switch (Brand Voice QA
    // round 3, M7). A save never turns such a voice back on, and it is never
    // put in use for the user when the voice in use is deleted. Turning it on
    // clears it. null = nobody switched it off.
    switchedOffAt: { type: Date, default: null },
    // The turn of the switch that last put this voice on (Workspace.voiceTurn).
    // Of two switches at the same moment the higher turn wins. Written only by
    // services/proVoice. Unset = switched on before turns existed.
    turn: { type: Number },
    // Counts saves of the editor's fields (name, settings, image style), for
    // the two-tabs check (round 3): a save names the revision it was edited
    // from and gets 409 VOICE_CHANGED when someone saved since. A toggle does
    // not move it. Older records have none (read as 0).
    revision: { type: Number, default: 0 },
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
