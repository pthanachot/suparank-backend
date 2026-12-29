/**
 * One-off cleanup (wl-fix ORG-4 / ISO-15 / DOM-8): before the shared teardown
 * (services/orgTeardown.js) existed, deleting an org left its Domain rows and
 * Cloudflare hostnames, BrandConfig (and sender domain), AgencyPlans, Invites,
 * tenant email templates and report links behind. A leftover active Domain
 * keeps resolving to a dead org and blocks the hostname forever (unique
 * index); a leftover BrandConfig blocks its sender domain.
 *
 * This finds every organizationId referenced by those collections that has no
 * Organization document and runs teardownOrganization for it.
 *
 * DRY RUN BY DEFAULT: lists the orphan org ids and row counts. Pass --apply
 * to tear them down. Idempotent.
 *
 * Usage:  node src/scripts/cleanupOrphanTenantRows.js [--apply]
 */

const mongoose = require('mongoose');

const Organization = require('../models/Organization');
const MODELS = {
  Domain: require('../models/Domain'),
  BrandConfig: require('../models/BrandConfig'),
  AgencyPlan: require('../models/AgencyPlan'),
  Invite: require('../models/Invite'),
  TriggerableEmailTemplate: require('../models/TriggerableEmailTemplate'),
  ReportShare: require('../models/ReportShare'),
  DashboardShare: require('../models/DashboardShare'),
  DashboardSchedule: require('../models/DashboardSchedule'),
  DashboardMail: require('../models/DashboardMail'),
  ClientSubscription: require('../models/ClientSubscription'),
  // AI Audits: prospects' personal data and public links (aud/SPEC.md).
  VisibilityAuditPage: require('../models/VisibilityAuditPage'),
  VisibilityAudit: require('../models/VisibilityAudit'),
  VisibilityAuditLead: require('../models/VisibilityAuditLead'),
};

/** @returns {Promise<Map<string, object>>} orphan orgId -> { Model: count } */
async function findOrphans() {
  const refs = new Map();
  for (const [name, Model] of Object.entries(MODELS)) {
    const ids = (await Model.distinct('organizationId', { organizationId: { $ne: null } })).filter(Boolean);
    for (const id of ids) {
      const k = String(id);
      if (!refs.has(k)) refs.set(k, { id, counts: {} });
      refs.get(k).counts[name] = await Model.countDocuments({ organizationId: id });
    }
  }
  if (!refs.size) return new Map();
  const existing = await Organization.find({ _id: { $in: [...refs.values()].map((r) => r.id) } }).select('_id').lean();
  for (const o of existing) refs.delete(String(o._id));
  return refs;
}

async function runCleanup({ apply = false, log = console } = {}) {
  const orphans = await findOrphans();
  log.log(`${apply ? 'APPLY' : 'DRY RUN'}: ${orphans.size} deleted org(s) still have tenant rows`);
  const results = [];
  for (const [k, { id, counts }] of orphans) {
    log.log(`  org ${k}: ${JSON.stringify(counts)}`);
    if (!apply) continue;
    const r = await require('../services/orgTeardown').teardownOrganization(id, { reason: 'orphan_cleanup' });
    // Plans and client subscription rows of a deleted org: the teardown
    // cancels and archives them (C5); drop the leftover rows afterwards.
    if (r.ok) {
      await MODELS.AgencyPlan.deleteMany({ organizationId: id });
    }
    results.push({ orgId: k, ok: r.ok, failed: r.steps.filter((s) => !s.ok).map((s) => s.step) });
    log.log(`    ${r.ok ? 'cleaned' : `incomplete: ${results.at(-1).failed.join(', ')}`}`);
  }
  if (!apply) log.log('Nothing was written. Re-run with --apply to clean up.');
  return { orphans: orphans.size, results };
}

async function main() {
  require('dotenv').config();
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI not set');
  await mongoose.connect(uri, { dbName: process.env.DB_NAME || 'suparank' });
  await runCleanup({ apply: process.argv.includes('--apply') });
  await mongoose.disconnect();
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Cleanup failed:', err);
    process.exit(1);
  });
}

module.exports = { findOrphans, runCleanup };
