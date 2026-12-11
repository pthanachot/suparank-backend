'use strict';

/**
 * Ops alerts raised by the Publish provider monitor (pub/SPEC.md D17):
 * keys 'publish.<provider>.<reasonId>'. Every reason id the monitor makes
 * reads as a plain sentence, the in-app notice and the email open the admin
 * Publishing page, and a quiet resolve closes an alert without a
 * "Resolved" notice (the monitor passes { quiet: true } when a reason only
 * expired or turned into a more urgent one). services/opsAlert against an
 * in-memory database, with the mail and in-app channels injected.
 *
 *   node --test tests/publishOpsAlert.test.js
 */

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = 'test';
process.env.APP_URL = 'https://app.suparank.test';

const { connect, clear, disconnect } = require('./helpers/memoryMongo');

let ownMongod = null;
let OpsAlert;
let opsAlertModule;

before(async () => {
  if (!process.env.MONGO_TEST_URI) {
    const { MongoMemoryServer } = require('mongodb-memory-server');
    ownMongod = await MongoMemoryServer.create({ instance: { args: ['--setParameter', 'indexBuildMinAvailableDiskSpaceMB=0'] } });
    process.env.MONGO_TEST_URI = ownMongod.getUri();
  }
  await connect();
  OpsAlert = require('../src/models/OpsAlert');
  await OpsAlert.init();
  opsAlertModule = require('../src/services/opsAlert');
}, { timeout: 120000 });

after(async () => {
  await disconnect();
  if (ownMongod) await ownMongod.stop();
});

beforeEach(async () => { await clear(); });

const quietLog = () => {
  const lines = [];
  const push = (...a) => lines.push(a.map(String).join(' '));
  return { lines, log: push, warn: push, error: push };
};

function harness() {
  let t = Date.parse('2026-12-11T05:10:00Z');
  const sent = [];
  const notes = [];
  const log = quietLog();
  const svc = opsAlertModule.createOpsAlert({
    model: () => OpsAlert,
    sendEmail: async (msg) => { sent.push(msg); },
    emit: async (n) => { notes.push(n); return n; },
    adminUserIds: async () => ['u1'],
    recipients: () => ['ops@acme.io'],
    mailConfigured: () => true,
    connected: () => true,
    enabled: () => true,
    now: () => t,
    repeatMs: () => 6 * 60 * 60 * 1000,
    log,
  });
  return { svc, sent, notes, log, advance: (ms) => { t += ms; } };
}

// The reason ids the monitor makes (monitor/monitorService.js, versions.js)
// and the problem each alert names.
const REASONS = [
  ['publish.wordpress.wp.release.7_3', 'A new WordPress version is out'],
  ['publish.shopify.version.window.watch', 'Shopify publishing needs an API version check'],
  ['publish.shopify.version.window.action_required', 'Shopify publishing needs an API version check'],
  ['publish.hubspot.version.files_window.watch', 'HubSpot publishing needs an API version check'],
  ['publish.shopify.version.missing', 'Shopify publishing needs an API version check'],
  ['publish.shopify.version.unsupported', 'Shopify publishing needs an API version check'],
  ['publish.webflow.spec.changed.0a1b2c3d4e', 'Webflow sent a sign that its API is changing'],
  ['publish.webflow.feed.0123456789ab', 'Webflow posted a change that may affect publishing'],
  ['publish.wordpress.feed.more.0123456789ab', 'WordPress posted a change that may affect publishing'],
  ['publish.wix.status.incident', 'Wix reports an incident'],
  ['publish.hubspot.signal.deprecation.0a1b2c3d4e', 'HubSpot sent a sign that its API is changing'],
  ['publish.shopify.signal.sunset.action_required.0a1b2c3d4e', 'Shopify sent a sign that its API is changing'],
  ['publish.shopify.signal.version_mismatch.0a1b2c3d4e', 'Shopify sent a sign that its API is changing'],
  ['publish.webflow.traffic.error_spike', 'Publishing to Webflow fails for several customers'],
  ['publish.shopify.connections.mass_failure', 'Publishing to Shopify fails for several customers'],
  ['publish.wordpress.monitor.versions.failing', 'The WordPress publishing monitor cannot run one of its checks'],
  ['publish.webflow.monitor.feeds.failing', 'The Webflow publishing monitor cannot run one of its checks'],
  ['publish.webflow.check.spec', 'The Webflow publishing monitor cannot run one of its checks'],
];

describe('copy', () => {
  test('every reason id the monitor makes reads as a plain sentence about it', () => {
    for (const [key, title] of REASONS) {
      const c = opsAlertModule.alertCopy(key, 'watch', { count: 1, firstSeenAt: new Date('2026-12-11T05:10:00Z'), detail: 'WordPress: WordPress 7.3 is out. We tested up to 7.2.' });
      assert.equal(c.title, title, key);
      assert.equal(c.subject.toLowerCase(), `SupaRank alert: ${title}`.toLowerCase(), key);
      assert.doesNotMatch(c.title, /found something to review/, `${key} has its own words`);
      for (const text of Object.values(c)) {
        assert.doesNotMatch(text, /—/, `${key}: no em dash`);
        assert.doesNotMatch(text, /;/, `${key}: no semicolon`);
      }
    }
  });

  test('a new WordPress release names the version from the monitor', () => {
    const c = opsAlertModule.alertCopy('publish.wordpress.wp.release.7_3', 'watch', {
      count: 1, firstSeenAt: new Date('2026-12-11T05:10:00Z'), detail: 'WordPress: WordPress 7.3 is out. We tested up to 7.2.',
    });
    assert.equal(c.title, 'A new WordPress version is out');
    assert.match(c.body, /WordPress 7\.3 is out\. We tested up to 7\.2\./);
    assert.match(c.body, /Open Publishing in the admin dashboard/);
    assert.equal(c.resolvedTitle, 'Resolved: the WordPress publishing check is clear again');
  });
});

describe('links', () => {
  test('a Publish alert opens the admin Publishing page, in the app and in the email', async () => {
    const h = harness();
    const doc = await h.svc.raise({ key: 'publish.shopify.connections.mass_failure', cause: 'action_required', detail: 'Shopify: 4 Shopify connections stopped working in 24 hours, across 3 organizations.' });
    assert.equal(doc.status, 'open');
    assert.equal(h.notes.length, 1);
    assert.equal(h.notes[0].type, 'ops.alert');
    assert.equal(h.notes[0].link, '/admin-dashboard?tab=publishing');
    assert.equal(h.notes[0].link, opsAlertModule.PUBLISHING_LINK);
    assert.equal(h.notes[0].title, 'Publishing to Shopify fails for several customers');
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0].html, /href="https:\/\/app\.suparank\.test\/admin-dashboard\?tab=publishing"/);
    assert.match(h.sent[0].html, />Open Publishing<\/a>/);
    assert.doesNotMatch(h.sent[0].html, /health board/);
    assert.match(h.sent[0].text, /Open Publishing in the admin dashboard/);

    // The resolved notice opens the same page.
    h.notes.length = 0;
    h.sent.length = 0;
    assert.equal(await h.svc.resolve('publish.shopify.connections.mass_failure'), true);
    assert.equal(h.notes[0].link, '/admin-dashboard?tab=publishing');
    assert.match(h.sent[0].html, />Open Publishing<\/a>/);
  });

  test('other alerts still open the health board', async () => {
    const h = harness();
    await h.svc.noteSeoEngineProbe('invalid');
    assert.equal(h.notes[0].link, '/admin-dashboard?tab=health');
    assert.match(h.sent[0].html, /admin-dashboard\?tab=health/);
    assert.match(h.sent[0].html, />Open the health board<\/a>/);
  });
});

describe('quiet resolve', () => {
  test('resolve(key, { quiet: true }) closes the alert without a "Resolved" notice', async () => {
    const h = harness();
    const key = 'publish.shopify.version.window.watch';
    await h.svc.raise({ key, cause: 'watch', detail: 'Shopify: Shopify API 2026-10 support ends in 60 days.' });
    assert.equal(h.sent.length, 1, 'the team was told');
    h.notes.length = 0;
    h.sent.length = 0;
    h.advance(24 * 60 * 60 * 1000);
    assert.equal(await h.svc.resolve(key, { quiet: true }), true);
    const row = await OpsAlert.findOne({ key }).lean();
    assert.equal(row.status, 'resolved');
    assert.ok(row.resolvedAt);
    assert.equal(row.streak, 0);
    assert.equal(h.notes.length, 0, 'no in-app notice');
    assert.equal(h.sent.length, 0, 'no email');
    assert.ok(h.log.lines.some((l) => l === `[ops-alert] RESOLVED ${key} quietly`));

    // It opens again like any alert, and a plain resolve still tells the team.
    h.advance(60 * 60 * 1000);
    await h.svc.raise({ key, cause: 'watch' });
    assert.equal(h.sent.length, 1);
    h.sent.length = 0;
    assert.equal(await h.svc.resolve(key), true);
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0].subject, /^SupaRank resolved: /);
  });

  test('a quiet resolve with nothing open does nothing', async () => {
    const h = harness();
    assert.equal(await h.svc.resolve('publish.wix.status.incident', { quiet: true }), false);
    assert.equal(await OpsAlert.countDocuments(), 0);
    assert.equal(h.sent.length + h.notes.length, 0);
  });
});
