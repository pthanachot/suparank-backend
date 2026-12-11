const mongoose = require('mongoose');

/**
 * Provider monitor output for the SupaRank team (pub/SPEC.md D17, section
 * 3). One row per provider, rewritten by the daily monitor run: an overall
 * level, the reasons behind it (version windows, changelog entries, status
 * page incidents, live traffic signals, error spikes), and what each check
 * saw last. Admins acknowledge reasons and mark a WordPress version verified.
 */
const { Schema } = mongoose;

const LEVELS = ['ok', 'watch', 'action_required'];
const MAX_RECENT = 20;
const MAX_SEEN_IDS = 400;

function capRecent(v) {
  return Array.isArray(v) && v.length > MAX_RECENT ? v.slice(0, MAX_RECENT) : v;
}

function capSeen(v) {
  return Array.isArray(v) && v.length > MAX_SEEN_IDS ? v.slice(0, MAX_SEEN_IDS) : v;
}

const reasonSchema = new Schema(
  {
    id: { type: String, required: true },
    severity: { type: String, enum: ['info', 'watch', 'action_required'], default: 'info' },
    title: { type: String, default: '' },
    detail: { type: String, default: null },
    url: { type: String, default: null },
    firstSeenAt: { type: Date, default: null },
    lastSeenAt: { type: Date, default: null },
    acknowledgedAt: { type: Date, default: null },
    acknowledgedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { _id: false }
);

const feedEntrySchema = new Schema(
  {
    title: { type: String, default: '' },
    url: { type: String, default: null },
    at: { type: Date, default: null },
    flagged: { type: Boolean, default: false },
    // 'watch' (alerts) or 'info' (shown only) for a flagged entry.
    severity: { type: String, default: null },
    matched: { type: [String], default: [] },
  },
  { _id: false }
);

const feedSchema = new Schema(
  {
    url: { type: String, required: true },
    lastEntryAt: { type: Date, default: null },
    checkedAt: { type: Date, default: null },
    ok: { type: Boolean, default: null },
    recent: { type: [feedEntrySchema], default: [], set: capRecent },
    // Short hashes of the entry ids already read, newest first: an entry is
    // new when its id is not here, whatever date it carries.
    seenIds: { type: [String], default: [], set: capSeen },
    // The first good read (the baseline that raised nothing).
    firstReadAt: { type: Date, default: null },
  },
  { _id: false }
);

const docPageSchema = new Schema(
  {
    url: { type: String, required: true },
    hash: { type: String, default: null },
    // The last good read. A failed read keeps the hash and this time.
    checkedAt: { type: Date, default: null },
  },
  { _id: false }
);

const publishProviderStatusSchema = new Schema(
  {
    provider: { type: String, required: true, unique: true },
    level: { type: String, enum: LEVELS, default: 'ok' },
    reasons: { type: [reasonSchema], default: [] },
    // Bumped on every write of `reasons`: writers compare and set on it, so
    // an acknowledgement or a parallel status check is never overwritten.
    rev: { type: Number, default: 0 },
    versions: {
      pinned: { type: String, default: null },
      verified: { type: String, default: null },
      verifiedOverride: { type: String, default: null },
      latest: { type: String, default: null },
      latestReleasedAt: { type: Date, default: null },
      supportEndsAt: { type: Date, default: null },
      supported: { type: Boolean, default: null },
      // HubSpot: the Files API (image uploads) pins its own date version.
      filesPinned: { type: String, default: null },
      filesSupportEndsAt: { type: Date, default: null },
      filesSupported: { type: Boolean, default: null },
    },
    feeds: { type: [feedSchema], default: [] },
    statusPage: {
      indicator: { type: String, default: null },
      description: { type: String, default: null },
      // The last good read. A failed read keeps it and sets ok false.
      checkedAt: { type: Date, default: null },
      url: { type: String, default: null },
      ok: { type: Boolean, default: null },
      attemptedAt: { type: Date, default: null },
    },
    // Checks that failed on the last runs in a row:
    // { <part>: { since: Date, runs: Number } }. Three daily runs in a row
    // raise a 'monitor.<part>.failing' reason (a blind monitor alerts).
    partFailures: { type: Schema.Types.Mixed, default: () => ({}) },
    // The last 10 minute check of the status page and connection health.
    quickRunAt: { type: Date, default: null },
    // Webflow: the hash over every OpenAPI operation we call (specHash) and
    // one hash per operation (specHashes: { '<METHOD> <path>': '<hex>' |
    // 'missing' }, keys encoded by versions.encodeSpecKey). Rows written
    // before specHashes existed hold JSON { v, all, ops } in specHash; the
    // monitor reads that once and rewrites both fields on its next run.
    specHash: { type: String, default: null },
    specHashes: { type: Schema.Types.Mixed, default: null },
    // Webflow: a hash of the normalized text of each doc page of an endpoint
    // the spec does not list (adapter listDocPages()). The first read is the
    // baseline; another hash later raises a spec.docs_changed.* reason.
    docPages: { type: [docPageSchema], default: [] },
    // A full run in progress on any replica: set when runAll starts, cleared
    // when it ends. On the first provider's row it is also the claim (a
    // conditional write): one full run at a time across replicas. A marker
    // older than RUN_MARKER_TTL_MS (monitorService) is a run that died and
    // is ignored or taken over.
    runStartedAt: { type: Date, default: null },
    traffic: {
      // Every finished publish job in 24 h (succeeded + failed), so
      // failures24h / publishes24h is the failure rate.
      publishes24h: { type: Number, default: 0 },
      failures24h: { type: Number, default: 0 },
      byCode: { type: Schema.Types.Mixed, default: () => ({}) },
      orgsFailing24h: { type: Number, default: 0 },
    },
    lastRunAt: { type: Date, default: null },
    lastRunOk: { type: Boolean, default: null },
    lastRunError: { type: String, default: null },
  },
  { timestamps: true, minimize: false }
);

module.exports = mongoose.models.PublishProviderStatus || mongoose.model('PublishProviderStatus', publishProviderStatusSchema);
module.exports.LEVELS = LEVELS;
module.exports.MAX_RECENT = MAX_RECENT;
module.exports.MAX_SEEN_IDS = MAX_SEEN_IDS;
