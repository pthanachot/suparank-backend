'use strict';

/**
 * AI Audits comms test world: a fake mailbox, an agency at a chosen brand
 * level and one lead with a finished audit, in the in-memory MongoDB of
 * tests/helpers/memoryMongo.js. No SMTP, no DNS, no vendor.
 *
 * Require this file BEFORE anything that loads utils/emailService.
 */
process.env.NODE_ENV = 'test';
process.env.REPORT_UNSUBSCRIBE_SECRET = 'comms-test-secret';
process.env.APP_URL = 'https://app.suparank.test';
delete process.env.FRONTEND_URL;

/** Every email "sent"; `mailbox.fail` (an Error) makes the next sends fail. */
const mailbox = { sent: [], fail: null };
require.cache[require.resolve('../../../src/utils/emailService')] = {
  exports: {
    sendEmail: async (options) => {
      if (mailbox.fail) throw mailbox.fail;
      mailbox.sent.push(options);
      return {};
    },
    sendVerificationCodeEmail: async () => ({}),
    sendPasswordResetCodeEmail: async () => ({}),
  },
};

const mongoose = require('mongoose');
const Organization = require('../../../src/models/Organization');
const OrgMember = require('../../../src/models/OrgMember');
const User = require('../../../src/models/User');
const Workspace = require('../../../src/models/Workspace');
const VisibilityAudit = require('../../../src/models/VisibilityAudit');
const VisibilityAuditLead = require('../../../src/models/VisibilityAuditLead');
const VisibilityAuditPage = require('../../../src/models/VisibilityAuditPage');
const brandService = require('../../../src/services/brandService');
const domainService = require('../../../src/services/domainService');
const flagService = require('../../../src/services/flagService');
const reportEmailService = require('../../../src/services/reportEmailService');

const oid = () => new mongoose.Types.ObjectId();
let counter = 1000;

const PLATFORM = { productName: 'SupaRank', supportEmail: 'support@suparank.ai', primaryColor: '#2B5BE8', isCustom: false };
const AGENCY = {
  isCustom: true, productName: 'Northwind', supportEmail: 'hello@northwind.test', primaryColor: '#0F766E',
  logoUrl: 'https://cdn.northwind.test/logo.png', logoIconUrl: '', privacyUrl: 'https://northwind.test/privacy',
};

const originals = {
  getBrandForOrg: brandService.getBrandForOrg,
  getPlatformBrand: brandService.getPlatformBrand,
  isBrandedReportsEntitled: brandService.isBrandedReportsEntitled,
  getReportBrandForOrg: brandService.getReportBrandForOrg,
  resolveBaseUrl: domainService.resolveBaseUrl,
  isFlagLive: flagService.isFlagLive,
};

/**
 * The agency's brand level: 'platform' (Standard), 'report' (Pro), 'full'
 * (white label), 'bare' (white label, nothing saved yet), or 'broken' (every
 * lookup fails).
 */
function setBrand(level) {
  const fail = async () => { throw Object.assign(new Error('lookup failed'), { code: 'BRAND_LOOKUP_FAILED', retryable: true }); };
  flagService.isFlagLive = async () => true;
  brandService.getPlatformBrand = async () => ({ ...PLATFORM });
  domainService.resolveBaseUrl = async () => (level === 'full' ? 'https://app.northwind.test' : 'https://app.suparank.test');
  if (level === 'broken') {
    brandService.getBrandForOrg = fail;
    brandService.isBrandedReportsEntitled = fail;
    return;
  }
  const whiteLabel = level === 'full' || level === 'bare';
  brandService.getBrandForOrg = async () => ({
    brand: level === 'full' ? { ...AGENCY } : { ...PLATFORM },
    entitled: whiteLabel,
    applied: whiteLabel,
    hasConfig: level === 'full',
    config: level === 'full' ? { productName: AGENCY.productName, supportEmail: AGENCY.supportEmail } : null,
    degraded: false,
  });
  brandService.isBrandedReportsEntitled = async () => whiteLabel || level === 'report';
  brandService.getReportBrandForOrg = async () =>
    level === 'report' ? { preparedBy: 'Harbor SEO', logoUrl: '', logoIconUrl: '', primaryColor: '#7C3AED' } : null;
}

function restoreBrand() {
  for (const name of ['getBrandForOrg', 'getPlatformBrand', 'isBrandedReportsEntitled', 'getReportBrandForOrg']) {
    brandService[name] = originals[name];
  }
  domainService.resolveBaseUrl = originals.resolveBaseUrl;
  flagService.isFlagLive = originals.isFlagLive;
}

const seedUser = (email, fields = {}) => User.create({ userId: (counter += 1), email, ...fields });

/** An agency with an owner, one admin, one workspace and its audit page. */
async function seedAgency({ page = {}, org = {} } = {}) {
  const owner = await seedUser(`owner${counter}@agency.test`);
  const admin = await seedUser(`admin${counter}@agency.test`);
  const organization = await Organization.create({ name: 'Northwind Media', slug: `org-${oid()}`, ownerId: owner._id, ...org });
  await OrgMember.collection.insertOne({
    organizationId: organization._id, userId: admin._id, role: 'admin', status: 'active', locked: false, accessScope: 'all',
  });
  const workspaceNumber = (counter += 1);
  await Workspace.collection.insertOne({ organizationId: organization._id, userId: owner._id, workspaceNumber, name: 'Main', isDefault: true, locked: false, createdAt: new Date() });
  const pageRow = await VisibilityAuditPage.create({
    organizationId: organization._id, slug: `page-${oid()}`, live: true, legalName: 'Northwind Media LLC',
    postalAddress: '100 Main Street, Austin, TX 78701', ...page,
  });
  return { org: organization, owner, admin, page: pageRow, workspaceNumber };
}

const seedLead = (organizationId, fields = {}) => VisibilityAuditLead.create({
  organizationId, source: 'form', host: 'riverside-plumbing.test', businessName: 'Riverside Plumbing', service: 'emergency plumber',
  area: 'Austin', countryCode: 'US', email: 'dana@riverside-plumbing.test', contactName: 'Dana Smith', phone: '+1 512 555 0100', ...fields,
});

const RESULT = {
  headline: 'low',
  score: { value: 6, level: 'rarely' },
  rivals: [{ name: 'Radiant Plumbing', named: 19 }],
  rivalsAll: [{ name: 'Radiant Plumbing', named: 19 }, { name: 'ABC Home', named: 11 }],
  summary: { score: 6, named: 2, measured: 36, topRival: 'Radiant Plumbing', topRivalNamed: 19, topFix: 'Let AI crawlers read your site' },
};

/** A finished audit of the lead, with a link that opens. */
async function seedAudit(lead, fields = {}) {
  const token = VisibilityAudit.newToken();
  const audit = await VisibilityAudit.create({
    organizationId: lead.organizationId,
    leadId: lead._id,
    source: lead.source,
    statusTokenHash: VisibilityAudit.hashToken(VisibilityAudit.newToken()),
    reportTokenHash: VisibilityAudit.hashToken(token),
    reportTokenEnc: reportEmailService.sealSecret(token),
    input: { host: lead.host, service: lead.service, area: lead.area, countryCode: lead.countryCode },
    dedupeKey: String(oid()),
    status: 'done',
    active: false,
    result: RESULT,
    finishedAt: new Date(),
    ...fields,
  });
  return { audit, token };
}

module.exports = { mailbox, oid, setBrand, restoreBrand, seedUser, seedAgency, seedLead, seedAudit, RESULT };
