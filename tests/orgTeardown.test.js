/**
 * wl-fix C6 (D20/D21) org + workspace teardown, D19 account-deletion guard,
 * LIFE-4 moved workspaces, D14 branded deletion notice.
 *
 * In-memory Mongo. C3/C4/C5 (domains, sender domain, client billing) and the
 * mail transport are stubbed on their module objects; no network.
 *   node --test tests/orgTeardown.test.js
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const Organization = require('../src/models/Organization');
const Workspace = require('../src/models/Workspace');
const User = require('../src/models/User');
const OrgMember = require('../src/models/OrgMember');
const WorkspaceMember = require('../src/models/WorkspaceMember');
const ReportShare = require('../src/models/ReportShare');
const ReportSchedule = require('../src/models/ReportSchedule');
const ReportDelivery = require('../src/models/ReportDelivery');
const Invite = require('../src/models/Invite');
const BrandConfig = require('../src/models/BrandConfig');
const TriggerableEmailTemplate = require('../src/models/TriggerableEmailTemplate');
const Domain = require('../src/models/Domain');
const ClientSubscription = require('../src/models/ClientSubscription');

const auditService = require('../src/services/auditService');
const clientBilling = require('../src/services/clientBilling');
const domainService = require('../src/services/domainService');
const emailIdentityService = require('../src/services/emailIdentityService');
const brandService = require('../src/services/brandService');
const emailService = require('../src/utils/emailService');
const tierService = require('../src/services/tierService');

const teardown = require('../src/services/orgTeardown');
const accountDeletion = require('../src/services/accountDeletion');

const { ObjectId } = mongoose.Types;
const FUTURE = new Date(Date.now() + 7 * 86400000);

let calls;
const orig = {};

before(async () => {
  await connect();
});
after(async () => {
  await disconnect();
});

beforeEach(async () => {
  await clear();
  calls = { cancelForWorkspace: [], teardownOrg: [], removeAllForOrg: [], removeEmailDomainForOrg: [], audits: [], emails: [], brandCache: [], domainCache: 0 };
  orig.cancelForWorkspace = clientBilling.cancelForWorkspace;
  orig.teardownOrg = clientBilling.teardownOrg;
  orig.removeAllForOrg = domainService.removeAllForOrg;
  orig.clearDomainCache = domainService.clearDomainCache;
  orig.removeEmailDomainForOrg = emailIdentityService.removeEmailDomainForOrg;
  orig.clearBrandCache = brandService.clearBrandCache;
  orig.resolveAccountBrandOrg = brandService.resolveAccountBrandOrg;
  orig.getBrandForOrg = brandService.getBrandForOrg;
  orig.getPlatformBrand = brandService.getPlatformBrand;
  orig.record = auditService.record;
  orig.sendEmail = emailService.sendEmail;
  orig.tier = tierService.getOrgTierConfig;

  clientBilling.cancelForWorkspace = async (id) => { calls.cancelForWorkspace.push(String(id)); return { canceled: true }; };
  clientBilling.teardownOrg = async (id) => { calls.teardownOrg.push(String(id)); };
  domainService.removeAllForOrg = async (id) => { calls.removeAllForOrg.push(String(id)); return { removed: 1, errors: [] }; };
  domainService.clearDomainCache = () => { calls.domainCache++; };
  emailIdentityService.removeEmailDomainForOrg = async (id) => { calls.removeEmailDomainForOrg.push(String(id)); };
  brandService.clearBrandCache = (id) => { calls.brandCache.push(String(id)); };
  brandService.resolveAccountBrandOrg = async () => null;
  brandService.getBrandForOrg = async () => ({ brand: { productName: 'SupaRank', supportEmail: 'support@suparank.ai' } });
  auditService.record = (e) => { calls.audits.push(e); };
  emailService.sendEmail = async (m) => { calls.emails.push(m); return {}; };
  tierService.getOrgTierConfig = async () => ({ config: {}, tier: 'free' });
});

afterEach(() => {
  clientBilling.cancelForWorkspace = orig.cancelForWorkspace;
  clientBilling.teardownOrg = orig.teardownOrg;
  domainService.removeAllForOrg = orig.removeAllForOrg;
  domainService.clearDomainCache = orig.clearDomainCache;
  emailIdentityService.removeEmailDomainForOrg = orig.removeEmailDomainForOrg;
  brandService.clearBrandCache = orig.clearBrandCache;
  brandService.resolveAccountBrandOrg = orig.resolveAccountBrandOrg;
  brandService.getBrandForOrg = orig.getBrandForOrg;
  brandService.getPlatformBrand = orig.getPlatformBrand;
  auditService.record = orig.record;
  emailService.sendEmail = orig.sendEmail;
  tierService.getOrgTierConfig = orig.tier;
});

async function waitFor(cond, ms = 2000) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
}

let n = 0;
async function seedOrg({ personal = true, name = 'Acme' } = {}) {
  n++;
  const ownerId = new ObjectId();
  const user = await User.create({ _id: ownerId, userId: 1000 + n, email: `o${n}@t.test`, password: 'x', status: 'active', tokenVersion: 0 });
  const org = await Organization.create({ name: `${name} ${n}`, slug: `org-${n}`, ownerId, isPersonal: personal });
  const ws = await Workspace.create({ workspaceNumber: 100 + n, userId: ownerId, organizationId: org._id, name: `WS ${n}` });
  return { user, ownerId, org, orgId: org._id, ws, wsId: ws._id };
}

async function seedWorkspaceRows(wsId, orgId, { member = true } = {}) {
  await ReportShare.collection.insertOne({ reportId: new ObjectId(), workspaceId: wsId, organizationId: orgId, tokenHash: `h-${wsId}-${Math.random()}`, expiresAt: FUTURE });
  await ReportSchedule.collection.insertOne({ workspaceId: wsId, organizationId: orgId, enabled: true });
  await ReportDelivery.collection.insertMany([
    { workspaceId: wsId, organizationId: orgId, period: '2026-10', status: 'sent' },
    { workspaceId: wsId, organizationId: orgId, period: '2026-11', status: 'approved' },
  ]);
  if (member) await WorkspaceMember.collection.insertOne({ workspaceId: wsId, organizationId: orgId, userId: new ObjectId(), email: 'c@x.test', role: 'client' });
}

describe('teardownWorkspace (D21)', () => {
  it('revokes links, stops report email, removes grants and pending-invite references, cancels the client sub', async () => {
    const t = await seedOrg();
    const other = await Workspace.create({ workspaceNumber: 999, userId: t.ownerId, organizationId: t.orgId, name: 'Other' });
    await seedWorkspaceRows(t.wsId, t.orgId);
    await Invite.collection.insertMany([
      { email: 'a@x.test', organizationId: t.orgId, role: 'client', accessScope: 'assigned', workspaceIds: [t.wsId], tokenHash: 'i1', invitedBy: t.ownerId, expiresAt: FUTURE },
      { email: 'b@x.test', organizationId: t.orgId, role: 'client', accessScope: 'assigned', workspaceIds: [t.wsId, other._id], tokenHash: 'i2', invitedBy: t.ownerId, expiresAt: FUTURE },
    ]);

    const r = await teardown.teardownWorkspace(t.wsId, { actorId: t.ownerId, reason: 'test' });
    assert.equal(r.ok, true, JSON.stringify(r.steps));
    assert.deepEqual(calls.cancelForWorkspace, [String(t.wsId)]);
    assert.equal(await ReportShare.countDocuments({ workspaceId: t.wsId }), 0);
    assert.equal(await ReportSchedule.countDocuments({ workspaceId: t.wsId }), 0);
    assert.deepEqual((await ReportDelivery.find({ workspaceId: t.wsId }).lean()).map((d) => d.status), ['sent'], 'history kept, pending gone');
    assert.equal(await WorkspaceMember.countDocuments({ workspaceId: t.wsId }), 0);
    assert.equal(await Invite.countDocuments({ tokenHash: 'i1' }), 0, 'invite left with no workspace is removed');
    const kept = await Invite.findOne({ tokenHash: 'i2' }).lean();
    assert.deepEqual(kept.workspaceIds.map(String), [String(other._id)]);
    assert.equal(calls.audits.at(-1).action, 'workspace.teardown');
    assert.equal(String(calls.audits.at(-1).organizationId), String(t.orgId));
  });

  it('never throws and reports a failing step', async () => {
    const t = await seedOrg();
    clientBilling.cancelForWorkspace = async () => { throw new Error('stripe down'); };
    const r = await teardown.teardownWorkspace(t.wsId);
    assert.equal(r.ok, false);
    assert.equal(r.steps.find((s) => s.step === 'client subscription').ok, false);
    assert.ok(r.steps.find((s) => s.step === 'report shares').ok, 'later steps still ran');
  });
});

describe('teardownOrganization (D20)', () => {
  it('calls C3/C4/C5, removes templates, invites, brand and stragglers, clears caches', async () => {
    const t = await seedOrg({ personal: false });
    await seedWorkspaceRows(t.wsId, t.orgId);
    await TriggerableEmailTemplate.collection.insertOne({ triggerId: 'member_invite', organizationId: t.orgId, subject: 's', htmlContent: 'h' });
    await BrandConfig.collection.insertOne({ scopeKey: `org:${t.orgId}`, organizationId: t.orgId, productName: 'Acme' });
    await Invite.collection.insertOne({ email: 'z@x.test', organizationId: t.orgId, role: 'viewer', accessScope: 'all', workspaceIds: [], tokenHash: 'iz', invitedBy: t.ownerId, expiresAt: FUTURE });
    // A straggler share of a workspace deleted earlier without a teardown.
    const deadWs = new ObjectId();
    await ReportShare.collection.insertOne({ reportId: new ObjectId(), workspaceId: deadWs, organizationId: t.orgId, tokenHash: 'dead', expiresAt: FUTURE });

    const r = await teardown.teardownOrganization(t.orgId, { actorId: t.ownerId });
    assert.equal(r.ok, true, JSON.stringify(r.steps));
    assert.deepEqual(calls.teardownOrg, [String(t.orgId)]);
    assert.deepEqual(calls.removeAllForOrg, [String(t.orgId)]);
    assert.deepEqual(calls.removeEmailDomainForOrg, [String(t.orgId)]);
    assert.deepEqual(calls.cancelForWorkspace, [String(t.wsId)]);
    assert.equal(await TriggerableEmailTemplate.countDocuments({ organizationId: t.orgId }), 0);
    assert.equal(await BrandConfig.countDocuments({ organizationId: t.orgId }), 0);
    assert.equal(await Invite.countDocuments({ organizationId: t.orgId }), 0);
    assert.equal(await ReportShare.countDocuments({ organizationId: t.orgId }), 0);
    assert.ok(calls.domainCache >= 1);
    assert.deepEqual(calls.brandCache, [String(t.orgId)]);
    assert.equal(calls.audits.at(-1).action, 'org.teardown');
  });

  it('LIFE-4: a workspace moved to another org keeps its links, schedule and grants', async () => {
    const a = await seedOrg({ personal: false });
    const b = await seedOrg({ personal: false });
    // W was created in A (rows stamped with A), then moved to B.
    await seedWorkspaceRows(a.wsId, a.orgId);
    await Workspace.updateOne({ _id: a.wsId }, { $set: { organizationId: b.orgId } });

    const r = await teardown.teardownOrganization(a.orgId);
    assert.equal(r.ok, true, JSON.stringify(r.steps));
    assert.equal(await ReportShare.countDocuments({ workspaceId: a.wsId }), 1);
    assert.equal(await ReportSchedule.countDocuments({ workspaceId: a.wsId }), 1);
    assert.equal(await ReportDelivery.countDocuments({ workspaceId: a.wsId }), 2);
    assert.equal(await WorkspaceMember.countDocuments({ workspaceId: a.wsId }), 1);
    assert.deepEqual(calls.cancelForWorkspace, [], 'moved workspace is not torn down with A');
  });

  it('a domain that could not be removed fails the report', async () => {
    const t = await seedOrg();
    domainService.removeAllForOrg = async () => ({ removed: 0, errors: [{ hostname: 'app.acme.com' }] });
    const r = await teardown.teardownOrganization(t.orgId);
    assert.equal(r.ok, false);
    assert.equal(r.steps.find((s) => s.step === 'custom domains').ok, false);
  });

  it('BE-SAAS: a client sub cancel that comes back with errors fails the workspace step', async () => {
    const t = await seedOrg();
    clientBilling.cancelForWorkspace = async () => ({ canceled: false, errors: ['sub_1: stripe down'] });
    const r = await teardown.teardownWorkspace(t.wsId);
    assert.equal(r.ok, false);
    const step = r.steps.find((s) => s.step === 'client subscription');
    assert.equal(step.ok, false);
    assert.match(step.error, /1 client subscription/);
  });

  it('BE-SAAS: a client sub left live after teardownOrg fails the org step', async () => {
    const t = await seedOrg({ personal: false });
    await ClientSubscription.collection.insertOne({ organizationId: t.orgId, workspaceId: new ObjectId(), status: 'unpaid', stripeSubscriptionId: 'sub_left' });
    const r = await teardown.teardownOrganization(t.orgId);
    assert.equal(r.ok, false);
    assert.equal(r.steps.find((s) => s.step === 'client billing').ok, false);
    // Once detached (the retry canceled it) the step passes.
    await ClientSubscription.updateOne({ stripeSubscriptionId: 'sub_left' }, { $set: { status: 'detached' } });
    const again = await teardown.teardownOrganization(t.orgId);
    assert.equal(again.steps.find((s) => s.step === 'client billing').ok, true);
  });
});

describe('findAccountDeletionBlockers (D19)', () => {
  it('a personal org used by nobody else does not block', async () => {
    const t = await seedOrg();
    const r = await accountDeletion.findAccountDeletionBlockers(t.ownerId);
    assert.equal(r.blocked, false);
  });

  it('blocks a personal org with members, invites, an active domain or a live client sub', async () => {
    const t = await seedOrg();
    await OrgMember.collection.insertOne({ organizationId: t.orgId, ownerId: t.ownerId, userId: new ObjectId(), role: 'editor', status: 'active', accessScope: 'all' });
    await Invite.collection.insertOne({ email: 'p@x.test', organizationId: t.orgId, role: 'viewer', accessScope: 'all', workspaceIds: [], tokenHash: 'ip', invitedBy: t.ownerId, expiresAt: FUTURE });
    await Domain.collection.insertOne({ organizationId: t.orgId, hostname: 'app.acme.test', status: 'active' });
    await ClientSubscription.collection.insertOne({ organizationId: t.orgId, workspaceId: t.wsId, status: 'active' });
    const r = await accountDeletion.findAccountDeletionBlockers(t.ownerId);
    assert.equal(r.blocked, true);
    assert.deepEqual(r.orgs[0].reasons, ['members', 'pending_invites', 'custom_domain', 'client_subscriptions']);
    assert.equal(r.orgs[0].isPersonal, true);
  });

  it('R2-3: a dead workspace grant (no active OrgMember row) does not block', async () => {
    const t = await seedOrg();
    // Left by base adminDeleteUser, which removed OrgMember rows but not grants.
    await WorkspaceMember.collection.insertOne({ workspaceId: t.wsId, organizationId: t.orgId, userId: new ObjectId(), email: 'gone@x.test', role: 'client' });
    // A pending (not active) member row plus a grant: still nobody who uses the org.
    const removedId = new ObjectId();
    await OrgMember.collection.insertOne({ organizationId: t.orgId, ownerId: t.ownerId, userId: removedId, role: 'client', status: 'pending', accessScope: 'assigned' });
    await WorkspaceMember.collection.insertOne({ workspaceId: t.wsId, organizationId: t.orgId, userId: removedId, email: 'pending@x.test', role: 'client' });
    const r = await accountDeletion.findAccountDeletionBlockers(t.ownerId);
    assert.equal(r.blocked, false);
  });

  it('R2-3: a live client (active OrgMember plus grant) still blocks and counts once', async () => {
    const t = await seedOrg();
    const clientId = new ObjectId();
    await OrgMember.collection.insertOne({ organizationId: t.orgId, ownerId: t.ownerId, userId: clientId, role: 'client', status: 'active', accessScope: 'assigned' });
    await WorkspaceMember.collection.insertOne({ workspaceId: t.wsId, organizationId: t.orgId, userId: clientId, email: 'c@x.test', role: 'client' });
    const r = await accountDeletion.findAccountDeletionBlockers(t.ownerId);
    assert.equal(r.blocked, true);
    assert.deepEqual(r.orgs[0].reasons, ['members']);
    assert.equal(r.orgs[0].counts.members, 1);
  });

  it('an expired invite does not block, a team org always does', async () => {
    const t = await seedOrg({ personal: false });
    await Invite.collection.insertOne({ email: 'old@x.test', organizationId: t.orgId, role: 'viewer', accessScope: 'all', workspaceIds: [], tokenHash: 'iold', invitedBy: t.ownerId, expiresAt: new Date(Date.now() - 1000) });
    const r = await accountDeletion.findAccountDeletionBlockers(t.ownerId);
    assert.deepEqual(r.orgs[0].reasons, ['team_org']);
  });
});

describe('finalizeAccountDeletion', () => {
  it('re-checks the guard and changes nothing when the org gained a member', async () => {
    const t = await seedOrg();
    await OrgMember.collection.insertOne({ organizationId: t.orgId, ownerId: t.ownerId, userId: new ObjectId(), role: 'client', status: 'active', accessScope: 'assigned' });
    await assert.rejects(
      () => accountDeletion.finalizeAccountDeletion(t.user, { notify: false }),
      (err) => err.code === 'OWNS_ORGANIZATIONS' && err.status === 409 && err.orgs.length === 1,
    );
    assert.equal(await Organization.countDocuments({ _id: t.orgId }), 1);
    assert.equal((await User.findById(t.ownerId).lean()).status, 'active');
    assert.deepEqual(calls.removeAllForOrg, []);
  });

  it('tears the personal org down, keeps a moved workspace\'s grants, sends a branded notice', async () => {
    const t = await seedOrg();
    const b = await seedOrg({ personal: false });
    const moved = await Workspace.create({ workspaceNumber: 5555, userId: t.ownerId, organizationId: b.orgId, name: 'Moved' });
    // A grant still stamped with the old org (moved before the re-home fix).
    await WorkspaceMember.collection.insertOne({ workspaceId: moved._id, organizationId: t.orgId, userId: new ObjectId(), email: 'm@x.test', role: 'client' });
    await seedWorkspaceRows(t.wsId, t.orgId, { member: false });
    // The user is a member of an entitled agency: D14 picks its brand.
    brandService.resolveAccountBrandOrg = async () => b.orgId;
    brandService.getBrandForOrg = async (id) => ({ brand: String(id) === String(b.orgId) ? { productName: 'Acme <SEO>', supportEmail: '', isCustom: true } : null });

    const out = await accountDeletion.finalizeAccountDeletion(t.user);
    assert.equal(out.teardown.ok, true, JSON.stringify(out.teardown.steps));
    assert.equal(await Organization.countDocuments({ _id: t.orgId }), 0);
    assert.equal(await ReportShare.countDocuments({ workspaceId: t.wsId }), 0, 'public links revoked');
    assert.equal(await WorkspaceMember.countDocuments({ workspaceId: moved._id }), 1, 'moved workspace keeps its grant');
    assert.deepEqual(calls.removeAllForOrg, [String(t.orgId)]);

    await waitFor(() => calls.emails.length > 0);
    assert.equal(calls.emails.length, 1);
    const mail = calls.emails[0];
    assert.equal(String(mail.orgId), String(b.orgId));
    // BE-EML account_notice trigger: "<brand>: <headline>".
    assert.equal(mail.subject, 'Acme <SEO>: Your account was deleted');
    assert.ok(mail.html.includes('Acme &lt;SEO&gt;'), 'product name escaped');
    assert.ok(!/suparank/i.test(mail.html), 'no SupaRank name or support address for a custom brand without one');
    assert.ok(mail.html.includes('contact your account provider'));
  });

  it('platform users still get the SupaRank notice with the support address', async () => {
    const t = await seedOrg();
    brandService.getPlatformBrand = async () => ({ productName: 'SupaRank', supportEmail: 'support@suparank.ai' });
    await accountDeletion.finalizeAccountDeletion(t.user);
    await waitFor(() => calls.emails.length > 0);
    assert.equal(calls.emails[0].subject, 'SupaRank: Your account was deleted');
    assert.ok(calls.emails[0].html.includes('support@suparank.ai'));
    assert.equal(calls.emails[0].orgId, undefined);
  });

  it('CRT-3: each other org the user belonged to gets the connector departure notice', async () => {
    const t = await seedOrg();
    const agency = await seedOrg({ personal: false, name: 'Agency' });
    await OrgMember.collection.insertOne({ organizationId: agency.orgId, ownerId: agency.ownerId, userId: t.ownerId, role: 'editor', status: 'active', accessScope: 'all' });
    const connectorDeparture = require('../src/services/connectorDeparture');
    const origNotice = connectorDeparture.noticeConnectorDeparture;
    const seen = [];
    connectorDeparture.noticeConnectorDeparture = async (p) => { seen.push(p); return { notified: true, connectors: ['gsc'] }; };
    try {
      await accountDeletion.finalizeAccountDeletion(t.user, { notify: false });
    } finally {
      connectorDeparture.noticeConnectorDeparture = origNotice;
    }
    assert.equal(seen.length, 1, 'the personal org going away is not notified');
    assert.equal(String(seen[0].organizationId), String(agency.orgId));
    assert.equal(String(seen[0].userId), String(t.ownerId));
    assert.equal(seen[0].reason, 'account_deleted');
    assert.equal(seen[0].email, t.user.email);
  });
});

describe('cleanupOrphanTenantRows (ORG-4 migration)', () => {
  const quiet = { log() {}, error() {} };
  it('dry run lists orgs that were deleted but left tenant rows, --apply tears them down', async () => {
    const { runCleanup } = require('../src/scripts/cleanupOrphanTenantRows');
    const live = await seedOrg();
    await BrandConfig.collection.insertOne({ scopeKey: `org:${live.orgId}`, organizationId: live.orgId, productName: 'Live' });
    const deadOrgId = new ObjectId();
    await Domain.collection.insertOne({ organizationId: deadOrgId, hostname: 'app.dead.test', status: 'active' });
    await BrandConfig.collection.insertOne({ scopeKey: `org:${deadOrgId}`, organizationId: deadOrgId, productName: 'Dead' });

    const dry = await runCleanup({ log: quiet });
    assert.equal(dry.orphans, 1);
    assert.deepEqual(calls.removeAllForOrg, []);

    const r = await runCleanup({ apply: true, log: quiet });
    assert.equal(r.results[0].ok, true);
    assert.deepEqual(calls.removeAllForOrg, [String(deadOrgId)]);
    assert.equal(await BrandConfig.countDocuments({ organizationId: deadOrgId }), 0);
    assert.equal(await BrandConfig.countDocuments({ organizationId: live.orgId }), 1, 'a live org is never touched');
  });
});
