/**
 * Sites fix pass 2026-12-10, group BE-LIFE, round 5.
 *
 * purgeOrgGscData (storage OFF) is scoped by the org's CURRENT workspaces: a
 * workspace moved to another org before the N2 fix (its Site still carries the
 * old org id) is re-homed, as deleteOrgSites does (R4-7), and its data is not
 * deleted or blanked by the old org's purge.
 *
 * In-memory Mongo, googleapis faked (no network).
 * Run: node --test tests/sitesFixBeLifeR5.test.js
 */

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.GSC_TOKEN_ENCRYPTION_KEY = process.env.GSC_TOKEN_ENCRYPTION_KEY || 'ab'.repeat(32);
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'cid.apps.test';
process.env.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || 'csecret';

const gapi = require('googleapis');

const google = { propertiesByToken: {} };
class FakeOAuth2 {
  constructor() { this.creds = {}; }
  setCredentials(c) { this.creds = c; }
  on() {}
  async revokeToken() { return { data: {} }; }
}
gapi.google.auth.OAuth2 = FakeOAuth2;
gapi.google.searchconsole = ({ auth }) => ({
  searchanalytics: { query: async () => ({ data: { rows: [] } }) },
  sites: { list: async () => ({ data: { siteEntry: google.propertiesByToken[auth.creds.refresh_token] || [] } }) },
});

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const Organization = require('../src/models/Organization');
const Workspace = require('../src/models/Workspace');
const Site = require('../src/models/Site');
const GscConnection = require('../src/models/GscConnection');
const GscPeriodStat = require('../src/models/GscPeriodStat');
const Opportunity = require('../src/models/Opportunity');
const ContentOutcome = require('../src/models/ContentOutcome');
const Content = require('../src/models/Content');
const gscPurge = require('../src/services/gscPurge');

const { ObjectId } = mongoose.Types;
let counter = 950000;

async function seedOrg(tag, { persistData = true } = {}) {
  const n = counter++;
  const ownerId = new ObjectId();
  const org = await Organization.create({ name: `Org ${tag}`, slug: `org-${tag}-${n}`, ownerId });
  const ws = await Workspace.create({ workspaceNumber: n, userId: ownerId, organizationId: org._id, name: `WS ${tag}` });
  const refreshToken = `rt-${tag}`;
  await GscConnection.create({
    organizationId: org._id, googleEmail: `${tag}@gmail.test`,
    accessToken: GscConnection.encrypt(`at-${tag}`), refreshToken: GscConnection.encrypt(refreshToken),
    persistData,
  });
  return { org, orgId: org._id, ws, ownerId, refreshToken };
}

/** A site with stored GSC data in every place decision 5 lists. */
async function seedSite(orgId, wsId, property) {
  const site = await Site.create({
    organizationId: orgId, workspaceId: wsId, url: property, gscPropertyId: property, verified: true,
    snapshotStats: { clicks: 120, impressions: 4000, ctr: 3, position: 9.1, updatedAt: new Date() },
  });
  for (const period of ['2026-10', '2026-11']) {
    await GscPeriodStat.create({ siteId: site._id, workspaceId: wsId, organizationId: orgId, period, clicks: 50 });
  }
  await Opportunity.create({
    workspaceId: wsId, source: 'gsc_striking', query: `q ${property}`, status: 'applied',
    metrics: { position: 14, impressions: 500, clicks: 3, opportunity: 350, potentialClicks: 22 },
  });
  const contentId = new ObjectId();
  await Content.collection.insertOne({
    _id: contentId, contentNumber: counter++, workspaceId: wsId, title: 'Draft',
    strikingSnapshot: { positionAtStart: 12.4, siteId: site._id, dateRange: '28d', snapshotAt: new Date() },
  });
  await ContentOutcome.create({
    contentId, workspaceId: wsId, date: new Date('2026-11-20T00:00:00Z'),
    overallScore: 71, gscPosition: 12.3, gscClicks: 5, gscImpressions: 200,
  });
  return site;
}

async function assertKept(wsId, siteId) {
  const site = await Site.findById(siteId).lean();
  assert.equal(site.snapshotStats?.clicks, 120, 'snapshot kept');
  assert.equal(await GscPeriodStat.countDocuments({ workspaceId: wsId }), 2, 'monthly history kept');
  assert.equal((await Opportunity.findOne({ workspaceId: wsId }).lean()).metrics.position, 14, 'opportunity metrics kept');
  assert.equal((await ContentOutcome.findOne({ workspaceId: wsId }).lean()).gscPosition, 12.3, 'outcome kept');
  assert.equal((await Content.collection.findOne({ workspaceId: wsId })).strikingSnapshot.positionAtStart, 12.4,
    'start position kept');
}

async function assertPurged(wsId, siteId) {
  const site = await Site.findById(siteId).lean();
  assert.ok(site, 'site kept');
  assert.equal(site.snapshotStats, null);
  assert.equal(await GscPeriodStat.countDocuments({ workspaceId: wsId }), 0);
  assert.equal((await Opportunity.findOne({ workspaceId: wsId }).lean()).metrics.position, null);
  assert.equal((await ContentOutcome.findOne({ workspaceId: wsId }).lean()).gscPosition, null);
  assert.equal((await Content.collection.findOne({ workspaceId: wsId })).strikingSnapshot.positionAtStart, null);
}

before(async () => { await connect(); }, { timeout: 120000 });
after(async () => { await disconnect(); });
beforeEach(async () => {
  await clear();
  google.propertiesByToken = {};
});

describe('R5 storage OFF does not touch a workspace moved to another org before N2', () => {
  /** Org A keeps one workspace; a second one was moved to org B (storage ON)
   *  before the N2 fix, so its site and period rows still say org A. */
  async function seedMovedAway(tag, { bProperty } = {}) {
    const a = await seedOrg(`${tag}a`);
    const aSite = await seedSite(a.orgId, a.ws._id, `https://${tag}-own.example/`);
    const b = await seedOrg(`${tag}b`);
    if (bProperty) await seedSite(b.orgId, b.ws._id, bProperty);
    const moved = await Workspace.create({
      workspaceNumber: counter++, userId: a.ownerId, organizationId: b.orgId, name: 'Moved',
    });
    const movedSite = await seedSite(a.orgId, moved._id, `https://${tag}-moved.example/`);
    google.propertiesByToken[b.refreshToken] = [{ siteUrl: `https://${tag}-moved.example/`, permissionLevel: 'siteOwner' }];
    return { a, aSite, b, moved, movedSite };
  }

  test('the moved workspace is re-homed to its org and keeps every stored number', async () => {
    const { a, aSite, b, moved, movedSite } = await seedMovedAway('r5mv');
    const counts = await gscPurge.purgeOrgGscData(a.orgId);
    assert.equal(counts.errors, undefined, JSON.stringify(counts.errors));
    assert.equal(counts.workspacesRehomed, 1);

    await assertKept(moved._id, movedSite._id);
    const site = await Site.findById(movedSite._id).lean();
    assert.equal(String(site.organizationId), String(b.orgId), 're-homed to the workspace org');
    assert.equal(site.locked, false, 'org B can read the property');
    assert.equal(await GscPeriodStat.countDocuments({ workspaceId: moved._id, organizationId: b.orgId }), 2);

    // org A's own workspace is purged as before
    await assertPurged(a.ws._id, aSite._id);
  });

  test('property already added in the new org: rows kept as they are, untouched', async () => {
    const { a, aSite, moved, movedSite } = await seedMovedAway('r5dup', { bProperty: 'https://r5dup-moved.example/' });
    const counts = await gscPurge.purgeOrgGscData(a.orgId);
    assert.equal(counts.errors, undefined, JSON.stringify(counts.errors));
    assert.equal(counts.workspacesKept, 1);
    await assertKept(moved._id, movedSite._id);
    assert.equal(String((await Site.findById(movedSite._id).lean()).organizationId), String(a.orgId),
      'left for the cleanup report');
    await assertPurged(a.ws._id, aSite._id);
  });

  test('rows whose workspace is gone, or has no org, are still purged', async () => {
    const a = await seedOrg('r5gone');
    const goneWs = new ObjectId();
    const goneSite = await seedSite(a.orgId, goneWs, 'https://r5gone-orphan.example/');
    const legacyWs = await Workspace.create({ workspaceNumber: counter++, userId: a.ownerId, organizationId: null, name: 'legacy' });
    const legacySite = await seedSite(a.orgId, legacyWs._id, 'https://r5gone-legacy.example/');
    const counts = await gscPurge.purgeOrgGscData(a.orgId);
    assert.equal(counts.errors, undefined, JSON.stringify(counts.errors));
    assert.equal(counts.workspacesRehomed || 0, 0);
    await assertPurged(goneWs, goneSite._id);
    await assertPurged(legacyWs._id, legacySite._id);
  });

  test('the moved-away lookup failing still purges the own workspace, leaves the moved one, and reports', async () => {
    const { a, aSite, moved, movedSite } = await seedMovedAway('r5lk');
    const orig = GscPeriodStat.distinct;
    GscPeriodStat.distinct = async () => { throw new Error('boom'); };
    let thrown = null;
    try {
      await gscPurge.purgeOrgGscData(a.orgId);
    } catch (err) {
      thrown = err;
    } finally {
      GscPeriodStat.distinct = orig;
    }
    assert.equal(thrown?.code, 'GSC_PURGE_FAILED');
    assert.equal(thrown.counts.errors.rehome, 'boom');
    await assertPurged(a.ws._id, aSite._id);
    await assertKept(moved._id, movedSite._id);
  });
});
