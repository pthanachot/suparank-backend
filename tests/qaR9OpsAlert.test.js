'use strict';

/**
 * QA R9 item 2: an llm_auth error alerts the team (B35 stayed broken for four
 * QA rounds with one log line as its only signal). services/opsAlert against
 * an in-memory database, with the mail and in-app channels injected.
 */

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const OpsAlert = require('../src/models/OpsAlert');
const opsAlertModule = require('../src/services/opsAlert');
const { createOpsAlert, alertCopy, KEYS } = opsAlertModule;

before(async () => { await connect(); });
after(async () => { await disconnect(); });
beforeEach(async () => { await clear(); });

const quietLog = () => {
  const lines = [];
  const push = (...a) => lines.push(a.map(String).join(' '));
  return { lines, log: push, warn: push, error: push };
};

function harness({ mail = true, recipients = ['ops@acme.io', 'cto@acme.io'], admins = ['u1', 'u2'] } = {}) {
  let t = Date.parse('2026-11-28T12:00:00Z');
  const sent = [];
  const notes = [];
  const log = quietLog();
  const svc = createOpsAlert({
    model: () => OpsAlert,
    sendEmail: async (m) => { sent.push(m); },
    emit: async (n) => { notes.push(n); return n; },
    adminUserIds: async () => admins,
    recipients: () => recipients,
    mailConfigured: () => mail,
    connected: () => true,
    enabled: () => true,
    now: () => t,
    repeatMs: () => 6 * 60 * 60 * 1000,
    log,
  });
  return { svc, sent, notes, log, advance: (ms) => { t += ms; } };
}

describe('raise and resolve', () => {
  test('a refused audit call opens the alert: log line, in-app to each admin, one email per recipient', async () => {
    const h = harness();
    const doc = await h.svc.noteBackendCallFailure('key_rejected', 'status=401 cause=key_rejected');
    assert.equal(doc.status, 'open');
    assert.ok(h.log.lines.some((l) => l.startsWith('[ops-alert] OPEN backend.openrouter.calls cause=key_rejected')));
    assert.equal(h.notes.length, 2);
    assert.deepEqual(h.notes.map((n) => n.userId), ['u1', 'u2']);
    assert.equal(h.notes[0].type, 'ops.alert');
    assert.equal(h.notes[0].link, '/admin-dashboard?tab=health');
    assert.equal(h.notes[0].title, 'The backend AI key is refused');
    assert.equal(h.sent.length, 2, 'one message per recipient');
    assert.deepEqual(h.sent.map((m) => m.to), ['ops@acme.io', 'cto@acme.io'], 'each `to` is a single address string');
    assert.equal(h.sent[0].subject, 'SupaRank alert: the backend AI key is refused');
    assert.match(h.sent[0].text, /Content Audit, Writing Quality and AI Tracker analysis fail for every user\./);
    assert.match(h.sent[0].text, /\(cause: key_rejected\)/);
    assert.match(h.sent[0].text, /First seen 28 Nov 2026, 12:00 UTC\./);
    assert.match(h.sent[0].text, /Writers see: "This review is unavailable right now because of a problem on our side\./);
  });

  test('repeats are throttled to the repeat window, and counted', async () => {
    const h = harness();
    await h.svc.noteBackendCallFailure('key_rejected');
    for (let i = 0; i < 5; i++) { h.advance(60 * 1000); await h.svc.noteBackendCallFailure('key_rejected'); }
    assert.equal(h.sent.length, 2, 'told once (2 recipients), not on every failure');
    const row = await OpsAlert.findOne({ key: KEYS.BACKEND_CALLS }).lean();
    assert.equal(row.count, 6);
    h.advance(6 * 60 * 60 * 1000);
    await h.svc.noteBackendCallFailure('key_rejected');
    assert.equal(h.sent.length, 4, 'told again after OPS_ALERT_REPEAT_HOURS');
    assert.match(h.sent[2].text, /7 failures so far\./);
  });

  test('a moderation refusal of one text is not a key alert', async () => {
    const h = harness();
    assert.equal(await h.svc.noteBackendCallFailure('input_flagged'), null);
    assert.equal(await OpsAlert.countDocuments(), 0);
  });

  test('the call alert closes only on a successful call, with one resolved notice', async () => {
    const h = harness();
    await h.svc.noteBackendCallFailure('no_credit');
    // The key check passing (every boot reads ok) does not close the call alert.
    await h.svc.noteBackendProbe('ok');
    assert.equal((await OpsAlert.findOne({ key: KEYS.BACKEND_CALLS }).lean()).status, 'open');
    h.sent.length = 0; h.notes.length = 0;
    assert.equal(await h.svc.noteBackendCallSuccess(), true);
    const row = await OpsAlert.findOne({ key: KEYS.BACKEND_CALLS }).lean();
    assert.equal(row.status, 'resolved');
    assert.ok(row.resolvedAt);
    assert.equal(h.sent.length, 2);
    assert.equal(h.sent[0].subject, 'SupaRank resolved: the backend AI key works again');
    assert.equal(h.notes[0].title, 'Resolved: the backend AI key works again');
    // Nothing open: no second notice.
    h.sent.length = 0;
    h.advance(2 * 60 * 1000);
    assert.equal(await h.svc.noteBackendCallSuccess(), false);
    assert.equal(h.sent.length, 0);
  });

  test('the key check has its own alert: invalid opens it, ok closes it', async () => {
    const h = harness();
    await h.svc.noteBackendProbe('invalid');
    assert.equal((await OpsAlert.findOne({ key: KEYS.BACKEND_PROBE }).lean()).status, 'open');
    assert.equal(await OpsAlert.countDocuments({ key: KEYS.BACKEND_CALLS }), 0, 'the call alert is a separate key');
    await h.svc.noteBackendProbe('unreachable');
    assert.equal((await OpsAlert.findOne({ key: KEYS.BACKEND_PROBE }).lean()).status, 'open', 'unreachable says nothing about the key');
    await h.svc.noteBackendProbe('ok');
    assert.equal((await OpsAlert.findOne({ key: KEYS.BACKEND_PROBE }).lean()).status, 'resolved');
  });

  test('AI Search failures alert after 3 in a row, and a success resets the streak', async () => {
    const h = harness();
    await h.svc.noteAiSearchOutcome('failed');
    await h.svc.noteAiSearchOutcome('timeout');
    await h.svc.noteAiSearchOutcome('ok'); // resets
    h.advance(61 * 1000);
    await h.svc.noteAiSearchOutcome('failed');
    await h.svc.noteAiSearchOutcome('failed');
    assert.equal(h.sent.length, 0, 'two in a row is not an alert');
    await h.svc.noteAiSearchOutcome('no_conversations');
    assert.equal(h.sent.length, 0, 'no answers is not a failure');
    await h.svc.noteAiSearchOutcome('engines_unavailable');
    assert.equal(h.sent.length, 2);
    assert.equal(h.sent[0].subject, 'SupaRank alert: AI Search phrase analysis is failing');
    assert.match(h.sent[0].text, /cause: engines_unavailable/);
    const row = await OpsAlert.findOne({ key: KEYS.SEO_ENGINE_AI_SEARCH }).lean();
    assert.equal(row.count, 3, 'the incident counts the failures in a row');
  });

  test('without SMTP the log and the in-app notice still go out, and the gap is logged', async () => {
    const h = harness({ mail: false });
    await h.svc.noteSeoEngineProbe('invalid');
    assert.equal(h.sent.length, 0);
    assert.equal(h.notes.length, 2);
    assert.ok(h.log.lines.some((l) => l.includes('SMTP is not configured')));
  });

  test('listOpen lists open alerts only, with causes and counts', async () => {
    const h = harness();
    await h.svc.noteBackendCallFailure('key_rejected');
    await h.svc.noteSeoEngineProbe('invalid');
    await h.svc.noteSeoEngineProbe('ok');
    const open = await h.svc.listOpen();
    assert.deepEqual(open.map((a) => a.key), [KEYS.BACKEND_CALLS]);
    assert.deepEqual(Object.keys(open[0]).sort(), ['cause', 'count', 'firstSeenAt', 'key', 'lastNotifiedAt', 'lastSeenAt', 'status', 'title']);
  });

  test('two replicas raising at once notify once', async () => {
    const a = harness();
    const b = harness();
    await Promise.all([a.svc.noteBackendCallFailure('key_rejected'), b.svc.noteBackendCallFailure('key_rejected')]);
    assert.equal(a.sent.length + b.sent.length, 2, 'one alert email per recipient in total');
  });

  test('never throws, and is skipped under test, without a database, or disabled', async () => {
    const broken = createOpsAlert({ model: () => { throw new Error('db down'); }, connected: () => true, enabled: () => true, log: quietLog() });
    assert.equal(await broken.raise({ key: 'x' }), null);
    assert.equal(await broken.resolve('x'), false);
    const off = createOpsAlert({ connected: () => false, enabled: () => true });
    assert.equal(await off.raise({ key: 'x' }), null);
    assert.deepEqual(await off.listOpen(), []);
    // The module's own instance does nothing under node --test.
    assert.equal(await opsAlertModule.noteBackendCallFailure('key_rejected'), null);
    assert.equal(await OpsAlert.countDocuments(), 0);
  });
});

describe('copy', () => {
  test('built from the logged cause, plain, with no key material', () => {
    const causes = ['key_missing (the variable is unset)', 'key_malformed', 'key_not_sent', 'key_rejected', 'key_limit_reached', 'no_credit', 'access_denied', 'edge_blocked', 'something_new'];
    const subjects = new Set();
    for (const cause of causes) {
      const c = alertCopy(KEYS.BACKEND_CALLS, cause, { count: 3, firstSeenAt: new Date('2026-11-28T09:05:00Z') });
      subjects.add(c.subject);
      for (const s of [c.title, c.subject, c.body, c.inAppBody, c.resolvedTitle, c.resolvedSubject, c.resolvedBody]) {
        assert.doesNotMatch(s, /—/, `${cause}: no em dash`);
        assert.doesNotMatch(s, /sk-or|Bearer/, `${cause}: no key material`);
      }
      assert.doesNotMatch(c.inAppBody, /;/, 'no semicolons in the in-app copy');
      assert.match(c.body, /First seen 28 Nov 2026, 09:05 UTC\. 3 failures so far\./);
    }
    assert.ok(subjects.size >= 7, 'the subject names what is wrong, not always "refused"');
    assert.match(alertCopy(KEYS.BACKEND_CALLS, 'key_missing (x)').subject, /missing/);
    assert.match(alertCopy(KEYS.BACKEND_CALLS, 'no_credit').body, /\(cause: no_credit\)/);
    assert.match(alertCopy(KEYS.SEO_ENGINE_PROBE, 'invalid').subject, /SEO engine AI key is refused/);
  });
});

describe('hooks', () => {
  const opsAlert = require('../src/services/opsAlert');
  const stubbed = (name, fn) => { const real = opsAlert[name]; opsAlert[name] = fn; return () => { opsAlert[name] = real; }; };

  test('the key check hands every verdict to the alert, not only a change', async () => {
    const { createCredentialProbe } = require('../src/services/credentialProbe');
    const verdicts = [];
    let t = 1_000_000;
    let status = 401;
    const probe = createCredentialProbe({
      getKey: () => 'sk-or-v1-x', enabled: () => true, now: () => t, ttlMs: 1000,
      fetchImpl: async () => ({ status, json: async () => ({ data: {} }) }),
      log: quietLog(), onVerdict: (s) => verdicts.push(s),
    });
    probe.getStatus(); await probe._settle();
    t += 2000; probe.getStatus(); await probe._settle();
    status = 200;
    t += 2000; probe.getStatus(); await probe._settle();
    assert.deepEqual(verdicts, ['invalid', 'invalid', 'ok']);
  });

  test('a Content Audit with no usable key raises the call alert with the defect', async () => {
    const seen = [];
    const restore = stubbed('noteBackendCallFailure', async (cause, detail) => { seen.push({ cause, detail }); return null; });
    const saved = process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    const Content = require('../src/models/Content');
    const realFindOne = Content.findOne;
    Content.findOne = async () => ({ _id: 'c1', blocks: [{ id: 'b', type: 'p', text: 'Hello world.' }], audits: [] });
    try {
      const { runAudit } = require('../src/controllers/contentController');
      const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
      await runAudit({ workspace: { _id: 'w1' }, params: { contentNumber: '1' }, body: {}, query: {} }, res);
      assert.equal(res.statusCode, 503);
      assert.equal(res.body.code, 'llm_auth', 'the writer copy is unchanged');
      assert.equal(seen.length, 1);
      assert.match(seen[0].cause, /^key_missing/);
    } finally {
      Content.findOne = realFindOne;
      if (saved === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = saved;
      restore();
    }
  });

  test('the 15-minute check raises a missing backend key and reads the SEO engine key check', async () => {
    const { runOpsChecks } = require('../src/services/opsAlertChecks');
    const calls = [];
    const alerts = {
      noteBackendProbe: async (s) => { calls.push(['backend', s]); },
      noteSeoEngineProbe: async (s) => { calls.push(['seo', s]); },
    };
    await runOpsChecks({
      probe: () => ({ getStatus: () => ({ status: 'missing', checkedAt: null }) }),
      engineFetch: async (path, opts) => {
        calls.push(['fetch', path, opts.method]);
        return { ok: true, json: async () => ({ status: 'ok', credentialChecks: { openrouter: { status: 'invalid' } } }) };
      },
      alerts: () => alerts,
      log: quietLog(),
    });
    assert.deepEqual(calls, [['backend', 'missing'], ['fetch', '/api/health', 'GET'], ['seo', 'invalid']]);
    // An unreachable engine says nothing; an ok backend key raises nothing here.
    calls.length = 0;
    await runOpsChecks({
      probe: () => ({ getStatus: () => ({ status: 'ok', checkedAt: 'x' }) }),
      engineFetch: async () => { throw new Error('ECONNREFUSED'); },
      alerts: () => alerts,
      log: quietLog(),
    });
    assert.deepEqual(calls, []);
  });

  test('/health config reports SMTP and alert recipients as booleans only', () => {
    const { configStatus } = require('../src/config/configStatus');
    const keys = ['EMAIL_HOST', 'EMAIL_USER', 'EMAIL_PASSWORD', 'OPS_ALERT_EMAILS', 'ADMIN_EMAILS', 'ADMIN_EMAILS_2', 'ADMIN_EMAILS_3', 'ADMIN_EMAILS_4', 'ADMIN_EMAILS_5'];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    try {
      for (const k of keys) delete process.env[k];
      let st = configStatus();
      assert.equal(st.smtpConfigured, false);
      assert.equal(st.opsAlertRecipientsConfigured, false);
      process.env.EMAIL_HOST = 'smtp.example'; process.env.EMAIL_USER = 'u'; process.env.EMAIL_PASSWORD = 'SECRET';
      process.env.OPS_ALERT_EMAILS = 'ops@acme.io';
      st = configStatus();
      assert.equal(st.smtpConfigured, true);
      assert.equal(st.opsAlertRecipientsConfigured, true);
      assert.doesNotMatch(JSON.stringify(st), /SECRET|smtp\.example|acme/);
      delete process.env.OPS_ALERT_EMAILS;
      process.env.ADMIN_EMAILS = 'admin@acme.io';
      assert.equal(configStatus().opsAlertRecipientsConfigured, true, 'the ADMIN_EMAILS fallback counts');
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });

  test('the health board lists provider key alerts and the backend key verdict', async () => {
    const restore = stubbed('listOpen', async () => [{ key: KEYS.BACKEND_CALLS, title: 'The backend AI key is refused', cause: 'key_rejected', status: 'open', count: 4, firstSeenAt: null, lastSeenAt: null, lastNotifiedAt: null }]);
    const svc = require('../src/services/platformAdminService');
    const models = ['Domain', 'BrandConfig', 'ClientSubscription', 'Subscription', 'Organization'].map((n) => require(`../src/models/${n}`));
    const saved = models.map((m) => ({ m, find: m.find, count: m.countDocuments }));
    const chain = (val) => { const q = { select: () => q, limit: () => q, lean: async () => val }; return q; };
    for (const m of models) { m.find = () => chain([]); m.countDocuments = async () => 0; }
    try {
      const b = await svc.getHealthBoard();
      assert.equal(b.providerCredentials.count, 1);
      assert.equal(b.providerCredentials.items[0].cause, 'key_rejected');
      assert.ok(b.providerCredentials.backendOpenRouter && typeof b.providerCredentials.backendOpenRouter.status === 'string');
    } finally {
      for (const s of saved) { s.m.find = s.find; s.m.countDocuments = s.count; }
      restore();
    }
  });

  test('publishing monitor alerts get their own health board card, not "Provider keys"', async () => {
    const PublishProviderStatus = require('../src/models/PublishProviderStatus');
    const at = new Date('2026-12-10T05:10:00Z');
    await OpsAlert.create([
      { key: 'publish.webflow.status.incident.major', status: 'open', title: 'Webflow reports an incident', cause: 'watch', count: 1, lastSeenAt: at },
      { key: 'publish.shopify.version.window.action_required', status: 'open', title: 'Shopify publishing needs an API version check', cause: 'action_required', count: 1, lastSeenAt: at },
      { key: 'publish.wix.feed.abc', status: 'resolved', title: 'old', count: 1, lastSeenAt: at },
      { key: KEYS.BACKEND_CALLS, status: 'open', title: 'The backend AI key is refused', cause: 'key_rejected', count: 4, lastSeenAt: at },
    ]);
    await PublishProviderStatus.create([
      { provider: 'webflow', level: 'watch', lastRunAt: at },
      { provider: 'shopify', level: 'action_required', lastRunAt: at },
      { provider: 'wix', level: 'ok', lastRunAt: at },
    ]);
    // listOpen is the real one here, against the test database.
    const restore = stubbed('listOpen', createOpsAlert({ model: () => OpsAlert, connected: () => true, enabled: () => true, log: quietLog() }).listOpen);
    const svc = require('../src/services/platformAdminService');
    const models = ['Domain', 'BrandConfig', 'ClientSubscription', 'Subscription', 'Organization'].map((n) => require(`../src/models/${n}`));
    const saved = models.map((m) => ({ m, find: m.find, count: m.countDocuments }));
    const chain = (val) => { const q = { select: () => q, limit: () => q, lean: async () => val }; return q; };
    for (const m of models) { m.find = () => chain([]); m.countDocuments = async () => 0; }
    try {
      const b = await svc.getHealthBoard();
      assert.deepEqual(b.providerCredentials.items.map((a) => a.key), [KEYS.BACKEND_CALLS]);
      assert.equal(b.providerCredentials.count, 1);
      const pub = b.publishingIntegrations;
      assert.equal(pub.count, 2, 'open publish.* alerts only');
      assert.deepEqual(pub.items.map((a) => a.key).sort(), ['publish.shopify.version.window.action_required', 'publish.webflow.status.incident.major']);
      assert.equal(pub.worstLevel, 'action_required');
      assert.deepEqual(pub.providers.map((p) => [p.provider, p.level]).sort(), [['shopify', 'action_required'], ['webflow', 'watch'], ['wix', 'ok']]);
    } finally {
      for (const s of saved) { s.m.find = s.find; s.m.countDocuments = s.count; }
      restore();
    }
  });

  // Review 2026-12-11: the 10 minute checks run before the first daily run.
  // An incident they find opens an alert, so the card must not say the
  // monitor has not run yet.
  test('a level from the 10 minute checks counts on the publishing card before the first full run', async () => {
    const PublishProviderStatus = require('../src/models/PublishProviderStatus');
    const at = new Date('2026-12-10T05:20:00Z');
    await OpsAlert.create({ key: 'publish.wix.status.incident', status: 'open', title: 'Wix reports an incident', cause: 'watch', count: 1, lastSeenAt: at });
    await PublishProviderStatus.create([
      { provider: 'wix', level: 'watch', quickRunAt: at },
      { provider: 'webflow', level: 'ok', quickRunAt: at },
    ]);
    const restore = stubbed('listOpen', createOpsAlert({ model: () => OpsAlert, connected: () => true, enabled: () => true, log: quietLog() }).listOpen);
    const svc = require('../src/services/platformAdminService');
    const models = ['Domain', 'BrandConfig', 'ClientSubscription', 'Subscription', 'Organization'].map((n) => require(`../src/models/${n}`));
    const saved = models.map((m) => ({ m, find: m.find, count: m.countDocuments }));
    const chain = (val) => { const q = { select: () => q, limit: () => q, lean: async () => val }; return q; };
    for (const m of models) { m.find = () => chain([]); m.countDocuments = async () => 0; }
    try {
      let pub = (await svc.getHealthBoard()).publishingIntegrations;
      assert.equal(pub.count, 1);
      assert.equal(pub.worstLevel, 'watch');
      // Nothing found yet and no full run: the card still says the monitor has not run.
      await PublishProviderStatus.updateOne({ provider: 'wix' }, { $set: { level: 'ok' } });
      await OpsAlert.updateOne({ key: 'publish.wix.status.incident' }, { $set: { status: 'resolved' } });
      pub = (await svc.getHealthBoard()).publishingIntegrations;
      assert.deepEqual([pub.count, pub.worstLevel], [0, null]);
    } finally {
      for (const s of saved) { s.m.find = s.find; s.m.countDocuments = s.count; }
      restore();
    }
  });
});
