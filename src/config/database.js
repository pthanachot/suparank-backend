const mongoose = require('mongoose');

// Guardrail: a stale env file silently pointing this server at the wrong
// cluster must scream at boot. Substring match (case-insensitive, trimmed —
// the driver lowercases hosts) against the resolved per-shard hostname,
// ac-<token>-shard-00-0N.<projecthash>.mongodb.net. NOTE: the <projecthash>
// suffix is per Atlas PROJECT, not per cluster — two clusters in one project
// share it. To tell same-project clusters apart, use the per-cluster
// 'ac-<token>' prefix (copy it from the "MongoDB connected:" boot log line),
// or put the new cluster in its own project.
// Unset/blank EXPECTED_DB_HOST disables the check.
function hostMismatch(actualHost, expectedHost) {
  const expected = String(expectedHost || '').trim().toLowerCase();
  if (!expected) return false;
  return !String(actualHost || '').toLowerCase().includes(expected);
}

/**
 * The connections kept to MongoDB. A page reads up to 20 things at the same
 * time, and with 10 connections the rest of them waits. 25 per server process
 * fits the smallest database plans too (500 connections). Opening one costs
 * several trips, so 5 stay open and an idle one is kept for 5 minutes.
 * DB_POOL_MAX, DB_POOL_MIN and DB_POOL_IDLE_MS change it without a release. A
 * value that is not a whole number is ignored.
 */
function poolOptions(env = process.env) {
  const read = (name, fallback, least) => {
    const text = String(env[name] ?? '').trim();
    return /^\d{1,9}$/.test(text) && Number(text) >= least ? Number(text) : fallback;
  };
  const maxPoolSize = read('DB_POOL_MAX', 25, 1);
  return {
    maxPoolSize,
    minPoolSize: Math.min(read('DB_POOL_MIN', 5, 0), maxPoolSize),
    maxIdleTimeMS: read('DB_POOL_IDLE_MS', 5 * 60 * 1000, 1000),
  };
}

const connectDB = async () => {
  try {
    mongoose.set('strictQuery', false);

    const options = {
      dbName: process.env.DB_NAME || 'suparank',
      ...poolOptions(),
      serverSelectionTimeoutMS: 30000,
      connectTimeoutMS: 30000,
      socketTimeoutMS: 60000,
      retryWrites: true,
      retryReads: true,
    };

    console.log(`Connecting to MongoDB (${options.dbName})...`);
    const conn = await mongoose.connect(process.env.MONGODB_URI, options);
    console.log(`MongoDB connected: ${conn.connection.host}/${conn.connection.name}`);

    if (hostMismatch(conn.connection.host, process.env.EXPECTED_DB_HOST)) {
      console.warn('================================================');
      console.warn(`[db] WARNING: connected host '${conn.connection.host}' does not`);
      console.warn(`[db] match EXPECTED_DB_HOST '${process.env.EXPECTED_DB_HOST}'.`);
      console.warn('[db] A stale MONGODB_URI may be pointing this server at the wrong cluster.');
      console.warn('================================================');
    }

    // Sync indexes to drop stale unique constraints
    const Avatar = require('../models/Avatar');
    await Avatar.syncIndexes();
    const AiTracker = require('../models/AiTracker');
    await AiTracker.syncIndexes();
    console.log('[db] AiTracker indexes synced');
    // Rec 14: the unique {contentId, date} index IS the one-snapshot-per-day
    // guarantee — sync explicitly rather than relying on autoIndex.
    const ContentOutcome = require('../models/ContentOutcome');
    await ContentOutcome.syncIndexes();
    console.log('[db] ContentOutcome indexes synced');
    // Sitemap report S7: the plan-limit mutex IS its unique key index.
    const { OrgLock } = require('../services/orgLock');
    await OrgLock.syncIndexes();
    // Newsletter: the unique (campaignId, subscriberId) index makes a double
    // send impossible, the unique email / emailHash indexes keep one row per
    // address and one suppression tombstone per erased address, and the
    // partial sentAt index serves the rolling per-minute send budget.
    const NewsletterSend = require('../models/NewsletterSend');
    await NewsletterSend.syncIndexes();
    const NewsletterSubscriber = require('../models/NewsletterSubscriber');
    await NewsletterSubscriber.syncIndexes();
    const NewsletterSuppression = require('../models/NewsletterSuppression');
    await NewsletterSuppression.syncIndexes();
    // Phase 2: unique segment names, one welcome series, one enrollment per
    // person (the welcome series' no-double-email guarantee), image assets.
    const NewsletterSegment = require('../models/NewsletterSegment');
    await NewsletterSegment.syncIndexes();
    const NewsletterAutomation = require('../models/NewsletterAutomation');
    await NewsletterAutomation.syncIndexes();
    const NewsletterAutomationEnrollment = require('../models/NewsletterAutomationEnrollment');
    await NewsletterAutomationEnrollment.syncIndexes();
    const NewsletterAsset = require('../models/NewsletterAsset');
    await NewsletterAsset.syncIndexes();
    console.log('[db] Newsletter indexes synced');
    // White-label (D25): the partial unique index on verified sender domains
    // is what keeps two orgs from verifying the same domain at once.
    const EmailSenderDomain = require('../models/EmailSenderDomain');
    await EmailSenderDomain.syncIndexes();
    // SaaS mode (SAAS-6): the partial unique index allows one OPEN checkout
    // intent per workspace, so a client can never pay twice for it.
    const ClientCheckoutIntent = require('../models/ClientCheckoutIntent');
    await ClientCheckoutIntent.syncIndexes();
    console.log('[db] White-label indexes synced');
    // AI Visits (aiv/SPEC.md): the unique {siteId, day} and {siteId, day,
    // path} keys are what make the aggregator's $inc upserts safe when two
    // replicas flush the same day; the unique key indexes keep every ingest
    // key pointing at one site; TTLs expire day rows (400 d) and page rows (120 d).
    const AiVisitSite = require('../models/AiVisitSite');
    await AiVisitSite.syncIndexes();
    const AiVisitDay = require('../models/AiVisitDay');
    await AiVisitDay.syncIndexes();
    const AiVisitPage = require('../models/AiVisitPage');
    await AiVisitPage.syncIndexes();
    const AiVisitIpRange = require('../models/AiVisitIpRange');
    await AiVisitIpRange.syncIndexes();
    console.log('[db] AI Visits indexes synced');
    // Pricing launch (T5): the cost guard is one row per key; the unique key
    // keeps two replicas' daily evaluations on the same row.
    const TrackerCostGuard = require('../models/TrackerCostGuard');
    await TrackerCostGuard.syncIndexes();
    // AI Search Clusters (kc/SPEC.md D3): the partial unique { workspaceId }
    // index where active IS the one-active-run-per-workspace guarantee.
    const AiSearchClusterRun = require('../models/AiSearchClusterRun');
    await AiSearchClusterRun.syncIndexes();
    console.log('[db] AI Search Clusters indexes synced');
    // AI Audits (aud/SPEC.md): the partial unique { dedupeKey } index where
    // active makes a double click one paid audit; the unique token hashes are
    // the public links; one page per organization and one agency per slug; the
    // unique eventId keeps a webhook event from being stored twice.
    const VisibilityAudit = require('../models/VisibilityAudit');
    await VisibilityAudit.syncIndexes();
    const VisibilityAuditLead = require('../models/VisibilityAuditLead');
    await VisibilityAuditLead.syncIndexes();
    const VisibilityAuditPage = require('../models/VisibilityAuditPage');
    await VisibilityAuditPage.syncIndexes();
    const VisibilityAuditDelivery = require('../models/VisibilityAuditDelivery');
    await VisibilityAuditDelivery.syncIndexes();
    const VisibilityAuditSuppression = require('../models/VisibilityAuditSuppression');
    await VisibilityAuditSuppression.syncIndexes();
    console.log('[db] AI Audits indexes synced');
    // Client Dashboard: the unique token hash is the client link, the partial
    // unique index keeps one open link per dashboard, and the TTLs remove
    // ended links, deleted dashboards and old answers. One e-mail row per
    // dashboard and period is what keeps an e-mail from going out twice.
    const DashboardShare = require('../models/DashboardShare');
    await DashboardShare.syncIndexes();
    const ClientDashboard = require('../models/ClientDashboard');
    await ClientDashboard.syncIndexes();
    const DashboardDataCache = require('../models/DashboardDataCache');
    await DashboardDataCache.syncIndexes();
    await require('../models/DashboardCounter').syncIndexes();
    await require('../models/DashboardSchedule').syncIndexes();
    await require('../models/DashboardMail').syncIndexes();
    console.log('[db] Client Dashboard indexes synced');
    // Logos of websites: the unique name is what makes one process fetch it.
    await require('../models/SiteIcon').syncIndexes();
    await require('../models/BrandSite').syncIndexes();

    // Usage statistics: the unique indexes keep one row per day, visitor and
    // account, the end dates (45 days, 13 months) are indexes too.
    await require('../models/UsageEvent').syncIndexes();
    await require('../models/UsageDaily').syncIndexes();
    await require('../models/FeatureDaily').syncIndexes();
    await require('../models/JourneyProfile').syncIndexes();

    return conn;
  } catch (error) {
    console.error('MongoDB connection failed:', error.message);
    throw error;
  }
};

const checkConnectionHealth = () => {
  const state = mongoose.connection.readyState;
  const states = { 0: 'disconnected', 1: 'connected', 2: 'connecting', 3: 'disconnecting' };

  return {
    state: states[state] || 'unknown',
    isConnected: state === 1,
    host: mongoose.connection.host,
    name: mongoose.connection.name,
    // Surfaced on /health so a wrong-cluster deploy is visible remotely, not
    // just in boot logs. True when EXPECTED_DB_HOST is unset (check disabled).
    expectedHostMatch: !hostMismatch(mongoose.connection.host, process.env.EXPECTED_DB_HOST),
  };
};

module.exports = { connectDB, checkConnectionHealth, hostMismatch, poolOptions };
