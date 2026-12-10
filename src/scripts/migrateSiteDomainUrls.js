/**
 * One-time migration (W2, SPEC decision 3): Domain properties used to be
 * stored with url = 'sc-domain:example.com', which is not a URL. Keyword
 * tracking and the bot-access audit then failed for those sites. createSite
 * now derives url from the property ('https://example.com/'); this backfills
 * the rows created before that, and fixes gscPropertyType on 'sc-domain:'
 * rows that were stored as URL_PREFIX.
 *
 * Legacy index: the old unique {organizationId, url} index makes a Domain
 * property and a URL-prefix property of the same address collide (both are
 * 'https://example.com/' now). So, BEFORE the url backfill, the script drops
 * it and builds the new unique {organizationId, gscPropertyId} index, unless
 * --keep-url-index is given. It never drops it while one property is attached
 * to more than one site in an org (those would block the new index): it
 * REPORTS them (never deletes). Remove those by hand, then run it again.
 *
 * L6 (decision 11): Site.syncFrequency is now the org's PREFERENCE and the
 * plan cap is applied when syncing. Every legacy 'weekly' row becomes the
 * 'daily' preference: the old UI could not set the value reliably (U10) and
 * there is no way to change it later, so 'weekly' never was a real choice.
 * The effective frequency stays capped by the plan (weekly-only plans keep
 * syncing weekly until they upgrade).
 *
 * The weekly to daily step runs at most once ever (R5): the first --apply run records the
 * marker { _id: 'sites-weekly-to-daily-v1', ranAt } in the migration_markers
 * collection, and later runs skip the step (syncFrequency.skipped), so a
 * 'weekly' choice made after it ran is kept. Run the first --apply right
 * after the deploy. The url and index steps are idempotent too, so a second
 * run is a no-op.
 *
 * Dry run by default (R4-4, like cleanupOrphanGscData): nothing is written
 * unless --apply is given.
 *
 *   node src/scripts/migrateSiteDomainUrls.js                            # report only (dry run)
 *   node src/scripts/migrateSiteDomainUrls.js --apply                    # apply (drops the legacy index first)
 *   node src/scripts/migrateSiteDomainUrls.js --apply --keep-url-index   # apply, leave indexes alone
 *
 * (--dry-run and --drop-url-index are still accepted; both are no-ops now.)
 * Uses MONGODB_URI / DB_NAME like the other scripts. Prints next steps.
 */

const mongoose = require('mongoose');
const Site = require('../models/Site');
const gscService = require('../services/gscService');

const LEGACY_URL_INDEX = 'organizationId_1_url_1';
const MARKERS_COLLECTION = 'migration_markers';
const WEEKLY_TO_DAILY_MARKER = 'sites-weekly-to-daily-v1';

const isDomainProperty = (id) => typeof id === 'string' && id.toLowerCase().startsWith('sc-domain:');

const markers = () => Site.db.collection(MARKERS_COLLECTION);

/**
 * L6: every legacy 'weekly' preference becomes 'daily'. See the header.
 * R5: at most once ever. The marker is claimed (insert on a fixed _id)
 * before the update, so two concurrent --apply runs cannot both convert, and
 * it is released again if the update fails, so a later run can retry.
 */
async function migrateSyncFrequency({ dryRun = false, log = console.log } = {}) {
  const skipped = (marker) => ({
    skipped: true, ranAt: (marker && marker.ranAt) || null, orgsToChange: 0, toChange: 0, updated: 0, failed: [],
  });
  const existing = await markers().findOne({ _id: WEEKLY_TO_DAILY_MARKER });
  if (existing) return skipped(existing);

  const filter = { syncFrequency: 'weekly' };
  const orgIds = await Site.distinct('organizationId', filter);
  const toChange = await Site.countDocuments(filter);
  const result = { skipped: false, ranAt: null, orgsToChange: orgIds.length, toChange, updated: 0, failed: [] };
  if (dryRun) return result;

  const ranAt = new Date();
  try {
    await markers().insertOne({ _id: WEEKLY_TO_DAILY_MARKER, ranAt });
  } catch (err) {
    if (err && err.code === 11000) return skipped(await markers().findOne({ _id: WEEKLY_TO_DAILY_MARKER }));
    log(`[migrateSiteDomainUrls] could not record the ${WEEKLY_TO_DAILY_MARKER} marker: ${err.message}`);
    result.failed.push({ error: err.message });
    return result;
  }
  if (toChange) {
    try {
      const r = await Site.updateMany(filter, { $set: { syncFrequency: 'daily' } });
      result.updated = r.modifiedCount || 0;
    } catch (err) {
      log(`[migrateSiteDomainUrls] syncFrequency update failed: ${err.message}`);
      result.failed.push({ error: err.message });
      await markers().deleteOne({ _id: WEEKLY_TO_DAILY_MARKER }).catch(() => {});
      return result;
    }
  }
  result.ranAt = ranAt;
  return result;
}

/** Properties attached to more than one site of an org (normalised ids). */
async function findDuplicateProperties() {
  const all = await Site.find({ gscPropertyId: { $type: 'string' } })
    .select('_id organizationId workspaceId gscPropertyId')
    .lean();
  const groups = new Map();
  for (const s of all) {
    const key = `${s.organizationId}|${gscService.normalizePropertyId(s.gscPropertyId)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ _id: String(s._id), workspaceId: String(s.workspaceId), gscPropertyId: s.gscPropertyId });
  }
  return [...groups.entries()]
    .filter(([, list]) => list.length > 1)
    .map(([key, list]) => ({ key, sites: list }));
}

async function hasLegacyUrlIndex() {
  try {
    const indexes = await Site.collection.indexes();
    return indexes.some((i) => i.name === LEGACY_URL_INDEX);
  } catch (err) {
    // No collection yet: nothing to drop.
    if (err && (err.codeName === 'NamespaceNotFound' || err.code === 26)) return false;
    throw err;
  }
}

// (The old dropUrlIndex option is ignored: dropping is the default now.)
async function migrateSiteDomainUrls({ dryRun = false, keepUrlIndex = false, log = console.log } = {}) {
  const duplicates = await findDuplicateProperties();
  const legacyIndexPresent = await hasLegacyUrlIndex();

  // 1. Indexes first, so the url backfill below cannot hit the legacy index.
  let droppedUrlIndex = false;
  let newIndexError = null;
  if (!dryRun && !keepUrlIndex && !duplicates.length) {
    if (legacyIndexPresent) {
      await Site.collection.dropIndex(LEGACY_URL_INDEX);
      droppedUrlIndex = true;
    }
    try {
      await Site.createIndexes();
    } catch (err) {
      newIndexError = err.message;
      log(`[migrateSiteDomainUrls] building the new index failed: ${err.message}`);
    }
  } else if (!dryRun && duplicates.length) {
    log('[migrateSiteDomainUrls] duplicates found: not touching indexes. Resolve them first.');
  }

  // 2. url / type backfill of Domain properties.
  const rows = await Site.find({
    $or: [
      { gscPropertyType: 'DOMAIN' },
      { gscPropertyId: { $regex: /^sc-domain:/i } },
      { url: { $regex: /^sc-domain:/i } },
    ],
  })
    .select('_id organizationId url gscPropertyId gscPropertyType')
    .lean();

  const changes = [];
  for (const s of rows) {
    // Some very old rows only have the property in url.
    const propertyId = isDomainProperty(s.gscPropertyId) ? s.gscPropertyId : (isDomainProperty(s.url) ? s.url : null);
    if (!propertyId) continue;
    const set = {};
    const url = gscService.propertyToSiteUrl(propertyId);
    if (url && s.url !== url) set.url = url;
    if (s.gscPropertyType !== 'DOMAIN') set.gscPropertyType = 'DOMAIN';
    if (!s.gscPropertyId) set.gscPropertyId = propertyId;
    if (Object.keys(set).length) changes.push({ _id: s._id, from: { url: s.url, gscPropertyType: s.gscPropertyType }, set });
  }

  let updated = 0;
  const failed = [];
  if (!dryRun) {
    for (const c of changes) {
      try {
        const r = await Site.updateOne({ _id: c._id }, { $set: c.set });
        updated += r.modifiedCount || 0;
      } catch (err) {
        // e.g. the legacy unique url index when it was kept. Reported, left as is.
        failed.push({ _id: String(c._id), error: err.message });
      }
    }
  }

  // 3. L6 preference.
  const syncFrequency = await migrateSyncFrequency({ dryRun, log });

  const legacyIndexRemains = legacyIndexPresent && !droppedUrlIndex;
  const nextSteps = [];
  if (dryRun) {
    nextSteps.push('Dry run: nothing was written. Run again with --apply to write the changes.');
  }
  if (duplicates.length) {
    nextSteps.push(
      `${duplicates.length} property(ies) are attached to more than one site (see "duplicates"). ` +
      'Remove the extra sites by hand, then run this script again to drop the legacy url index.'
    );
  }
  if (legacyIndexRemains && !duplicates.length && !dryRun) {
    nextSteps.push('The legacy url index was kept (--keep-url-index). Run with --apply and without that flag to drop it.');
  }
  if (legacyIndexRemains && dryRun && !duplicates.length && !keepUrlIndex) {
    nextSteps.push(`A run with --apply will drop the legacy index ${LEGACY_URL_INDEX} before the url backfill.`);
  }
  if (newIndexError) {
    nextSteps.push(`The new unique {organizationId, gscPropertyId} index was not built: ${newIndexError}. Fix the data, then run again.`);
  }
  if (failed.length) {
    nextSteps.push(`${failed.length} site url(s) could not be updated (see "failed"). Fix the cause, then run again.`);
  }
  if (syncFrequency.failed.length) {
    nextSteps.push('The weekly to daily step did not run (see "syncFrequency.failed"). Fix the cause, then run again with --apply.');
  }
  // True now: the url and index steps are idempotent and the weekly to daily
  // step is recorded in migration_markers, so it never runs again.
  if (!nextSteps.length) nextSteps.push('Done. Nothing else to do. A second run is a no-op.');

  const result = {
    dryRun,
    scanned: rows.length,
    toChange: changes.length,
    updated,
    failed,
    duplicates,
    legacyUrlIndexPresent: legacyIndexPresent,
    droppedUrlIndex,
    newIndexError,
    syncFrequency,
    nextSteps,
  };
  if (dryRun) result.preview = changes.map((c) => ({ _id: String(c._id), from: c.from, to: c.set }));
  return result;
}

/** CLI flags. R4-4: a dry run unless --apply is given. */
function parseArgs(args) {
  return {
    dryRun: !args.includes('--apply'),
    keepUrlIndex: args.includes('--keep-url-index'),
  };
}

module.exports = {
  migrateSiteDomainUrls, migrateSyncFrequency, parseArgs, LEGACY_URL_INDEX, MARKERS_COLLECTION, WEEKLY_TO_DAILY_MARKER,
};

if (require.main === module) {
  (async () => {
    const uri = process.env.MONGODB_URI;
    if (!uri) { console.error('Set MONGODB_URI to run this migration.'); process.exit(1); }
    const opts = parseArgs(process.argv.slice(2));
    await mongoose.connect(uri, { dbName: process.env.DB_NAME || 'suparank' });
    try {
      const result = await migrateSiteDomainUrls(opts);
      console.log('[migrateSiteDomainUrls]', JSON.stringify(result, null, 2));
      console.log('\nNext steps:');
      for (const step of result.nextSteps) console.log(`  - ${step}`);
    } finally {
      await mongoose.disconnect();
    }
  })().catch((err) => {
    console.error('[migrateSiteDomainUrls] failed:', err);
    process.exit(1);
  });
}
