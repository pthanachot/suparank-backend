'use strict';
/**
 * AI Audits: a lead becomes a client (services/visibilityAudit/convert and
 * services/workspaceCreateService). The last test runs the real "Add monitor"
 * code; the others replace it. Scans and the network are off (helpers/agency).
 *   node --test tests/visibilityAudit/convert.test.js
 */
const a = require('./helpers/agency');
const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const AiTracker = require('../../src/models/AiTracker');
const AiTrackerCompetitor = require('../../src/models/AiTrackerCompetitor');
const AiTrackerPrompt = require('../../src/models/AiTrackerPrompt');
const AuditLog = require('../../src/models/AuditLog');
const UsageTracker = require('../../src/models/UsageTracker');
const VisibilityAuditLead = require('../../src/models/VisibilityAuditLead');
const Workspace = require('../../src/models/Workspace');
const trackerController = require('../../src/controllers/aiTrackerController');
const tierService = require('../../src/services/tierService');
const workspaceCreateService = require('../../src/services/workspaceCreateService');
const convertService = require('../../src/services/visibilityAudit/convert');

const { db, oid, seedOrg, seedLead, seedReport, refused, plain } = a;
const real = { createMonitor: trackerController.createMonitor, updateOne: VisibilityAuditLead.updateOne };

let org;
let user;
let monitors;
let answer;

before(async () => { await db.connect(); a.setBrand('platform'); await Workspace.init(); }, { timeout: 180000 });
after(async () => {
  a.restoreBrand();
  await db.disconnect();
  assert.deepEqual(a.network, [], 'nothing tried to leave this process');
});
beforeEach(async () => {
  await db.clear();
  await a.seedTiers();
  user = await a.seedUser(`agency${Date.now()}@agency.test`);
  org = plain(await seedOrg({ tier: 'agency', ownerId: user._id }));
  monitors = [];
  answer = { status: 201, body: { monitorId: 'x' } };
  trackerController.createMonitor = async (req, res) => {
    monitors.push({ body: req.body, workspace: req.workspace, userId: req.user.userId });
    if (answer.throws) throw answer.throws;
    if (answer.status === 201) await AiTracker.create({ workspaceId: req.workspace._id, name: 'M', domain: req.body.domain });
    res.status(answer.status).json(answer.body);
  };
});
afterEach(() => {
  trackerController.createMonitor = real.createMonitor;
  VisibilityAuditLead.updateOne = real.updateOne;
});

const texts = a.QUESTIONS.map((q) => q.text);
const BODY = { workspaceName: 'Smith Plumbing', prompts: texts, competitors: ['Radiant Plumbing', 'ABC Home'], engines: a.ENGINE_IDS };
const ctx = (lead, body = BODY, more = {}) => {
  const req = a.makeReq({ user, orgId: org._id, body });
  return { org, leadId: String(lead._id), userId: String(user._id), body, req, ...more };
};
const convert = (lead, body, more) => convertService.convert(ctx(lead, body, more));
const preview = (lead) => convertService.preview(ctx(lead));
const workspaces = () => Workspace.find({ organizationId: org._id }).lean();
const setTier = async (tier) => { org = plain(await seedOrg({ tier, ownerId: user._id })); };

describe('the preview', () => {
  test('starts from the report: questions, visible rivals without directories, engines, what the plan has left', async () => {
    const { lead } = await seedReport(org._id, { audit: { edits: { hiddenRivals: ['abc home'] } } });
    const p = await preview(lead);
    assert.deepEqual([p.suggestedName, p.prompts, p.competitors, p.blocked], ['Smith Plumbing', texts, ['Radiant Plumbing'], null]);
    assert.deepEqual(p.engines.map((e) => e.id), a.ENGINE_IDS);
    assert.deepEqual([p.maxPrompts, p.maxEngines], [100, 6]);
  });

  test('the smallest limit counts: tracked at once, added this month', async () => {
    await setTier('standard');
    const { lead } = await seedReport(org._id);
    assert.equal((await preview(lead)).maxPrompts, 25);
    await UsageTracker.increment(org._id, 'aiTrackerPromptsCreated', tierService.getPeriod('monthly'), 46);
    assert.equal((await preview(lead)).maxPrompts, 4);
  });

  test('no room for a workspace: why, and the price of one more on Agency', async () => {
    const { lead } = await seedReport(org._id);
    for (let i = 0; i < 15; i += 1) await Workspace.create({ workspaceNumber: 80000 + i, name: `W${i}`, userId: oid(), organizationId: org._id });
    const { blocked } = await preview(lead);
    assert.deepEqual([blocked.code, blocked.addOn], ['QUOTA_EXCEEDED', { price: 19 }]);
    const err = await refused(convert(lead));
    assert.deepEqual([err.status, err.code, err.addOn.price, err.quota.limitKey], [429, 'QUOTA_EXCEEDED', 19, 'maxWorkspaces']);
    assert.equal((await VisibilityAuditLead.findById(lead._id)).convertedWorkspaceId, null);
    assert.equal(monitors.length, 0);
  });

  test('needs a finished report and a business that may be contacted', async () => {
    const bare = await seedLead(org._id);
    assert.equal((await refused(preview(bare))).code, 'NOT_READY');
    assert.equal((await refused(convert(bare))).code, 'NOT_READY');
    const { lead } = await seedReport(org._id, { lead: { host: 'stop.com', doNotContact: true } });
    assert.equal((await refused(preview(lead))).code, 'DO_NOT_CONTACT');
    assert.equal((await refused(convert(lead))).code, 'DO_NOT_CONTACT');
    assert.equal((await workspaces()).length, 0);
  });
});

describe('convert', () => {
  test('makes one workspace and one monitor with the audit in it, and marks the lead', async () => {
    const { lead } = await seedReport(org._id);
    const r = await convert(lead);
    const [ws, ...rest] = await workspaces();
    assert.equal(rest.length, 0);
    assert.deepEqual([r.created, r.body], [true, { workspaceNumber: ws.workspaceNumber, workspaceName: 'Smith Plumbing', warnings: [] }]);
    assert.equal(ws.clientProvisionedSubId ?? null, null);
    const [m] = monitors;
    assert.deepEqual([String(m.workspace._id), m.userId], [String(ws._id), String(user._id)]);
    assert.deepEqual(m.body, {
      domain: 'smithplumbing.com', name: 'Smith Plumbing', prompts: texts, platforms: a.ENGINE_IDS, brandAliases: ['Smith Plumbing'],
      competitors: ['Radiant Plumbing', 'ABC Home'], googleCountry: 'US',
    });
    const row = await VisibilityAuditLead.findById(lead._id).lean();
    assert.deepEqual([String(row.convertedWorkspaceId), String(row.convertedBy), row.status], [String(ws._id), String(user._id), 'won']);
    assert.ok(row.convertedAt);
    await new Promise((resolve) => { setTimeout(resolve, 150); });
    const logged = await AuditLog.findOne({ action: 'workspace.create' }).lean();
    assert.deepEqual(logged.meta, { name: 'Smith Plumbing', source: 'ai_audit' });
    assert.ok((await VisibilityAuditLead.findById(lead._id)).events.some((e) => e.type === 'converted'));
  });

  test('two clicks at once and a third later: the same workspace, one monitor', async () => {
    const { lead } = await seedReport(org._id);
    const [x, y] = await Promise.all([convert(lead), convert(lead)]);
    const z = await convert(lead, { ...BODY, workspaceName: 'Another name' });
    assert.deepEqual([x.created, y.created, z.created].filter(Boolean).length, 1);
    assert.equal(new Set([x, y, z].map((r) => r.body.workspaceNumber)).size, 1);
    assert.deepEqual([(await workspaces()).length, monitors.length], [1, 1]);
  });

  test('a monitor that fails is a warning; the next click makes only the monitor', async () => {
    const { lead } = await seedReport(org._id);
    answer = { status: 429, body: { error: 'Your Pro plan tracks up to 50 daily prompts.', code: 'QUOTA_EXCEEDED' } };
    const first = await convert(lead);
    assert.equal(first.created, true);
    assert.deepEqual(first.body.warnings, ['The AI Tracker was not set up. Your Pro plan tracks up to 50 daily prompts. You can add it in the new workspace.']);
    assert.ok((await VisibilityAuditLead.findById(lead._id)).convertedWorkspaceId, 'saved before the tracker');
    answer = { throws: new Error('boom smithplumbing.com') };
    const logged = [];
    const realError = console.error;
    console.error = (...args) => logged.push(args.join(' '));
    try { assert.match((await convert(lead)).body.warnings[0], /Something went wrong on our side/); } finally { console.error = realError; }
    assert.ok(logged.length > 0 && !logged.join(' ').includes('smithplumbing.com'));
    answer = { status: 201, body: {} };
    assert.deepEqual((await convert(lead)).body.warnings, []);
    assert.deepEqual([(await workspaces()).length, await AiTracker.countDocuments({})], [1, 1]);
  });

  test('more than the plan allows is trimmed, and said', async () => {
    await setTier('standard');
    const tiers = tierService.getOrgTierConfig;
    tierService.getOrgTierConfig = async (id) => { const t = await tiers(id); return { ...t, config: { ...t.config, maxWorkspaces: 3, maxAiTrackerPlatforms: 2, maxAiTrackerPromptsPerMonitor: 3 } }; };
    try {
      const { lead } = await seedReport(org._id);
      const many = Array.from({ length: 12 }, (_, i) => `Rival ${i}`);
      const r = await convert(lead, { ...BODY, competitors: many });
      assert.deepEqual([monitors[0].body.platforms, monitors[0].body.prompts.length, monitors[0].body.competitors.length], [['chatgpt', 'gemini'], 3, 10]);
      assert.equal(r.body.warnings.length, 3);
      assert.match(r.body.warnings[0], /ChatGPT and Gemini/);
      assert.match(r.body.warnings[1], /3 more questions.*first 3 of 8/);
    } finally { tierService.getOrgTierConfig = tiers; }
  });

  test('without questions or engines there is a workspace and no monitor', async () => {
    const { lead } = await seedReport(org._id);
    const none = await convert(lead, { ...BODY, prompts: [], engines: [] });
    assert.match(none.body.warnings[0], /No questions were chosen/);
    const next = await seedReport(org._id, { lead: { host: 'two.com' } });
    const odd = await convert(next.lead, { ...BODY, engines: ['nope', 'ai_mode'] });
    assert.match(odd.body.warnings[0], /None of the chosen AI engines/);
    assert.equal(monitors.length, 0);
  });

  test('a taken name gets a number, a bad body is refused before anything is made', async () => {
    const one = await seedReport(org._id);
    const two = await seedReport(org._id, { lead: { host: 'two.com' } });
    await convert(one.lead);
    assert.equal((await convert(two.lead)).body.workspaceName, 'Smith Plumbing (2)');
    const three = await seedReport(org._id, { lead: { host: 'three.com' } });
    const field = async (body) => (await refused(convert(three.lead, body))).field;
    assert.equal(await field({ ...BODY, workspaceName: ' ' }), 'workspaceName');
    assert.equal(await field({ ...BODY, workspaceName: 'x'.repeat(51) }), 'workspaceName');
    assert.equal(await field({ ...BODY, prompts: ['x'.repeat(241)] }), 'prompts');
    assert.equal(await field({ ...BODY, prompts: [{ $gt: 1 }] }), 'prompts');
    assert.equal(await field({ ...BODY, competitors: 'Radiant' }), 'competitors');
    assert.equal((await refused(convert(three.lead, null))).status, 400);
    assert.equal((await workspaces()).length, 2);
  });

  test('when the lead cannot be saved the new workspace goes again', async () => {
    const { lead } = await seedReport(org._id);
    VisibilityAuditLead.updateOne = async () => { throw new Error('no primary'); };
    const err = await refused(convert(lead));
    assert.deepEqual([err.status, err.code, monitors.length, (await workspaces()).length], [503, 'TRY_AGAIN', 0, 0]);
    VisibilityAuditLead.updateOne = real.updateOne;
    assert.equal((await convert(lead)).body.workspaceName, 'Smith Plumbing');
  });

  test('a workspace that was deleted or moved away can be made again', async () => {
    const { lead } = await seedReport(org._id);
    const first = await convert(lead);
    await Workspace.updateOne({ workspaceNumber: first.body.workspaceNumber }, { $set: { organizationId: oid() } });
    const again = await convert(lead);
    assert.equal(again.created, true);
    assert.notEqual(again.body.workspaceNumber, first.body.workspaceNumber);
  });

  test('not for an organization that is being closed, not for another agency\'s lead', async () => {
    const { lead } = await seedReport(org._id);
    assert.equal((await refused(convert(lead, BODY, { org: { ...org, lifecycleStatus: 'winding_down' } }))).code, 'ORG_INACTIVE');
    const other = plain(await seedOrg({ tier: 'agency' }));
    assert.equal((await refused(convert(lead, BODY, { org: other }))).status, 404);
    assert.equal((await refused(convertService.preview(ctx(lead, BODY, { org: other })))).status, 404);
    assert.equal(await Workspace.countDocuments({}), 0);
  });
});

describe('workspaceCreateService', () => {
  test('parallel creates never pass the plan', async () => {
    await setTier('professional');
    const made = await Promise.all(Array.from({ length: 8 }, (_, i) => workspaceCreateService.createWorkspaceForOrg({ orgId: org._id, creatorId: user._id, name: `W ${i}` })));
    assert.deepEqual([made.filter((m) => m.workspace).length, made.filter((m) => m.quota).length, (await workspaces()).length], [5, 3, 5]);
  });

  test('a name clash fails by default and gets a number on request, within 50 characters', async () => {
    const make = (name, onNameClash) => workspaceCreateService.createWorkspaceForOrg({ orgId: org._id, creatorId: user._id, name, onNameClash });
    await make('Acme');
    await assert.rejects(make('Acme'), workspaceCreateService.isNameError);
    assert.equal((await make('Acme', 'suffix')).workspace.name, 'Acme (2)');
    assert.equal((await make('Acme', 'suffix')).workspace.name, 'Acme (3)');
    assert.equal(workspaceCreateService.nameForTry('x'.repeat(50), 12), `${'x'.repeat(45)} (12)`);
  });
});

test('the real "Add monitor" takes what convert sends, and counts the prompts', async () => {
  trackerController.createMonitor = real.createMonitor;
  const quiet = { log: console.log, warn: console.warn, error: console.error };
  const logged = [];
  for (const name of Object.keys(quiet)) console[name] = (...args) => logged.push(args.map(String).join(' '));
  try {
    const { lead } = await seedReport(org._id);
    const r = await convert(lead);
    assert.deepEqual(r.body.warnings, []);
    const tracker = await AiTracker.findOne({}).lean();
    assert.deepEqual([tracker.domain, tracker.defaultModels, tracker.brandAliases, tracker.googleCountry], ['smithplumbing.com', a.ENGINE_IDS, ['Smith Plumbing'], 'US']);
    assert.equal(await AiTrackerPrompt.countDocuments({ trackerId: tracker._id }), 8);
    const rivals = await AiTrackerCompetitor.find({ trackerId: tracker._id }).lean();
    assert.deepEqual(rivals.map((c) => c.name).sort(), ['ABC Home', 'Radiant Plumbing']);
    assert.equal(await UsageTracker.getCount(org._id, 'aiTrackerPromptsCreated', tierService.getPeriod('monthly')), 8);
    // The first scan was started, and ends (scans are off) before the database goes.
    const running = () => AiTracker.countDocuments({ scanStatus: { $in: ['pending', 'scanning'] } });
    for (let i = 0; i < 200 && await running(); i += 1) await new Promise((resolve) => { setTimeout(resolve, 50); });
    assert.deepEqual([await running(), a.scans.length], [0, 1]);
    // A client's website and name are not for the server log, also not when the name is taken.
    await trackerController.createMonitor(
      { ...a.makeReq({ user, orgId: org._id, body: { domain: lead.host, name: 'Smith Plumbing', prompts: ['Who is a good plumber?'] } }), workspace: await Workspace.findById(tracker.workspaceId).lean() },
      { status() { return this; }, json() { return this; } },
    );
    assert.equal(await AiTracker.countDocuments({ name: 'Smith Plumbing (2)' }), 1);
    for (let i = 0; i < 200 && await running(); i += 1) await new Promise((resolve) => { setTimeout(resolve, 50); });
    assert.ok(logged.some((l) => l.includes('[createMonitor] creating tracker')));
    assert.doesNotMatch(logged.join('\n'), /smith/i);
  } finally {
    Object.assign(console, quiet);
  }
});
