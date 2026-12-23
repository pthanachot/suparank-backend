'use strict';

/**
 * AI Audits test world: an agency on a real plan (the shipped tier table) in
 * the in-memory Mongo of tests/aiTracker/helpers/db.js. No vendor, no email.
 */
const mongoose = require('mongoose');
const Organization = require('../../../src/models/Organization');
const Subscription = require('../../../src/models/Subscription');
const VisibilityAudit = require('../../../src/models/VisibilityAudit');
const VisibilityAuditLead = require('../../../src/models/VisibilityAuditLead');
const creditService = require('../../../src/services/creditService');
const tierService = require('../../../src/services/tierService');
const { syncTiers } = require('../../../src/scripts/configTiers');

const oid = () => new mongoose.Types.ObjectId();

async function seedTiers() {
  const log = console.log;
  console.log = () => {};
  try { await syncTiers(); } finally { console.log = log; }
}

/** An organization on `tier`; `sub` overrides subscription fields (a trial). */
async function seedOrg({ tier = 'standard', ownerId = oid(), credits = 0, sub = {}, org = {} } = {}) {
  const row = await Organization.create({ name: `North Agency ${oid()}`, slug: `org-${oid()}`, ownerId, ...org });
  if (tier !== 'free') {
    await Subscription.create({
      organizationId: row._id,
      planId: `${tier}-monthly`,
      status: 'active',
      stripeSubscriptionId: `sub_test_${row._id}`,
      ...sub,
    });
  }
  if (credits > 0) await creditService.grantGeneralCredits(String(row._id), credits, 'test seed');
  tierService.clearTierCache();
  return row;
}

async function seedLead(organizationId, fields = {}) {
  return VisibilityAuditLead.create({
    organizationId, source: 'agency', host: 'smithplumbing.com', service: 'plumber', area: 'Austin', countryCode: 'US', ...fields,
  });
}

/** A saved audit row; dotted fields are fine ({ 'funding.state': ... } is not). */
async function seedAudit(organizationId, fields = {}) {
  return VisibilityAudit.create({
    organizationId,
    leadId: oid(),
    source: 'agency',
    statusTokenHash: VisibilityAudit.hashToken(VisibilityAudit.newToken()),
    reportTokenHash: VisibilityAudit.hashToken(VisibilityAudit.newToken()),
    input: { host: 'smithplumbing.com', service: 'plumber', area: 'Austin', countryCode: 'US' },
    dedupeKey: String(oid()),
    ...fields,
  });
}

module.exports = { oid, seedTiers, seedOrg, seedLead, seedAudit };
