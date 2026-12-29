const mongoose = require('mongoose');
const Counter = require('./Counter');

const workspaceSchema = new mongoose.Schema(
  {
    workspaceNumber: { type: Number, required: true, unique: true },
    // The CREATOR, kept for history only (wl-fix D1). Never an authority for an
    // org workspace and never a notification recipient: authority comes from
    // the org (owner, accessScope 'all' admin, or a WorkspaceMember grant).
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      default: null,
      index: true,
      // Links workspace to an organization. null = legacy (pre-migration) only:
      // new workspaces always get an org (wl-fix D3), and the credit, quota and
      // feature gates refuse an org-less workspace with 403 ORG_REQUIRED.
    },
    name: { type: String, trim: true, maxlength: 50, default: 'My Workspace' },
    color: { type: String, default: '#6366F1' },
    isDefault: { type: Boolean, default: false },
    // RETIRED (wl-fix D2): grants nothing anywhere. Kept only so
    // scripts/migrateLegacyWorkspaceMembers.js can read and empty old entries.
    // The legacy POST/DELETE /api/workspaces/:id/members routes answer 410.
    members: {
      type: [
        {
          userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
          email: { type: String, required: true, lowercase: true, trim: true },
          addedAt: { type: Date, default: Date.now },
        },
      ],
      default: [],
      validate: [arr => arr.length <= 3, 'Maximum 3 members allowed per workspace'],
    },

    // Custom Voice (Dec 2026): the pro voice this workspace chose, a slug of
    // config/proVoices. It is the voice in use while the organization is on a
    // paid plan (services/proVoice, activeBrandVoice.findActiveVoice). Unset =
    // the active custom voice, or none. Written only by services/proVoice.
    proVoice: {
      type: new mongoose.Schema({
        slug: { type: String, required: true, maxlength: 60 },
        chosenAt: { type: Date, required: true },
        by: { type: String, default: '' },
      }, { _id: false }),
      default: undefined,
    },
    // Counts every time a voice of this workspace is switched on, so switches
    // at the same moment have an order (services/proVoice.takeTurn).
    voiceTurn: { type: Number },

    // Downgrade locking — locked workspaces are inaccessible until the org upgrades
    locked: { type: Boolean, default: false },

    // Client-billing lock (Phase 16) — SEPARATE from `locked`, which
    // downgradeService owns for tier downgrades. Set true when this workspace's
    // agency-billed ClientSubscription goes past_due/canceled; access is
    // suspended independently of any tier downgrade.
    // NOTE (wl-fix D27): clientLocked blocks the external 'client' role only
    // (resolveWorkspaceWithRole). Agency staff keep access and the frontend
    // shows a banner from this flag, which listWorkspaces returns as is.
    clientLocked: { type: Boolean, default: false },
    clientLockedAt: { type: Date, default: null },

    // Phase 17 auto-provisioning: the Stripe (connected-account) subscription id
    // this workspace was created FOR by a self-serve client checkout. Sparse-
    // unique so a webhook redelivery / concurrent delivery reuses this workspace
    // instead of leaking a duplicate. null for all normally-created workspaces.
    clientProvisionedSubId: { type: String, default: null },
  },
  { timestamps: true }
);

workspaceSchema.index({ userId: 1, workspaceNumber: 1 });
workspaceSchema.index({ userId: 1, name: 1 }, { unique: true });
workspaceSchema.index({ userId: 1, isDefault: 1 });
workspaceSchema.index({ 'members.userId': 1 });
// PARTIAL (not sparse): a sparse index still indexes documents whose field is
// present-but-null, and `default: null` above makes that EVERY normal workspace —
// so a plain sparse-unique index would collide on the 2nd workspace ever created.
// Restrict the unique index to rows that actually carry a provisioned sub id.
workspaceSchema.index(
  { clientProvisionedSubId: 1 },
  { unique: true, partialFilterExpression: { clientProvisionedSubId: { $type: 'string' } } }
);

// Generate random 6-digit workspace number (100000–999999).
// Accepts an optional Mongoose session so callers inside a transaction read
// their own writes consistently. NOTE: this only proposes a free number — the
// unique index on workspaceNumber is the real guard, so callers that create
// concurrently must retry on a duplicate-key (11000) collision.
workspaceSchema.statics.getNextNumber = async function (session = null) {
  for (let i = 0; i < 10; i++) {
    const num = Math.floor(100000 + Math.random() * 900000);
    const exists = await this.findOne({ workspaceNumber: num }).session(session);
    if (!exists) return num;
  }
  // Extremely unlikely fallback: use counter
  const counter = await Counter.findByIdAndUpdate(
    'workspaceNumber',
    { $inc: { seq: 1 } },
    { new: true, upsert: true, session }
  );
  return counter.seq + 100000;
};

// Find or create default workspace for a user
workspaceSchema.statics.findOrCreateForUser = async function (userId) {
  let workspace = await this.findOne({ userId });
  if (!workspace) {
    const workspaceNumber = await this.getNextNumber();
    workspace = await this.create({ workspaceNumber, userId, isDefault: true });
  }
  return workspace;
};

module.exports = mongoose.model('Workspace', workspaceSchema);
