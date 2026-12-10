/**
 * One-off cleanup (Sites fix pass 2026-12-10, L1/L2): before this fix, deleting
 * an account, an org or a workspace could leave its Search Console rows behind,
 * and the daily sweep kept querying Google with the deleted tenant's token.
 *
 * Finds GscConnection / Site / GscPeriodStat rows whose organization no longer
 * exists, and Site / GscPeriodStat / Opportunity / ContentOutcome rows whose
 * workspace no longer exists. With --apply it revokes the leftover Google grants
 * (shared-account rule) and deletes those rows. Idempotent.
 *
 * It also finishes workspace moves made before the N2 fix: sites that still
 * carry the old org's id move to their workspace's org and are locked unless
 * that org's Google account can read them. A site whose property is already
 * added in that org is reported as 'conflict' and left alone, also when its
 * old org is gone (the dead-org delete keeps the rows of workspaces that now
 * belong to another org, see gscPurge.deleteOrgSites).
 *
 *   node src/scripts/cleanupOrphanGscData.js           # dry run: report only
 *   node src/scripts/cleanupOrphanGscData.js --apply   # revoke + delete
 *
 * Uses MONGODB_URI / DB_NAME, plus the GSC env (GOOGLE_CLIENT_ID,
 * GOOGLE_CLIENT_SECRET, GSC_TOKEN_ENCRYPTION_KEY) so the revoke can decrypt.
 */

const mongoose = require('mongoose');
const { cleanupOrphanGscData } = require('../services/gscPurge');

module.exports = { cleanupOrphanGscData };

if (require.main === module) {
  (async () => {
    const uri = process.env.MONGODB_URI;
    if (!uri) { console.error('Set MONGODB_URI to run this cleanup.'); process.exit(1); }
    const apply = process.argv.includes('--apply');
    await mongoose.connect(uri, { dbName: process.env.DB_NAME || 'suparank' });
    const report = await cleanupOrphanGscData({ dryRun: !apply });
    console.log('[cleanupOrphanGscData]', JSON.stringify({
      dryRun: report.dryRun,
      deadOrgs: report.deadOrgs.length,
      deadWorkspaces: report.deadWorkspaces.length,
      movedWorkspaces: report.movedWorkspaces,
      counts: report.counts,
    }));
    if (!apply) console.log('[cleanupOrphanGscData] dry run only. Re-run with --apply to revoke and delete.');
    await mongoose.disconnect();
  })().catch((err) => {
    console.error('[cleanupOrphanGscData] failed:', err);
    process.exit(1);
  });
}
