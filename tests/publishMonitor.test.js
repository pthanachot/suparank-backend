/**
 * Publish provider monitor (pub/SPEC.md D17) and the admin Publishing API.
 *
 * Parsers and checks run on trimmed real-format fixtures
 * (tests/fixtures/publishMonitor). Provider runs use the real monitor
 * service, real models and an in-memory MongoDB; every outside URL is
 * answered by an injected fetch, and opsAlert is a spy. The admin routes run
 * through the real router, auth and admin gate.
 *
 *   node --test tests/publishMonitor.test.js
 */
const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'publish-monitor-secret';

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const feeds = require('../src/services/publish/monitor/feeds');
const statusPages = require('../src/services/publish/monitor/statusPages');
const versions = require('../src/services/publish/monitor/versions');
const providerWatch = require('../src/services/publish/monitor/providerWatch');
const monitor = require('../src/services/publish/monitor/monitorService');
const registry = require('../src/services/publish/providers');
const PublishProviderStatus = require('../src/models/PublishProviderStatus');
const PublishSignal = require('../src/models/PublishSignal');
const PublishJob = require('../src/models/PublishJob');
const PublishConnection = require('../src/models/PublishConnection');

const FIX = path.join(__dirname, 'fixtures', 'publishMonitor');
const fixture = (name) => fs.readFileSync(path.join(FIX, name), 'utf8');
const NOW = Date.parse('2026-12-10T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

// ─── fake internet + opsAlert spy ─────────────────────────────────────────

const net = { routes: new Map(), calls: [] };
function route(url, body, { status = 200, type = 'application/json' } = {}) {
  net.routes.set(url, { body, status, type });
}
async function fakeFetch(url) {
  net.calls.push(String(url));
  const r = net.routes.get(String(url));
  if (!r) return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } });
  if (r.throws) throw new Error('connect ECONNREFUSED');
  return new Response(r.body, { status: r.status, headers: { 'content-type': r.type } });
}

const alertsSpy = { raised: [], resolved: [], quiet: [] };
const opsAlert = {
  raise: async (a) => { alertsSpy.raised.push(a); return {}; },
  resolve: async (k, opts) => {
    alertsSpy.resolved.push(k);
    if (opts && opts.quiet) alertsSpy.quiet.push(k);
    return true;
  },
};

const URLS = {
  wpVersion: 'https://api.wordpress.org/core/version-check/1.7/',
  hubspotFeed: 'https://developers.hubspot.com/changelog/rss.xml',
  shopifyFeed: 'https://shopify.dev/changelog/feed.xml',
  wixFeed: 'https://dev.wix.com/changelog/json',
  webflowSpec: 'https://developers.webflow.com/openapi/api-reference.json',
  webflowStatus: 'https://status.webflow.com/api/v2/status.json',
  hubspotStatus: 'https://status.hubspot.com/api/v2/status.json',
};

function wpVersionBody(latest) {
  const j = JSON.parse(fixture('wp-version-check.json'));
  j.offers[0].current = latest;
  j.offers[0].version = latest;
  return JSON.stringify(j);
}

function resetWorld() {
  net.routes.clear();
  net.calls.length = 0;
  alertsSpy.raised.length = 0;
  alertsSpy.resolved.length = 0;
  alertsSpy.quiet.length = 0;
  monitor.__resetTestDeps();
  monitor.__setTestDeps({ fetchImpl: fakeFetch, opsAlert, now: () => NOW, log: { log() {}, warn() {}, error() {} } });
  registry.__resetTestAdapters();
  route(URLS.wpVersion, fixture('wp-version-check.json'));
  route(URLS.hubspotStatus, fixture('statuspage-none.json'));
  route(URLS.webflowStatus, fixture('statuspage-none.json'));
}

const raisedKeys = () => alertsSpy.raised.map((a) => a.key);

// ─── parsing ──────────────────────────────────────────────────────────────

describe('feeds: parsing', () => {
  test('RSS 2.0 (Shopify): entries, categories, dates, untrusted links dropped', () => {
    const entries = feeds.parseFeed(fixture('shopify-changelog.xml'), 'rss');
    assert.equal(entries.length, 4);
    const first = entries[0];
    assert.equal(first.title, 'Article handle becomes read-only in articleUpdate');
    assert.equal(first.url, 'https://shopify.dev/changelog/article-handle-read-only');
    assert.equal(first.id, 'https://shopify.dev/changelog/article-handle-read-only');
    assert.deepEqual(first.categories, ['Action Required', 'GraphQL Admin API', '2027-04']);
    assert.equal(first.at.toISOString(), '2026-12-09T17:00:00.000Z');
    assert.match(first.summary, /article handle can only be set on create/);
    assert.doesNotMatch(first.summary, /<p>|<strong>/);
    assert.equal(entries[3].url, null, 'a javascript: link is never kept');
  });

  test('Atom (Wix "rss" URL): term categories and the alternate link', () => {
    const entries = feeds.parseFeed(fixture('wix-changelog.atom'), 'rss');
    assert.equal(entries.length, 2);
    assert.equal(entries[0].url, 'https://dev.wix.com/docs/changelog/1001');
    assert.deepEqual(entries[0].categories, ['Deprecated', 'Blog']);
    assert.equal(entries[0].at.toISOString(), '2026-12-09T10:00:00.000Z');
    assert.equal(entries[1].at.toISOString(), '2026-12-08T10:00:00.000Z', 'falls back to <updated>');
  });

  test('JSON Feed 1.1 (Wix): tags become categories', () => {
    const entries = feeds.parseFeed(fixture('wix-changelog.json'), 'jsonfeed');
    assert.equal(entries.length, 3);
    assert.equal(entries[0].id, 'wix-changelog-1001');
    assert.deepEqual(entries[0].categories, ['Deprecated', 'Blog']);
    assert.match(entries[0].summary, /removed on February 1, 2027/);
  });

  test('not a feed -> null, fetchFeed never throws', async () => {
    assert.equal(feeds.parseFeed('<html><body>hi</body></html>', 'rss'), null);
    assert.equal(feeds.parseFeed('{"nope":true}', 'jsonfeed'), null);
    const broken = await feeds.fetchFeed({ url: 'https://x.test/feed', format: 'rss' }, async () => { throw new Error('boom'); });
    assert.equal(broken.ok, false);
    const notFound = await feeds.fetchFeed({ url: 'https://x.test/feed', format: 'rss' }, async () => ({ ok: false, status: 404 }));
    assert.deepEqual([notFound.ok, notFound.error], [false, 'http_404']);
  });
});

describe('feeds: flagging', () => {
  const shopify = providerWatch.WATCH.shopify.feeds[0];
  const wix = providerWatch.WATCH.wix.feeds[0];

  test('Shopify: our API in the title + Action Required = watch; a breaking change of an API we do not call flags nothing', () => {
    const [article, checkout, pos, tokens] = feeds.parseFeed(fixture('shopify-changelog.xml'), 'rss');
    const a = feeds.flagEntry(article, shopify);
    assert.equal(a.flagged, true);
    assert.equal(a.severity, 'watch');
    assert.ok(a.matched.includes('article'));
    assert.ok(a.matched.includes('Action Required'));
    // Review 2026-12-11: a category alone used to be shown on every card.
    assert.deepEqual(feeds.flagEntry(checkout, shopify), { flagged: false, matched: [], severity: null });
    assert.equal(feeds.flagEntry(pos, shopify).flagged, false);
    assert.equal(feeds.flagEntry(tokens, shopify).severity, 'watch');
  });

  test('Wix: a Blog tag with Deprecated is worth an alert, Deprecated on another product flags nothing', () => {
    const [blog, , stores] = feeds.parseFeed(fixture('wix-changelog.json'), 'jsonfeed');
    assert.equal(feeds.flagEntry(blog, wix).severity, 'watch');
    assert.equal(feeds.flagEntry(stores, wix).flagged, false);
  });

  // Review 2026-12-11 (live feeds of that day): any keyword anywhere in a
  // long summary made an alert, about 49 alerts a month. Each case below is a
  // real title from those feeds.
  test('live-feed false alarms stay quiet, breaking changes to the APIs we call alert', () => {
    const cfg = (p, name) => providerWatch.watchFor(p).feeds.find((f) => !name || f.name === name);
    const sev = (c, e) => feeds.flagEntry({ categories: [], summary: '', ...e }, c).severity;
    const shop = cfg('shopify');
    const wixFeed = cfg('wix');
    const wp = cfg('wordpress', 'wordpress.devnotes');
    // 'scope' in the summary of an unrelated API.
    assert.equal(sev(shop, { title: '`LineItem` now includes `returnPromises`', summary: 'Requires the read_returns access scope.', categories: ['API', 'New', 'GraphQL Admin API'] }), null);
    // A breaking change to the Storefront API, which we never call: shown, not alerted.
    assert.equal(sev(shop, { title: 'Market.metafields matches keys in any case as of Storefront API version 2027-01', categories: ['Action Required', 'API', 'Breaking API Change', 'Storefront API', '2027-01'] }), 'info');
    // Whole words: metafieldInteger is not a metafield change.
    assert.equal(sev(shop, { title: '`metafieldInteger` collection condition removed in API version 2027-01', categories: ['Action Required', 'Breaking API Change', 'GraphQL Admin API'] }), null);
    // Our auth (custom app tokens) changes: alert, even without a category.
    assert.equal(sev(shop, { title: 'Expiring offline access tokens required for new custom apps as of December 1, 2026', categories: ['API', 'Update', 'Admin REST API', 'GraphQL Admin API'] }), 'watch');
    assert.equal(sev(shop, { title: 'App security updates: IP allowlist due tomorrow', categories: ['Action Required', 'Platform', 'New'] }), 'watch');
    // Wix: 'removed' only in the summary, new methods on our API: shown only.
    assert.equal(sev(wixFeed, { title: 'New release: Online Programs Preview Members API (Version 1.0.261)', summary: 'The legacy field was removed.', categories: ['New', 'REST', 'SDK', 'Online Programs'] }), 'info');
    assert.equal(sev(wixFeed, { title: 'New methods: Blog Posts API (Version 1.0.756)', categories: ['Updated', 'REST', 'SDK', 'Blog'] }), 'info');
    // WordPress: 'media' in a long post is nothing, REST API changes alert.
    assert.equal(sev(wp, { title: 'Accessibility Improvements in WordPress 7.2', summary: 'The media library modal gets better focus handling.' }), null);
    assert.equal(sev(wp, { title: 'REST API changes in WordPress 7.2' }), 'watch');
    // Release posts are shown only: the version check alerts on the release.
    assert.equal(sev(cfg('wordpress', 'wordpress.releases'), { title: 'WordPress 7.2 Release Candidate 4' }), 'info');
  });

  test('HubSpot: a title naming a newer date version alerts, with a dot or a dash', () => {
    const hs = providerWatch.watchFor('hubspot').feeds[0];
    assert.equal(hs.pinnedVersion, '2026-09');
    // The real post of 2026-12-10: no other keyword in its title or summary.
    const real = {
      title: 'Sweeping changes to 2027.03 API endpoints',
      summary: 'Upcoming platform-level quality and consistency updates will change response codes, headers, error structures, and asynchronous task behaviors across all 2027.03 date-based versioning (DBV) endpoints.',
      categories: [],
    };
    const f = feeds.flagEntry(real, hs);
    assert.deepEqual([f.flagged, f.severity], [true, 'watch']);
    assert.ok(f.matched.includes('date version 2027-03'), f.matched.join(', '));
    assert.equal(feeds.flagEntry({ ...real, title: 'Sweeping changes to 2027-03 API endpoints' }, hs).severity, 'watch');
    assert.deepEqual(feeds.newerDateVersions('notes for 2026.03 and 2026-09', '2026-09'), []);
    assert.deepEqual(feeds.newerDateVersions('Sweeping changes to 2027.03 API endpoints', '2026-09'), ['2027-03']);
    // A monthly rollup that only mentions the beta in its summary does not alert.
    assert.notEqual(feeds.flagEntry({ title: 'November 2026 Rollup', summary: 'New APIs in 2027-03-beta. Guidance for OAuth access tokens.', categories: [] }, hs).severity, 'watch');
  });

  test('keywords match at a word start, case-insensitive', () => {
    assert.equal(feeds.keywordMatches('deprecat', 'This field is Deprecated now'), true);
    assert.equal(feeds.keywordMatches('cms', 'The CMS API'), true);
    assert.equal(feeds.keywordMatches('cms', 'acmsx'), false);
  });
});

// ─── status pages, versions ───────────────────────────────────────────────

describe('status pages', () => {
  test('statuspage.io status.json -> { indicator, description }', async () => {
    assert.deepEqual(statusPages.parseStatus(JSON.parse(fixture('statuspage-major.json'))), { indicator: 'major', description: 'Partial System Outage' });
    const fetcher = async (url) => {
      assert.equal(url, 'https://status.hubspot.com/api/v2/status.json');
      return { ok: true, json: JSON.parse(fixture('statuspage-none.json')) };
    };
    const s = await statusPages.fetchStatus('https://status.hubspot.com', fetcher);
    assert.deepEqual(s, { ok: true, indicator: 'none', description: 'All Systems Operational', url: 'https://status.hubspot.com' });
  });

  test('never throws; odd bodies are not ok', async () => {
    assert.equal((await statusPages.fetchStatus('https://s.test', async () => { throw new Error('x'); })).ok, false);
    assert.equal((await statusPages.fetchStatus('https://s.test', async () => ({ ok: true, json: { status: {} } }))).ok, false);
    assert.equal(statusPages.parseStatus({ status: { indicator: 'weird' } }).indicator, 'unknown');
  });

  test('bannerFor: an incident shows only while the last good read is under 30 minutes old', () => {
    const page = { indicator: 'major', description: 'Partial System Outage', checkedAt: new Date(NOW) };
    assert.deepEqual(statusPages.bannerFor(page, NOW + 29 * 60 * 1000), { indicator: 'major', description: 'Partial System Outage' });
    assert.equal(statusPages.bannerFor(page, NOW + 31 * 60 * 1000), null, 'a stale read shows no banner');
    assert.equal(statusPages.bannerFor({ ...page, indicator: 'maintenance' }, NOW), null);
    assert.equal(statusPages.bannerFor({ ...page, checkedAt: null }, NOW), null);
    assert.equal(statusPages.bannerFor(null, NOW), null);
  });
});

describe('versions', () => {
  test('WordPress: latest from version-check, major.minor compare', async () => {
    assert.equal(versions.parseWpVersionCheck(JSON.parse(fixture('wp-version-check.json'))), '7.2');
    assert.equal(versions.compareMajorMinor('7.2.1', '7.2'), 0);
    assert.equal(versions.compareMajorMinor('7.10', '7.9'), 1);
    assert.equal(versions.higherVersion('7.3', '7.2'), '7.3');
    const fetcher = async () => ({ ok: true, json: JSON.parse(wpVersionBody('7.3')) });
    const r = await versions.checkWordPress({ url: URLS.wpVersion, verified: '7.2', fetcher });
    assert.equal(r.latest, '7.3');
    assert.equal(r.reasons.length, 1);
    assert.deepEqual([r.reasons[0].id, r.reasons[0].severity], ['wp.release.7_3', 'watch']);
    const same = await versions.checkWordPress({ url: URLS.wpVersion, verified: '7.3', fetcher });
    assert.equal(same.reasons.length, 0);
    const down = await versions.checkWordPress({ url: URLS.wpVersion, verified: '7.2', fetcher: async () => ({ ok: false, status: 500 }) });
    assert.deepEqual([down.ok, down.reasons[0].severity], [false, 'info']);
  });

  test('Shopify window: known end dates, the rule, 90 / 30 day thresholds', () => {
    assert.equal(versions.shopifySupportEnd('2026-10').toISOString(), '2027-10-16T15:00:00.000Z');
    assert.equal(versions.shopifySupportEnd('2028-04').toISOString(), '2029-04-16T15:00:00.000Z');
    const at = (iso) => versions.checkShopifyWindow({ pinned: '2026-10', now: Date.parse(iso) });
    assert.deepEqual(at('2026-12-10T12:00:00Z').reasons, []);
    const w = at('2027-08-01T00:00:00Z');
    assert.equal(w.daysLeft, 76);
    assert.deepEqual([w.reasons[0].id, w.reasons[0].severity], ['version.window.watch', 'watch']);
    const a = at('2027-09-20T00:00:00Z');
    assert.deepEqual([a.reasons[0].id, a.reasons[0].severity, a.supported], ['version.window.action_required', 'action_required', true]);
    const gone = at('2027-10-17T00:00:00Z');
    assert.deepEqual([gone.reasons[0].severity, gone.supported], ['action_required', false]);
    assert.match(gone.reasons[0].title, /no longer supported/);
  });

  test('Shopify live list: unsupported or missing = action_required, newer = info', () => {
    const list = [
      { handle: '2026-07', supported: true }, { handle: '2026-10', supported: false },
      { handle: '2027-01', supported: true }, { handle: '2027-04', supported: false }, { handle: 'unstable', supported: false },
    ];
    const r = versions.checkShopifyLive({ pinned: '2026-10', list });
    assert.equal(r.latest, '2027-01');
    assert.deepEqual(r.reasons.map((x) => [x.id, x.severity]), [['version.unsupported', 'action_required'], ['version.newer.2027-01', 'info']]);
    const missing = versions.checkShopifyLive({ pinned: '2026-10', list: [{ handle: '2027-01', supported: true }] });
    assert.equal(missing.reasons[0].id, 'version.missing');
    const skipped = versions.checkShopifyLive({ pinned: '2026-10', list: null, skipped: 'No healthy Shopify connection was available.' });
    assert.deepEqual([skipped.reasons[0].id, skipped.reasons[0].severity], ['version.live_check_skipped', 'info']);
  });

  test('HubSpot window: 2026-09 supported until March 2028', () => {
    assert.equal(versions.hubspotSupportEnd('2026-09', '2028-03').toISOString(), '2028-03-01T00:00:00.000Z');
    assert.equal(versions.hubspotSupportEnd('2026-09').toISOString(), '2028-03-01T00:00:00.000Z');
    assert.deepEqual(versions.checkHubspotWindow({ pinned: '2026-09', supportedUntil: '2028-03', now: NOW }).reasons, []);
    const late = versions.checkHubspotWindow({ pinned: '2026-09', supportedUntil: '2028-03', now: Date.parse('2027-12-15T00:00:00Z') });
    assert.equal(late.reasons[0].severity, 'watch');
  });

  test('HubSpot Files API window: 2026-03 is unsupported from September 2027, its own reason ids', () => {
    const at = (iso) => versions.checkHubspotFilesWindow({ filesVersion: '2026-03', now: Date.parse(iso) });
    assert.equal(at('2026-12-10T00:00:00Z').supportEndsAt.toISOString(), '2027-09-01T00:00:00.000Z');
    assert.deepEqual(at('2026-12-10T00:00:00Z').reasons, []);
    assert.deepEqual(at('2027-06-15T00:00:00Z').reasons.map((r) => [r.id, r.severity]), [['version.files_window.watch', 'watch']]);
    const soon = at('2027-08-15T00:00:00Z');
    assert.deepEqual(soon.reasons.map((r) => [r.id, r.severity]), [['version.files_window.action_required', 'action_required']]);
    assert.equal(soon.reasons[0].title, 'HubSpot Files API 2026-03 support ends in 17 days.');
    assert.equal(providerWatch.watchFor('hubspot').filesVersion, '2026-03');
  });

  test('Webflow spec: stable hash of the paths we use, changed paths named', async () => {
    const ops = ['GET /sites', 'POST /collections/{collection_id}/items/insert', 'GET /token/introspect'];
    const spec = JSON.parse(fixture('webflow-openapi.json'));
    const base = versions.specFingerprint(spec, ops);
    assert.equal(base.ops['GET /token/introspect'], 'missing');

    // Wording only (descriptions, examples, an unused path): same hash.
    const reworded = JSON.parse(fixture('webflow-openapi.json'));
    reworded.components.schemas.Site.properties.id.description = 'New words';
    reworded.paths['/users'].get.responses['200'].description = 'changed';
    assert.equal(versions.specFingerprint(reworded, ops).all, base.all);

    // A contract change in a schema only GET /sites reaches.
    const changedSpec = JSON.parse(fixture('webflow-openapi.json'));
    changedSpec.components.schemas.Site.required.push('shortName');
    const fetcher = async () => ({ ok: true, json: changedSpec });
    const first = await versions.checkWebflowSpec({ url: URLS.webflowSpec, ops, prevStored: null, fetcher });
    assert.deepEqual(first.reasons, [], 'the first run is a baseline');
    const stored = JSON.stringify({ v: 1, all: base.all, ops: base.ops });
    const r = await versions.checkWebflowSpec({ url: URLS.webflowSpec, ops, prevStored: stored, fetcher });
    assert.deepEqual(r.changed, ['GET /sites']);
    assert.equal(r.reasons[0].severity, 'watch');
    assert.match(r.reasons[0].id, /^spec\.changed\./);
    assert.match(r.reasons[0].detail, /GET \/sites/);
    const again = await versions.checkWebflowSpec({ url: URLS.webflowSpec, ops, prevStored: r.specHash, prevHashes: r.specHashes, fetcher });
    assert.deepEqual(again.reasons, []);
    // The new storage round-trips: specHash is the plain overall hash, specHashes
    // holds one hash per operation under Mongo-safe keys, and a later change is
    // named per path again.
    assert.equal(r.specHash, versions.specFingerprint(changedSpec, ops).all);
    assert.equal(versions.decodeSpecKey(versions.encodeSpecKey('GET /a.b/$x%')), 'GET /a.b/$x%');
    assert.ok(Object.keys(r.specHashes).every((k) => !k.includes('.') && !k.startsWith('$')));
    assert.deepEqual(versions.readStoredSpec(r.specHash, r.specHashes), versions.specFingerprint(changedSpec, ops));
    const back = await versions.checkWebflowSpec({ url: URLS.webflowSpec, ops, prevStored: r.specHash, prevHashes: r.specHashes, fetcher: async () => ({ ok: true, json: JSON.parse(fixture('webflow-openapi.json')) }) });
    assert.deepEqual(back.changed, ['GET /sites']);
    const down = await versions.checkWebflowSpec({ url: URLS.webflowSpec, ops, prevStored: r.specHash, prevHashes: r.specHashes, fetcher: async () => ({ ok: false, status: 503 }) });
    assert.equal(down.ok, false);
    assert.equal(down.specHash, r.specHash);
    assert.deepEqual(down.specHashes, r.specHashes);
  });
});

describe('levels and URL overrides', () => {
  test('a check that did not run keeps its reasons; a check that ran drops what it no longer sees', () => {
    const { mergeReasons, keepFor } = monitor._internals;
    const at = new Date(NOW - DAY);
    const prev = [
      { id: 'signal.deprecation.abc', severity: 'watch', title: 's', firstSeenAt: at, acknowledgedAt: at },
      { id: 'traffic.error_spike', severity: 'action_required', title: 't', firstSeenAt: at },
      { id: 'status.incident', severity: 'watch', title: 'i', firstSeenAt: at },
      { id: 'monitor.feeds.failing', severity: 'watch', title: 'm', firstSeenAt: at },
    ];
    const ok = { ok: true, reasons: [] };
    const down = { ok: false, reasons: [] };
    const full = keepFor({ versions: ok, feeds: ok, status: ok, signals: down, traffic: down, connections: ok });
    const { reasons, expired } = mergeReasons([], prev, NOW, { keep: full });
    assert.deepEqual(reasons.map((r) => r.id), ['signal.deprecation.abc', 'traffic.error_spike']);
    assert.equal(reasons[0].acknowledgedAt, at, 'kept as it was');
    assert.deepEqual(expired, []);
    // A quick run re-checks only the status page and the connections.
    const quick = keepFor({ status: ok, connections: ok }, { quick: true });
    const q = mergeReasons([], prev, NOW, { keep: quick, expireEvents: false });
    assert.deepEqual(q.reasons.map((r) => r.id), ['signal.deprecation.abc', 'traffic.error_spike', 'monitor.feeds.failing']);
    assert.equal(monitor._internals.escalatedId('version.window.watch'), 'version.window.action_required');
    assert.equal(monitor._internals.escalatedId('status.incident'), null);
  });

  test('computeLevel ignores info and acknowledged reasons', () => {
    assert.equal(monitor.computeLevel([]), 'ok');
    assert.equal(monitor.computeLevel([{ severity: 'info' }]), 'ok');
    assert.equal(monitor.computeLevel([{ severity: 'watch' }, { severity: 'info' }]), 'watch');
    assert.equal(monitor.computeLevel([{ severity: 'watch' }, { severity: 'action_required' }]), 'action_required');
    assert.equal(monitor.computeLevel([{ severity: 'action_required', acknowledgedAt: new Date() }, { severity: 'watch' }]), 'watch');
  });

  test('PUBLISH_MONITOR_URL_OVERRIDES by name or URL; https only in production', () => {
    const saved = { o: process.env.PUBLISH_MONITOR_URL_OVERRIDES, env: process.env.NODE_ENV };
    try {
      process.env.PUBLISH_MONITOR_URL_OVERRIDES = JSON.stringify({
        'hubspot.status': 'http://127.0.0.1:9/hs',
        'https://shopify.dev/changelog/feed.xml': 'http://127.0.0.1:9/shop.xml',
        'wix.status': 'http://user:pw@127.0.0.1:9/',
      });
      assert.equal(providerWatch.resolveUrl('hubspot.status', 'https://status.hubspot.com'), 'http://127.0.0.1:9/hs');
      assert.equal(providerWatch.resolveUrl('shopify.changelog', 'https://shopify.dev/changelog/feed.xml'), 'http://127.0.0.1:9/shop.xml');
      assert.equal(providerWatch.resolveUrl('wix.status', 'https://status.wix.com'), 'https://status.wix.com');
      process.env.NODE_ENV = 'production';
      assert.equal(providerWatch.resolveUrl('hubspot.status', 'https://status.hubspot.com'), 'https://status.hubspot.com');
    } finally {
      process.env.NODE_ENV = saved.env;
      if (saved.o === undefined) delete process.env.PUBLISH_MONITOR_URL_OVERRIDES;
      else process.env.PUBLISH_MONITOR_URL_OVERRIDES = saved.o;
    }
  });

  test('watch config reads pinned / verified versions from the adapters', () => {
    assert.equal(providerWatch.watchFor('wordpress').verified, '7.2');
    assert.equal(providerWatch.watchFor('shopify').pinned, '2026-10');
    assert.equal(providerWatch.watchFor('hubspot').pinned, '2026-09');
    assert.equal(providerWatch.watchFor('webflow').pinned, 'v2');
    assert.equal(providerWatch.watchFor('wix').pinned, 'v3');
    assert.equal(providerWatch.watchFor('nope'), null);
  });

  test('watch config: adapter meta for the admin page, adapter feed and status addresses (https only), overrides on top', () => {
    const saved = process.env.PUBLISH_MONITOR_URL_OVERRIDES;
    try {
      delete process.env.PUBLISH_MONITOR_URL_OVERRIDES;
      assert.deepEqual(providerWatch.watchFor('hubspot').meta, { apiLabel: 'HubSpot CMS Blog Posts API', apiVersion: '2026-09', filesApiVersion: '2026-03' });
      assert.deepEqual(providerWatch.watchFor('wordpress').meta, { apiLabel: 'WordPress REST API', apiVersion: 'wp/v2', filesApiVersion: null });
      assert.equal(providerWatch.watchFor('wordpress').releaseNotesTemplate, 'https://wordpress.org/documentation/wordpress-version/version-{major}-{minor}/');
      // The real Webflow adapter lists the doc pages of the update endpoints.
      assert.deepEqual(providerWatch.watchFor('webflow').docPages.map((p) => p.name), ['webflow.doc.update-item', 'webflow.doc.update-item-live']);
      assert.deepEqual(providerWatch.watchFor('wix').docPages, []);

      registry.__setTestAdapter('shopify', { meta: { apiVersion: '2026-10', changelogFeedUrl: 'https://feeds.example.test/shopify.xml', statusPageUrl: 'https://status.example.test' } });
      let shop = providerWatch.watchFor('shopify');
      assert.deepEqual([shop.feeds[0].url, shop.feeds[0].defaultUrl], ['https://feeds.example.test/shopify.xml', 'https://feeds.example.test/shopify.xml']);
      assert.deepEqual([shop.statusPage, shop.statusPageDefault], ['https://status.example.test', 'https://status.example.test']);
      // The by-name override still wins over the adapter address.
      process.env.PUBLISH_MONITOR_URL_OVERRIDES = JSON.stringify({ 'shopify.status': 'http://127.0.0.1:9/s', 'shopify.changelog': 'http://127.0.0.1:9/f.xml' });
      shop = providerWatch.watchFor('shopify');
      assert.deepEqual([shop.feeds[0].url, shop.statusPage], ['http://127.0.0.1:9/f.xml', 'http://127.0.0.1:9/s']);
      assert.equal(shop.statusPageDefault, 'https://status.example.test');
      delete process.env.PUBLISH_MONITOR_URL_OVERRIDES;
      // http or credentials in an adapter address: the constants stay.
      registry.__setTestAdapter('shopify', { meta: { changelogFeedUrl: 'http://feeds.example.test/x.xml', statusPageUrl: 'https://u:p@status.example.test' } });
      shop = providerWatch.watchFor('shopify');
      assert.deepEqual([shop.feeds[0].url, shop.statusPage], ['https://shopify.dev/changelog/feed.xml', 'https://www.shopifystatus.com']);
      registry.__setTestAdapter('webflow', { meta: { apiVersion: 'v2' }, listDocPages: () => ['http://x.test/a.md', 'https://u:p@x.test/b.md', 'https://x.test/c.md', 'https://x.test/c.md'] });
      assert.deepEqual(providerWatch.watchFor('webflow').docPages, [{ name: 'webflow.doc.c', url: 'https://x.test/c.md', defaultUrl: 'https://x.test/c.md' }]);
    } finally {
      registry.__resetTestAdapters();
      if (saved === undefined) delete process.env.PUBLISH_MONITOR_URL_OVERRIDES;
      else process.env.PUBLISH_MONITOR_URL_OVERRIDES = saved;
    }
  });
});

// ─── provider runs (memory Mongo) ─────────────────────────────────────────

let ownMongod = null;
before(async () => {
  if (!process.env.MONGO_TEST_URI) {
    const { MongoMemoryServer } = require('mongodb-memory-server');
    ownMongod = await MongoMemoryServer.create({ instance: { args: ['--setParameter', 'indexBuildMinAvailableDiskSpaceMB=0'] } });
    process.env.MONGO_TEST_URI = ownMongod.getUri();
  }
  await connect();
  await Promise.all([PublishSignal.init(), PublishJob.init(), PublishProviderStatus.init(), PublishConnection.init()]);
});

after(async () => {
  monitor.__resetTestDeps();
  registry.__resetTestAdapters();
  await disconnect();
  if (ownMongod) await ownMongod.stop();
});

const ids = () => ({ organizationId: new mongoose.Types.ObjectId(), workspaceId: new mongoose.Types.ObjectId() });

describe('provider runs', () => {
  beforeEach(async () => {
    await clear();
    resetWorld();
  });

  test('WordPress: a new release is a watch reason, alerted once, cleared by Mark verified', async () => {
    route(URLS.wpVersion, wpVersionBody('7.3'));
    const doc = await monitor.runProvider('wordpress');
    assert.equal(doc.level, 'watch');
    const reason = doc.reasons.find((r) => r.id === 'wp.release.7_3');
    assert.ok(reason, JSON.stringify(doc.reasons));
    // The release notes of that version, not the releases list.
    assert.equal(reason.title, 'WordPress 7.3 is out. We tested up to 7.2.');
    assert.equal(reason.url, 'https://wordpress.org/documentation/wordpress-version/version-7-3/');
    assert.equal(doc.versions.latest, '7.3');
    assert.equal(doc.versions.verified, '7.2');
    assert.deepEqual(raisedKeys(), ['publish.wordpress.wp.release.7_3']);

    const again = await monitor.runProvider('wordpress');
    assert.equal(alertsSpy.raised.length, 1, 'raised once, not on every run');
    assert.equal(new Date(again.reasons.find((r) => r.id === 'wp.release.7_3').firstSeenAt).getTime(), NOW);

    const out = await monitor.markVerified('wordpress', '7.3', { userId: new mongoose.Types.ObjectId() });
    assert.deepEqual([out.before, out.after, out.verified], [null, '7.3', '7.3']);
    assert.equal(out.provider.level, 'ok');
    assert.deepEqual(alertsSpy.resolved, ['publish.wordpress.wp.release.7_3']);

    const third = await monitor.runProvider('wordpress');
    assert.equal(third.reasons.some((r) => r.id.startsWith('wp.release.')), false, 'the verified override holds on the next run');
    assert.equal(third.versions.verifiedOverride, '7.3');
    assert.equal(alertsSpy.raised.length, 1);
  });

  test('markVerified refuses other providers and bad versions', async () => {
    await assert.rejects(monitor.markVerified('shopify', '2027-01', {}), (e) => e.status === 400 && e.code === 'VERIFY_NOT_SUPPORTED');
    await assert.rejects(monitor.markVerified('wordpress', 'latest', {}), (e) => e.status === 400 && e.code === 'INVALID_VERSION');
  });

  test('feeds: first read is a baseline, a new flagged entry alerts once and is carried', async () => {
    const full = fixture('hubspot-changelog.xml');
    const olderOnly = full.replace(/<item>[\s\S]*?<\/item>/, '');
    route(URLS.hubspotFeed, olderOnly, { type: 'application/rss+xml' });
    const first = await monitor.runProvider('hubspot');
    assert.equal(first.reasons.filter((r) => r.id.startsWith('feed.')).length, 0, 'baseline raises nothing');
    assert.equal(first.feeds[0].url, URLS.hubspotFeed);
    assert.equal(first.feeds[0].recent.length, 1);

    route(URLS.hubspotFeed, full, { type: 'application/rss+xml' });
    const second = await monitor.runProvider('hubspot');
    const feedReasons = second.reasons.filter((r) => r.id.startsWith('feed.'));
    assert.equal(feedReasons.length, 1);
    assert.equal(feedReasons[0].title, 'Sweeping changes to 2027.03 API endpoints');
    assert.equal(feedReasons[0].severity, 'watch');
    assert.equal(second.level, 'watch');
    assert.equal(second.feeds[0].recent[0].flagged, true);
    assert.deepEqual(raisedKeys(), [`publish.hubspot.${feedReasons[0].id}`]);

    const third = await monitor.runProvider('hubspot');
    assert.ok(third.reasons.some((r) => r.id === feedReasons[0].id), 'carried while recent');
    assert.equal(alertsSpy.raised.length, 1);
    assert.equal(alertsSpy.resolved.length, 0);
  });

  test('status page incident: major is a watch reason, resolves when it clears', async () => {
    route(URLS.webflowStatus, fixture('statuspage-major.json'));
    const doc = await monitor.runProvider('webflow');
    assert.equal(doc.statusPage.indicator, 'major');
    assert.equal(doc.statusPage.url, 'https://status.webflow.com');
    const r = doc.reasons.find((x) => x.id === 'status.incident');
    assert.ok(r);
    assert.equal(r.severity, 'watch');
    assert.ok(raisedKeys().includes('publish.webflow.status.incident'));
    assert.deepEqual(await monitor.incidentFor('webflow'), { indicator: 'major', description: 'Partial System Outage' });

    route(URLS.webflowStatus, fixture('statuspage-none.json'));
    const cleared = await monitor.runProvider('webflow');
    assert.equal(cleared.reasons.some((x) => x.id.startsWith('status.')), false);
    assert.ok(alertsSpy.resolved.includes('publish.webflow.status.incident'));
    assert.equal(await monitor.incidentFor('webflow'), null);
  });

  test('Webflow spec change becomes a watch reason on the next run', async () => {
    route(URLS.webflowSpec, fixture('webflow-openapi.json'));
    registry.__setTestAdapter('webflow', { meta: { apiVersion: 'v2' }, listSpecPaths: () => ['GET /sites', 'POST /collections/{collection_id}/items/insert'] });
    const base = await monitor.runProvider('webflow');
    assert.ok(base.specHash);
    // E2E 2026-12-11: the check crashed (serializeSpec undefined) and the card said
    // "Could not complete: version check". Stored shape: plain hash + per-operation hashes.
    assert.doesNotMatch(base.lastRunError || '', /version check/);
    assert.match(base.specHash, /^[a-f0-9]{32}$/);
    assert.match(base.specHashes['GET /sites'], /^[a-f0-9]{16}$/);
    assert.equal(base.reasons.some((r) => r.id.startsWith('spec.')), false);
    const changed = JSON.parse(fixture('webflow-openapi.json'));
    changed.components.schemas.ItemInsert.required = ['fieldData', 'isDraft'];
    route(URLS.webflowSpec, JSON.stringify(changed));
    const doc = await monitor.runProvider('webflow');
    const r = doc.reasons.find((x) => x.id.startsWith('spec.changed.'));
    assert.ok(r);
    assert.match(r.detail, /POST \/collections\/\{collection_id\}\/items\/insert/);
    assert.doesNotMatch(r.detail, /GET \/sites/);
  });

  test('Webflow doc pages of the update endpoints: baseline, unchanged, changed, and a failed read keeps the hashes', async () => {
    const DOC_A = 'https://developers.webflow.com/data/v2.0.0/reference/cms/collection-items/staged-items/update-item.md';
    const DOC_B = 'https://developers.webflow.com/data/v2.0.0/reference/cms/collection-items/live-items/update-item-live.md';
    const pageA = '# Update Item\n\nPATCH /collections/{collection_id}/items/{item_id}\n\nBody: isDraft, fieldData.';
    const pageB = '# Update Live Item\n\nPATCH /collections/{collection_id}/items/{item_id}/live\n\nBody: fieldData.';
    const md = { type: 'text/markdown' };
    route(URLS.webflowSpec, fixture('webflow-openapi.json'));
    route(DOC_A, pageA, md);
    route(DOC_B, pageB, md);
    registry.__setTestAdapter('webflow', { meta: { apiVersion: 'v2' }, listSpecPaths: () => ['GET /sites'], listDocPages: () => [DOC_A, DOC_B] });
    const docReasons = (d) => d.reasons.filter((x) => x.id.startsWith('spec.docs_changed.'));

    const base = await monitor.runProvider('webflow');
    assert.deepEqual(base.docPages.map((p) => p.url), [DOC_A, DOC_B]);
    assert.ok(base.docPages.every((p) => /^[a-f0-9]{16}$/.test(p.hash)));
    assert.deepEqual(docReasons(base), [], 'the first read is a baseline');
    assert.doesNotMatch(base.lastRunError || '', /version check/);

    // Line ends and spacing only: the same hash.
    route(DOC_A, `${pageA.replace(/\n/g, '\r\n')}\n\n   `, md);
    const same = await monitor.runProvider('webflow');
    assert.deepEqual(docReasons(same), []);
    assert.deepEqual(same.docPages.map((p) => p.hash), base.docPages.map((p) => p.hash));

    // One page changed: one watch reason with a link to the page, alerted once.
    route(DOC_B, `${pageB}\n\nBody: cmsLocaleId is now required.`, md);
    const changed = await monitor.runProvider('webflow');
    const [r] = docReasons(changed);
    assert.ok(r, JSON.stringify(changed.reasons.map((x) => x.id)));
    assert.equal(r.severity, 'watch');
    assert.equal(r.title, 'The Webflow docs changed for 1 endpoint we call.');
    assert.match(r.detail, /live-items\/update-item-live\./);
    assert.doesNotMatch(r.detail, /staged-items/);
    assert.equal(r.url, DOC_B.replace(/\.md$/, ''));
    assert.equal(changed.level, 'watch');
    assert.notEqual(changed.docPages[1].hash, base.docPages[1].hash);
    assert.deepEqual(raisedKeys(), [`publish.webflow.${r.id}`]);

    // A page that cannot be read: the stored hashes stay, the reason is carried.
    net.routes.set(DOC_A, { throws: true });
    const down = await monitor.runProvider('webflow');
    assert.deepEqual(down.docPages.map((p) => [p.url, p.hash]), changed.docPages.map((p) => [p.url, p.hash]));
    assert.ok(down.reasons.some((x) => x.id === r.id), 'carried like the spec reason');
    assert.equal(down.reasons.find((x) => x.id === 'check.docs').severity, 'info');
    assert.match(down.lastRunError, /version check/);
    assert.deepEqual(alertsSpy.resolved, []);

    // Readable again with the text it had: nothing new.
    route(DOC_A, pageA, md);
    const back = await monitor.runProvider('webflow');
    assert.deepEqual(docReasons(back).map((x) => x.id), [r.id]);
    assert.equal(back.reasons.some((x) => x.id === 'check.docs'), false);
    assert.equal(alertsSpy.raised.length, 1);
  });

  test('signals from the last 7 days become reasons', async () => {
    await PublishSignal.create([
      { provider: 'hubspot', kind: 'deprecation', key: 'deprecation|GET /cms/blogs/2026-09/posts|true', value: 'true', endpoint: 'GET /cms/blogs/2026-09/posts', count: 4, firstSeenAt: new Date(NOW - DAY), lastSeenAt: new Date(NOW - DAY) },
      { provider: 'hubspot', kind: 'contract_drift', key: 'old', value: 'missing: url', endpoint: 'GET /cms/blogs/2026-09/posts/:id', count: 1, firstSeenAt: new Date(NOW - 10 * DAY), lastSeenAt: new Date(NOW - 10 * DAY) },
      { provider: 'shopify', kind: 'version_mismatch', key: 'vm', value: 'expected 2026-10 got 2027-01', endpoint: 'POST /admin/api/2026-10/graphql.json', count: 2, firstSeenAt: new Date(NOW - DAY), lastSeenAt: new Date(NOW - DAY) },
    ]);
    const hs = await monitor.runProvider('hubspot');
    const sig = hs.reasons.filter((r) => r.id.startsWith('signal.'));
    assert.equal(sig.length, 1, 'the 10 day old signal is ignored');
    assert.equal(sig[0].severity, 'watch');
    assert.match(sig[0].detail, /GET \/cms\/blogs\/2026-09\/posts/);
    assert.match(sig[0].detail, /Seen 4 times/);

    const sh = await monitor.runProvider('shopify');
    const vm = sh.reasons.find((r) => r.id.startsWith('signal.version_mismatch.'));
    assert.equal(vm.severity, 'action_required');
    assert.equal(sh.level, 'action_required');
    // No healthy connection: the live version list is skipped with an info reason.
    assert.equal(sh.reasons.find((r) => r.id === 'version.live_check_skipped').severity, 'info');
  });

  test('Shopify live version list through one healthy connection', async () => {
    const seen = [];
    registry.__setTestAdapter('shopify', {
      meta: { apiVersion: '2026-10' },
      listApiVersions: async (conn, ctx) => {
        seen.push({ conn: String(conn._id), ctxId: ctx.connectionId, hasCreds: typeof conn.credentials === 'string' });
        return [{ handle: '2026-10', supported: false }, { handle: '2027-01', supported: true }];
      },
    });
    const conn = await PublishConnection.create({ ...ids(), provider: 'shopify', siteKey: 'shop.myshopify.com', authMethod: 'access_token', credentials: 'sealed', health: { status: 'ok', lastOkAt: new Date(NOW) } });
    const doc = await monitor.runProvider('shopify');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].conn, String(conn._id));
    assert.equal(seen[0].hasCreds, true);
    assert.ok(doc.reasons.some((r) => r.id === 'version.unsupported' && r.severity === 'action_required'));
    assert.equal(doc.versions.latest, '2027-01');
    assert.equal(doc.versions.supported, false);
    assert.equal(doc.versions.supportEndsAt.toISOString(), '2027-10-16T15:00:00.000Z');
  });

  test('error spike: 3 validation failures across 2 orgs in 24 h = action_required', async () => {
    const orgA = new mongoose.Types.ObjectId();
    const orgB = new mongoose.Types.ObjectId();
    const job = (org, code, ageMs, state = 'failed') => ({
      organizationId: org, workspaceId: new mongoose.Types.ObjectId(), contentId: new mongoose.Types.ObjectId(),
      connectionId: new mongoose.Types.ObjectId(), provider: 'hubspot', action: 'publish', mode: 'publish', state,
      finishedAt: new Date(NOW - ageMs), error: state === 'failed' ? { code, message: 'HubSpot did not accept the post.' } : undefined,
    });
    await PublishJob.create([
      job(orgA, 'PUBLISH_VALIDATION', 1000),
      job(orgA, 'PUBLISH_UNEXPECTED_RESPONSE', 2000),
      job(orgA, 'PUBLISH_AUTH_FAILED', 3000),
      job(orgA, null, 4000, 'succeeded'),
      job(orgB, 'PUBLISH_VALIDATION', 2 * DAY), // outside the window
    ]);
    let doc = await monitor.runProvider('hubspot');
    assert.equal(doc.reasons.some((r) => r.id === 'traffic.error_spike'), false, 'one organization is not a spike');
    assert.deepEqual(doc.traffic.byCode, { PUBLISH_VALIDATION: 1, PUBLISH_UNEXPECTED_RESPONSE: 1, PUBLISH_AUTH_FAILED: 1 });
    assert.equal(doc.traffic.publishes24h, 1);
    assert.equal(doc.traffic.failures24h, 3);
    assert.equal(doc.traffic.orgsFailing24h, 1);

    await PublishJob.create(job(orgB, 'PUBLISH_VALIDATION', 5000));
    doc = await monitor.runProvider('hubspot');
    const spike = doc.reasons.find((r) => r.id === 'traffic.error_spike');
    assert.ok(spike);
    assert.equal(spike.severity, 'action_required');
    assert.equal(doc.level, 'action_required');
    assert.match(spike.title, /3 publishes failed in 24 hours across 2 organizations/);
    assert.ok(raisedKeys().includes('publish.hubspot.traffic.error_spike'));
  });

  test('acknowledge resolves the alert, lowers the level, and the next run does not raise again', async () => {
    route(URLS.webflowStatus, fixture('statuspage-major.json'));
    await monitor.runProvider('webflow');
    assert.equal(alertsSpy.raised.length, 1);
    const admin = { userId: new mongoose.Types.ObjectId(), email: 'boss@x.co' };
    const out = await monitor.acknowledge('webflow', 'status.incident', admin);
    assert.equal(out.alreadyAcknowledged, false);
    assert.equal(out.reason.acknowledged, true);
    assert.equal(out.reason.acknowledgedBy, String(admin.userId));
    assert.equal(out.provider.level, 'ok');
    assert.deepEqual(alertsSpy.resolved, ['publish.webflow.status.incident']);

    const doc = await monitor.runProvider('webflow');
    assert.ok(doc.reasons.find((r) => r.id === 'status.incident').acknowledgedAt, 'acknowledged state is kept');
    assert.equal(doc.level, 'ok');
    assert.equal(alertsSpy.raised.length, 1);

    const twice = await monitor.acknowledge('webflow', 'status.incident', admin);
    assert.equal(twice.alreadyAcknowledged, true);
    await assert.rejects(monitor.acknowledge('webflow', 'nope', admin), (e) => e.status === 404);
  });

  test('a failed check is stored as lastRunError, the run still completes', async () => {
    net.routes.set(URLS.wpVersion, { throws: true });
    const doc = await monitor.runProvider('wordpress');
    assert.equal(doc.lastRunOk, false);
    assert.match(doc.lastRunError, /version check/);
    assert.equal(doc.reasons.find((r) => r.id === 'check.version').severity, 'info');
    assert.equal(doc.level, 'ok');
  });

  test('runAll: running guard, 30 minute skip unless forced, never throws', async () => {
    const [a, b] = await Promise.all([monitor.runAll({ force: true }), monitor.runAll({ force: true })]);
    const skipped = [a, b].filter((r) => r.skipped && r.reason === 'running');
    assert.equal(skipped.length, 1);
    const ran = [a, b].find((r) => !r.skipped);
    assert.deepEqual(ran.ran, registry.PROVIDER_IDS.slice());
    const soon = await monitor.runAll();
    assert.deepEqual(soon.ran, []);
    assert.equal(soon.notDue.length, 5);
    monitor.__setTestDeps({ connected: () => false });
    assert.deepEqual(await monitor.runAll({ force: true }), { ok: false, skipped: true, reason: 'db' });
    const rows = await PublishProviderStatus.find({}).lean();
    assert.equal(rows.length, 5);
  });
});

// ─── review fixes 2026-12-11: no false alerts, no blind spots ─────────────

const WP_FEEDS = [
  'https://wordpress.org/news/category/releases/feed/',
  'https://make.wordpress.org/core/tag/dev-notes/feed/',
  'https://make.wordpress.org/core/tag/rest-api/feed/',
];
const HOUR = 60 * 60 * 1000;
const rssItem = ({ id, title, date, cats = [] }) => `<item><title>${title}</title><link>${id}</link><guid>${id}</guid>`
  + `<pubDate>${date}</pubDate>${cats.map((c) => `<category>${c}</category>`).join('')}<description>Details.</description></item>`;
const rss = (items) => `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Changelog</title>${items.join('')}</channel></rss>`;
function routeWordPressFeeds(items = []) {
  for (const u of WP_FEEDS) route(u, rss(items), { type: 'application/rss+xml' });
}

describe('review fixes: failed checks, quick checks, blind checks, mass failures', () => {
  let clock;
  beforeEach(async () => {
    await clear();
    resetWorld();
    clock = NOW;
    monitor.__setTestDeps({ now: () => clock });
  });

  test('a failed check keeps its open reasons as they were: no false all-clear, the acknowledgement stays', async () => {
    routeWordPressFeeds();
    route(URLS.wpVersion, wpVersionBody('7.3'));
    await monitor.runProvider('wordpress');
    assert.deepEqual(raisedKeys(), ['publish.wordpress.wp.release.7_3']);

    // Day 2: api.wordpress.org is down. The reason stays, nothing resolves.
    clock += DAY;
    net.routes.set(URLS.wpVersion, { throws: true });
    const down = await monitor.runProvider('wordpress');
    const kept = down.reasons.find((r) => r.id === 'wp.release.7_3');
    assert.ok(kept, JSON.stringify(down.reasons.map((r) => r.id)));
    assert.equal(new Date(kept.firstSeenAt).getTime(), NOW);
    assert.equal(down.level, 'watch');
    assert.deepEqual(alertsSpy.resolved, [], 'no "clear again" notice while the check is down');

    // Acknowledged while down, then the check works again: no new alert.
    await monitor.acknowledge('wordpress', 'wp.release.7_3', { userId: new mongoose.Types.ObjectId() });
    clock += DAY;
    net.routes.set(URLS.wpVersion, { throws: true });
    const stillDown = await monitor.runProvider('wordpress');
    assert.ok(stillDown.reasons.find((r) => r.id === 'wp.release.7_3').acknowledgedAt, 'the acknowledgement survives a failed check');
    clock += DAY;
    route(URLS.wpVersion, wpVersionBody('7.3'));
    const back = await monitor.runProvider('wordpress');
    const r = back.reasons.find((x) => x.id === 'wp.release.7_3');
    assert.ok(r.acknowledgedAt);
    assert.equal(new Date(r.firstSeenAt).getTime(), NOW);
    assert.equal(alertsSpy.raised.length, 1, 'never alerted again');
  });

  test('a status page that cannot be read keeps the incident and its last good read', async () => {
    route(URLS.webflowStatus, fixture('statuspage-major.json'));
    await monitor.runProvider('webflow');
    clock += HOUR;
    route(URLS.webflowStatus, 'oops', { status: 503, type: 'text/plain' });
    const doc = await monitor.runProvider('webflow');
    assert.ok(doc.reasons.some((r) => r.id === 'status.incident'));
    assert.deepEqual(alertsSpy.resolved, []);
    assert.equal(doc.statusPage.indicator, 'major', 'the last good read is kept');
    assert.equal(doc.statusPage.checkedAt.getTime(), NOW);
    assert.equal(doc.statusPage.ok, false);
    assert.equal(doc.statusPage.attemptedAt.getTime(), NOW + HOUR);
    const view = monitor._internals.statusView('webflow', doc);
    assert.equal(view.statusPage.ok, false);
  });

  test('Shopify: version.missing stays while no healthy connection can read the version list', async () => {
    route(URLS.shopifyFeed, rss([]), { type: 'application/rss+xml' });
    route('https://www.shopifystatus.com/api/v2/status.json', fixture('statuspage-none.json'));
    let list = [{ handle: '2027-01', supported: true }];
    registry.__setTestAdapter('shopify', { meta: { apiVersion: '2026-10' }, listApiVersions: async () => list });
    const conn = await PublishConnection.create({ ...ids(), provider: 'shopify', siteKey: 'a.myshopify.com', authMethod: 'access_token', credentials: 'sealed', health: { status: 'ok', lastOkAt: new Date(NOW) } });
    const first = await monitor.runProvider('shopify');
    assert.ok(first.reasons.some((r) => r.id === 'version.missing'));
    assert.equal(first.versions.supported, false);
    await PublishConnection.updateOne({ _id: conn._id }, { $set: { 'health.status': 'error' } });
    clock += DAY;
    const skipped = await monitor.runProvider('shopify');
    assert.ok(skipped.reasons.some((r) => r.id === 'version.missing'), 'kept while unknown');
    assert.ok(skipped.reasons.some((r) => r.id === 'version.live_check_skipped'));
    assert.equal(skipped.versions.supported, false, 'the last known answer stays');
    assert.deepEqual(alertsSpy.resolved, []);
    // A good read that lists the version again clears it. (The fake sealed
    // credentials made CORE's adapter context flag a reconnect: undo it.)
    list = [{ handle: '2026-10', supported: true }, { handle: '2027-01', supported: true }];
    await PublishConnection.updateOne({ _id: conn._id }, { $set: { status: 'connected', 'health.status': 'ok' } });
    clock += DAY;
    const ok = await monitor.runProvider('shopify');
    assert.equal(ok.reasons.some((r) => r.id === 'version.missing'), false);
    assert.deepEqual(alertsSpy.resolved, ['publish.shopify.version.missing']);
  });

  test('HubSpot image uploads: the Files API window raises its own reasons and escalates quietly', async () => {
    clock = Date.parse('2027-06-15T00:00:00Z');
    const june = await monitor.runProvider('hubspot');
    assert.ok(june.reasons.some((r) => r.id === 'version.files_window.watch'), JSON.stringify(june.reasons.map((r) => r.id)));
    assert.equal(june.reasons.some((r) => r.id.startsWith('version.window.')), false, 'posts 2026-09 run to March 2028');
    assert.equal(june.versions.filesPinned, '2026-03');
    assert.equal(june.versions.filesSupportEndsAt.toISOString(), '2027-09-01T00:00:00.000Z');
    assert.equal(june.versions.supportEndsAt.toISOString(), '2028-03-01T00:00:00.000Z');
    const view = monitor._internals.statusView('hubspot', june);
    assert.equal(view.versions.filesPinned, '2026-03');
    assert.equal(view.versions.filesSupported, true);

    clock = Date.parse('2027-08-15T00:00:00Z');
    const aug = await monitor.runProvider('hubspot');
    assert.equal(aug.level, 'action_required');
    assert.ok(aug.reasons.some((r) => r.id === 'version.files_window.action_required'));
    assert.ok(raisedKeys().includes('publish.hubspot.version.files_window.action_required'));
    // The watch alert closes without a "clear again" notice: nothing was fixed.
    assert.deepEqual(alertsSpy.quiet, ['publish.hubspot.version.files_window.watch']);
  });

  test('quick checks: an incident shows within minutes, clears, and a stale read shows no banner', async () => {
    await monitor.runProvider('webflow');
    clock += 2 * HOUR;
    route(URLS.webflowStatus, fixture('statuspage-major.json'));
    const q = await monitor.runQuickChecks();
    assert.ok(q.ran.includes('webflow'), JSON.stringify(q));
    let row = await PublishProviderStatus.findOne({ provider: 'webflow' }).lean();
    assert.equal(row.statusPage.indicator, 'major');
    assert.ok(row.reasons.some((r) => r.id === 'status.incident'));
    assert.ok(raisedKeys().includes('publish.webflow.status.incident'));
    assert.equal(row.lastRunAt.getTime(), NOW, 'a quick check is not a daily run');
    assert.deepEqual(await monitor.incidentFor('webflow'), { indicator: 'major', description: 'Partial System Outage' });

    // Another replica checked a minute ago: not due.
    clock += 60 * 1000;
    assert.ok((await monitor.runQuickChecks()).notDue.includes('webflow'));

    route(URLS.webflowStatus, fixture('statuspage-none.json'));
    clock += 10 * 60 * 1000;
    await monitor.runQuickChecks();
    row = await PublishProviderStatus.findOne({ provider: 'webflow' }).lean();
    assert.equal(row.reasons.some((r) => r.id.startsWith('status.')), false);
    assert.ok(alertsSpy.resolved.includes('publish.webflow.status.incident'));
    assert.equal(await monitor.incidentFor('webflow'), null);

    // The last good read says major, then nothing reads it for 31 minutes.
    route(URLS.webflowStatus, fixture('statuspage-major.json'));
    clock += 10 * 60 * 1000;
    await monitor.runQuickChecks();
    assert.ok(await monitor.incidentFor('webflow'));
    clock += 31 * 60 * 1000;
    assert.equal(await monitor.incidentFor('webflow'), null);
  });

  test('quick checks leave the other reasons and acknowledgements alone', async () => {
    routeWordPressFeeds();
    route(URLS.wpVersion, wpVersionBody('7.3'));
    await monitor.runProvider('wordpress');
    await monitor.acknowledge('wordpress', 'wp.release.7_3', { userId: new mongoose.Types.ObjectId() });
    clock += HOUR;
    await monitor.runQuickChecks({ force: true });
    const row = await PublishProviderStatus.findOne({ provider: 'wordpress' }).lean();
    const r = row.reasons.find((x) => x.id === 'wp.release.7_3');
    assert.ok(r && r.acknowledgedAt);
    assert.equal(row.quickRunAt.getTime(), NOW + HOUR);
    assert.equal(alertsSpy.raised.length, 1);
  });

  test('an acknowledgement written during a run is never overwritten (compare and set)', async () => {
    routeWordPressFeeds();
    route(URLS.wpVersion, wpVersionBody('7.3'));
    await monitor.runProvider('wordpress');
    const orig = PublishProviderStatus.findOneAndUpdate;
    let injected = false;
    PublishProviderStatus.findOneAndUpdate = function patched(filter, ...rest) {
      if (!injected && filter && filter.rev !== undefined) {
        injected = true;
        const self = this;
        // An admin acknowledges between the run's read and its write.
        return {
          lean: async () => {
            await PublishProviderStatus.updateOne(
              { provider: 'wordpress', 'reasons.id': 'wp.release.7_3' },
              { $set: { 'reasons.$.acknowledgedAt': new Date(NOW) }, $inc: { rev: 1 } },
            );
            return orig.call(self, filter, ...rest).lean();
          },
        };
      }
      return orig.call(this, filter, ...rest);
    };
    try {
      clock += HOUR;
      const doc = await monitor.runProvider('wordpress');
      assert.equal(injected, true);
      assert.ok(doc.reasons.find((r) => r.id === 'wp.release.7_3').acknowledgedAt);
      assert.equal(doc.level, 'ok');
    } finally {
      PublishProviderStatus.findOneAndUpdate = orig;
    }
  });

  test('a check that fails on 3 daily runs in a row raises one monitor alert, cleared when it works again', async () => {
    routeWordPressFeeds();
    net.routes.set(URLS.wpVersion, { throws: true });
    // Forced runs close together never count as days.
    for (let i = 0; i < 3; i += 1) await monitor.runProvider('wordpress');
    let row = await PublishProviderStatus.findOne({ provider: 'wordpress' }).lean();
    assert.equal(row.partFailures.versions.runs, 3);
    assert.equal(row.reasons.some((r) => r.id.startsWith('monitor.')), false);

    clock += DAY;
    await monitor.runProvider('wordpress');
    clock += DAY;
    const blind = await monitor.runProvider('wordpress');
    const r = blind.reasons.find((x) => x.id === 'monitor.versions.failing');
    assert.ok(r, JSON.stringify(blind.reasons.map((x) => x.id)));
    assert.equal(r.severity, 'watch');
    assert.equal(r.title, 'The WordPress version check has failed since 2026-12-10.');
    assert.equal(blind.level, 'watch');
    assert.deepEqual(raisedKeys(), ['publish.wordpress.monitor.versions.failing']);

    clock += DAY;
    await monitor.runProvider('wordpress');
    assert.equal(alertsSpy.raised.length, 1, 'raised once');

    clock += DAY;
    route(URLS.wpVersion, fixture('wp-version-check.json'));
    const ok = await monitor.runProvider('wordpress');
    assert.equal(ok.reasons.some((x) => x.id.startsWith('monitor.')), false);
    assert.deepEqual(ok.partFailures, {});
    assert.deepEqual(alertsSpy.resolved, ['publish.wordpress.monitor.versions.failing']);
    assert.deepEqual(alertsSpy.quiet, [], 'a real recovery says so');
  });

  test('connections that break together across organizations raise connections.mass_failure', async () => {
    const [orgA, orgB, orgC] = [1, 2, 3].map(() => new mongoose.Types.ObjectId());
    let n = 0;
    const conn = (org, extra = {}) => ({
      organizationId: org, workspaceId: new mongoose.Types.ObjectId(), provider: 'hubspot', siteKey: `portal-${n += 1}`,
      authMethod: 'service_key', health: { status: 'ok', lastOkAt: new Date(NOW - HOUR) }, ...extra,
    });
    const reconnect = (org, agoMs) => conn(org, { status: 'needs_reconnect', statusReason: 'auth_failed', needsReconnectAt: new Date(NOW - agoMs), health: { status: 'error', code: 'PUBLISH_AUTH_FAILED', lastOkAt: new Date(NOW - agoMs - 6 * HOUR) } });
    await PublishConnection.create([
      reconnect(orgA, HOUR), reconnect(orgA, 2 * HOUR),
      conn(orgB, { health: { status: 'error', code: 'PUBLISH_FORBIDDEN', lastOkAt: new Date(NOW - 12 * HOUR) } }),
      conn(orgC), conn(orgC),
    ]);
    // The 10 minute check sees it, not only the daily run.
    await monitor.runQuickChecks({ force: true });
    const row = await PublishProviderStatus.findOne({ provider: 'hubspot' }).lean();
    const r = row.reasons.find((x) => x.id === 'connections.mass_failure');
    assert.ok(r, JSON.stringify(row.reasons.map((x) => x.id)));
    assert.equal(r.severity, 'action_required');
    assert.equal(r.title, '3 HubSpot connections stopped working in 24 hours, across 2 organizations.');
    assert.match(r.detail, /60% of the HubSpot connections that worked this week/);
    assert.match(r.detail, /needs reconnect \(auth_failed\) 2, PUBLISH_FORBIDDEN 1/);
    assert.equal(row.level, 'action_required');
    assert.ok(raisedKeys().includes('publish.hubspot.connections.mass_failure'));
    const daily = await monitor.runProvider('hubspot');
    assert.ok(daily.reasons.some((x) => x.id === 'connections.mass_failure'));
    assert.equal(alertsSpy.raised.filter((a) => a.key === 'publish.hubspot.connections.mass_failure').length, 1);
  });

  test('one organization, an old breakage, or a few broken sites in a big fleet are not a mass failure', async () => {
    const orgA = new mongoose.Types.ObjectId();
    const orgB = new mongoose.Types.ObjectId();
    let n = 0;
    const conn = (org, extra = {}) => ({
      organizationId: org, workspaceId: new mongoose.Types.ObjectId(), provider: 'hubspot', siteKey: `p-${n += 1}`,
      authMethod: 'service_key', health: { status: 'ok', lastOkAt: new Date(NOW - HOUR) }, ...extra,
    });
    const broken = (org) => conn(org, { status: 'needs_reconnect', needsReconnectAt: new Date(NOW - HOUR), health: { status: 'error', lastOkAt: new Date(NOW - 7 * HOUR) } });
    await PublishConnection.create([broken(orgA), broken(orgA), broken(orgA)]);
    let doc = await monitor.runProvider('hubspot');
    assert.equal(doc.reasons.some((x) => x.id === 'connections.mass_failure'), false, 'one organization');

    await PublishConnection.deleteMany({});
    await PublishConnection.create([
      broken(orgA), broken(orgA),
      conn(orgB, { status: 'needs_reconnect', needsReconnectAt: new Date(NOW - 3 * DAY) }),
      conn(orgB, { health: { status: 'error', lastOkAt: new Date(NOW - 10 * DAY) } }),
    ]);
    doc = await monitor.runProvider('hubspot');
    assert.equal(doc.reasons.some((x) => x.id === 'connections.mass_failure'), false, 'old breakages do not count');

    await PublishConnection.deleteMany({});
    await PublishConnection.create([broken(orgA), broken(orgA), broken(orgB), ...Array.from({ length: 20 }, () => conn(orgB))]);
    doc = await monitor.runProvider('hubspot');
    assert.equal(doc.reasons.some((x) => x.id === 'connections.mass_failure'), false, '3 of 23 is normal churn');
    assert.equal(alertsSpy.raised.length, 0);
  });

  test('a WordPress signal from one organization is info; sites of 2 organizations make it alert', async () => {
    routeWordPressFeeds();
    const orgA = new mongoose.Types.ObjectId();
    const [c1, c2, c3] = await PublishConnection.create([
      { organizationId: orgA, workspaceId: new mongoose.Types.ObjectId(), provider: 'wordpress', siteKey: 'a.test', authMethod: 'app_password' },
      { organizationId: orgA, workspaceId: new mongoose.Types.ObjectId(), provider: 'wordpress', siteKey: 'b.test', authMethod: 'app_password' },
      { ...ids(), provider: 'wordpress', siteKey: 'c.test', authMethod: 'app_password' },
    ]);
    await PublishSignal.create({ provider: 'wordpress', kind: 'contract_drift', key: 'drift|POST /wp/v2/posts|missing: link', value: 'missing: link', endpoint: 'POST /wp/v2/posts', count: 3, firstSeenAt: new Date(NOW - HOUR), lastSeenAt: new Date(NOW - HOUR), sampleConnectionId: c1._id, connectionIds: [c1._id, c2._id] });
    let doc = await monitor.runProvider('wordpress');
    let r = doc.reasons.find((x) => x.id.startsWith('signal.contract_drift.'));
    assert.equal(r.severity, 'info');
    assert.match(r.detail, /Only sites of one organization show it so far\. It alerts when sites of 2 organizations show it\./);
    assert.equal(doc.level, 'ok');
    assert.equal(alertsSpy.raised.length, 0);

    await PublishSignal.updateOne({ provider: 'wordpress' }, { $push: { connectionIds: c3._id } });
    clock += HOUR;
    doc = await monitor.runProvider('wordpress');
    r = doc.reasons.find((x) => x.id.startsWith('signal.contract_drift.'));
    assert.equal(r.severity, 'watch');
    assert.deepEqual(raisedKeys(), [`publish.wordpress.${r.id}`]);
  });

  test('feeds: an entry dated before the newest one is still caught, and a busy day is never cut off', async () => {
    registry.__setTestAdapter('shopify', { meta: { apiVersion: '2026-10' } });
    const cats = ['Action Required', 'GraphQL Admin API'];
    const first = rssItem({ id: 'https://shopify.dev/changelog/blog-pagination', title: 'Blog API pagination update', date: 'Thu, 10 Dec 2026 17:00:00 +0000', cats });
    route(URLS.shopifyFeed, rss([first]), { type: 'application/rss+xml' });
    const base = await monitor.runProvider('shopify');
    assert.equal(base.reasons.filter((r) => r.id.startsWith('feed.')).length, 0, 'baseline');
    assert.equal(base.feeds[0].seenIds.length, 1);

    // Shopify adds an entry with an earlier nominal time after our run.
    const late = rssItem({ id: 'https://shopify.dev/changelog/article-handle', title: 'Article handle becomes read-only in articleUpdate', date: 'Thu, 10 Dec 2026 00:00:00 +0000', cats });
    route(URLS.shopifyFeed, rss([first, late]), { type: 'application/rss+xml' });
    clock += HOUR;
    const doc = await monitor.runProvider('shopify');
    assert.deepEqual(doc.reasons.filter((r) => r.id.startsWith('feed.')).map((r) => r.title), ['Article handle becomes read-only in articleUpdate']);

    // Twelve new flagged entries in one run: ten reasons and one summary.
    const many = Array.from({ length: 12 }, (_, i) => rssItem({ id: `https://shopify.dev/changelog/a${i}`, title: `Article change number ${i}`, date: 'Wed, 09 Dec 2026 12:00:00 +0000', cats }));
    route(URLS.shopifyFeed, rss([first, late, ...many]), { type: 'application/rss+xml' });
    clock += HOUR;
    const busy = await monitor.runProvider('shopify');
    assert.equal(busy.reasons.filter((r) => /^Article change number/.test(r.title)).length, 10);
    const more = busy.reasons.find((r) => r.id.startsWith('feed.more.'));
    assert.ok(more);
    assert.equal(more.title, '2 more Shopify changelog entries were flagged.');
    assert.equal(more.severity, 'watch');
    const raisedNow = alertsSpy.raised.length;
    clock += HOUR;
    await monitor.runProvider('shopify');
    assert.equal(alertsSpy.raised.length, raisedNow, 'nothing is new on the next run');
  });

  test('one WordPress post in two feeds is one reason; an expired one closes quietly', async () => {
    routeWordPressFeeds();
    await monitor.runProvider('wordpress');
    const post = rssItem({ id: 'https://make.wordpress.org/core/?p=130001', title: 'REST API changes in WordPress 7.3', date: 'Thu, 10 Dec 2026 09:00:00 +0000' });
    route(WP_FEEDS[1], rss([post]), { type: 'application/rss+xml' });
    route(WP_FEEDS[2], rss([post]), { type: 'application/rss+xml' });
    clock += HOUR;
    const doc = await monitor.runProvider('wordpress');
    const feedReasons = doc.reasons.filter((r) => r.id.startsWith('feed.'));
    assert.equal(feedReasons.length, 1);
    assert.equal(feedReasons[0].severity, 'watch');
    assert.deepEqual(raisedKeys(), [`publish.wordpress.${feedReasons[0].id}`]);

    clock += 15 * DAY;
    route(URLS.wpVersion, fixture('wp-version-check.json'));
    const later = await monitor.runProvider('wordpress');
    assert.equal(later.reasons.some((r) => r.id === feedReasons[0].id), false);
    assert.deepEqual(alertsSpy.quiet, [`publish.wordpress.${feedReasons[0].id}`], 'an expired entry is not "clear again"');
  });
});

// ─── review 2026-12-11, monitor: alerts that must not go silent or flap ───

describe('review fixes: acknowledgements, incidents, aged-out reasons, run claims', () => {
  let clock;
  beforeEach(async () => {
    await clear();
    resetWorld();
    clock = NOW;
    monitor.__setTestDeps({ now: () => clock });
  });

  const statusBody = (indicator, description) => JSON.stringify({ page: { id: 'rig' }, status: { indicator, description } });
  const countOf = (list, key) => list.filter((k) => k === key).length;
  const wpConn = (org, n) => ({ organizationId: org, workspaceId: new mongoose.Types.ObjectId(), provider: 'wordpress', siteKey: `s${n}.test`, authMethod: 'app_password' });

  test('an info WordPress signal acknowledged before a second organization shows it alerts once one does', async () => {
    routeWordPressFeeds();
    const orgA = new mongoose.Types.ObjectId();
    const [a1, a2, b1] = await PublishConnection.create([wpConn(orgA, 1), wpConn(orgA, 2), wpConn(new mongoose.Types.ObjectId(), 3)]);
    await PublishSignal.create({ provider: 'wordpress', kind: 'contract_drift', key: 'contract_drift|POST /wp-json/wp/v2/posts|missing: link', value: 'missing: link', endpoint: 'POST /wp-json/wp/v2/posts', count: 2, firstSeenAt: new Date(NOW - HOUR), lastSeenAt: new Date(NOW - HOUR), sampleConnectionId: a1._id, connectionIds: [a1._id, a2._id] });
    let doc = await monitor.runProvider('wordpress');
    const { id } = doc.reasons.find((x) => x.id.startsWith('signal.contract_drift.'));
    assert.equal(doc.reasons.find((x) => x.id === id).severity, 'info');
    await monitor.acknowledge('wordpress', id, { userId: new mongoose.Types.ObjectId() });

    await PublishSignal.updateOne({ provider: 'wordpress' }, { $push: { connectionIds: b1._id }, $set: { lastSeenAt: new Date(NOW) } });
    clock += DAY;
    doc = await monitor.runProvider('wordpress');
    const r = doc.reasons.find((x) => x.id === id);
    assert.equal(r.severity, 'watch');
    assert.equal(r.acknowledgedAt, null, 'the acknowledgement covered the info reason only');
    assert.equal(doc.level, 'watch');
    assert.deepEqual(raisedKeys(), [`publish.wordpress.${id}`]);
  });

  test('a WordPress signal that sites of 2 organizations showed stays an alert when the last site to show it changes', async () => {
    routeWordPressFeeds();
    const orgA = new mongoose.Types.ObjectId();
    const aConns = await PublishConnection.create(Array.from({ length: 21 }, (_, i) => wpConn(orgA, i)));
    const [b1] = await PublishConnection.create([wpConn(new mongoose.Types.ObjectId(), 99)]);
    // signals.js keeps the first 20 connections: one agency's sites filled the list.
    await PublishSignal.create({ provider: 'wordpress', kind: 'deprecation', key: 'deprecation|GET /wp-json/wp/v2/posts|true', value: 'true', endpoint: 'GET /wp-json/wp/v2/posts', count: 21, firstSeenAt: new Date(NOW - HOUR), lastSeenAt: new Date(NOW - HOUR), sampleConnectionId: b1._id, connectionIds: aConns.slice(0, 20).map((c) => c._id) });
    let doc = await monitor.runProvider('wordpress');
    let r = doc.reasons.find((x) => x.id.startsWith('signal.deprecation.'));
    assert.equal(r.severity, 'watch');
    assert.equal(alertsSpy.raised.length, 1);

    // The next day the last site to show it belongs to the first organization.
    await PublishSignal.updateOne({ provider: 'wordpress' }, { $set: { sampleConnectionId: aConns[20]._id, lastSeenAt: new Date(NOW + DAY - HOUR) }, $inc: { count: 1 } });
    clock += DAY;
    doc = await monitor.runProvider('wordpress');
    r = doc.reasons.find((x) => x.id.startsWith('signal.deprecation.'));
    assert.equal(r.severity, 'watch', 'still an alert');
    assert.doesNotMatch(r.detail, /Only sites of one organization/);
    assert.equal(doc.level, 'watch');
    assert.equal(alertsSpy.raised.length, 1, 'raised once');
    assert.deepEqual(alertsSpy.resolved, [], 'no "clear again" notice');
  });

  test('a status incident that turns critical and back is one reason and one alert; minor to major alerts after an acknowledgement', async () => {
    route(URLS.webflowStatus, statusBody('major', 'Partial System Outage'));
    await monitor.runQuickChecks({ force: true });
    assert.deepEqual(raisedKeys(), ['publish.webflow.status.incident']);

    route(URLS.webflowStatus, statusBody('critical', 'Major Service Outage'));
    clock += 10 * 60 * 1000;
    await monitor.runQuickChecks({ force: true });
    let row = await PublishProviderStatus.findOne({ provider: 'webflow' }).lean();
    assert.deepEqual(row.reasons.map((x) => [x.id, x.severity]), [['status.incident', 'watch']]);
    assert.equal(row.reasons[0].title, 'Webflow reports an incident: Major Service Outage.');
    assert.equal(new Date(row.reasons[0].firstSeenAt).getTime(), NOW, 'the same incident');

    route(URLS.webflowStatus, statusBody('major', 'Partial System Outage'));
    clock += 10 * 60 * 1000;
    await monitor.runQuickChecks({ force: true });
    assert.deepEqual(raisedKeys(), ['publish.webflow.status.incident'], 'no new alert while it changes');
    assert.deepEqual(alertsSpy.resolved, [], 'no "clear again" notice while it lasts');

    route(URLS.webflowStatus, fixture('statuspage-none.json'));
    clock += 10 * 60 * 1000;
    await monitor.runQuickChecks({ force: true });
    assert.deepEqual(alertsSpy.resolved, ['publish.webflow.status.incident']);
    assert.deepEqual(alertsSpy.quiet, [], 'the end of the incident says so');

    // A minor incident is only shown. Acknowledged, then it turns major: that alerts.
    route(URLS.webflowStatus, statusBody('minor', 'Degraded Performance'));
    clock += 10 * 60 * 1000;
    await monitor.runQuickChecks({ force: true });
    await monitor.acknowledge('webflow', 'status.incident', { userId: new mongoose.Types.ObjectId() });
    route(URLS.webflowStatus, statusBody('major', 'Partial System Outage'));
    clock += 10 * 60 * 1000;
    await monitor.runQuickChecks({ force: true });
    row = await PublishProviderStatus.findOne({ provider: 'webflow' }).lean();
    assert.equal(row.reasons[0].acknowledgedAt, null);
    assert.equal(row.level, 'watch');
    assert.equal(countOf(raisedKeys(), 'publish.webflow.status.incident'), 2);
  });

  test('a mass failure nobody fixed closes quietly once it is a day old; a recovery says so', async () => {
    const [orgA, orgB] = [1, 2].map(() => new mongoose.Types.ObjectId());
    let n = 0;
    const broken = (org) => ({
      organizationId: org, workspaceId: new mongoose.Types.ObjectId(), provider: 'hubspot', siteKey: `p-${n += 1}`, authMethod: 'service_key',
      status: 'needs_reconnect', statusReason: 'auth_failed', needsReconnectAt: new Date(NOW - HOUR),
      health: { status: 'error', code: 'PUBLISH_AUTH_FAILED', lastOkAt: new Date(NOW - 2 * HOUR) },
    });
    await PublishConnection.create([broken(orgA), broken(orgA), broken(orgB), broken(orgB)]);
    const key = 'publish.hubspot.connections.mass_failure';
    await monitor.runQuickChecks({ force: true });
    assert.deepEqual(raisedKeys(), [key]);

    // Nobody reconnected. A day later the breakage is out of the 24 hour window.
    clock += DAY;
    await monitor.runQuickChecks({ force: true });
    const row = await PublishProviderStatus.findOne({ provider: 'hubspot' }).lean();
    assert.equal(row.reasons.some((x) => x.id === 'connections.mass_failure'), false);
    assert.deepEqual(alertsSpy.resolved, [key]);
    assert.deepEqual(alertsSpy.quiet, [key], 'no "clear again" while they are still broken');

    // They break again and the customers reconnect within the hour: a real recovery.
    await PublishConnection.updateMany({}, { $set: { needsReconnectAt: new Date(clock - HOUR) } });
    await monitor.runQuickChecks({ force: true });
    assert.equal(countOf(raisedKeys(), key), 2);
    await PublishConnection.updateMany({}, { $set: { status: 'connected', needsReconnectAt: null, 'health.status': 'ok', 'health.lastOkAt': new Date(clock) } });
    clock += HOUR;
    await monitor.runQuickChecks({ force: true });
    assert.deepEqual(alertsSpy.resolved, [key, key]);
    assert.deepEqual(alertsSpy.quiet, [key], 'the recovery is not quiet');
  });

  test('an error spike nobody retried closes quietly; one followed by good publishes says so', async () => {
    const orgA = new mongoose.Types.ObjectId();
    const orgB = new mongoose.Types.ObjectId();
    const job = (org, state, at) => ({
      organizationId: org, workspaceId: new mongoose.Types.ObjectId(), contentId: new mongoose.Types.ObjectId(),
      connectionId: new mongoose.Types.ObjectId(), provider: 'hubspot', action: 'publish', mode: 'publish', state,
      finishedAt: new Date(at), error: state === 'failed' ? { code: 'PUBLISH_VALIDATION', message: 'HubSpot did not accept the post.' } : undefined,
    });
    const key = 'publish.hubspot.traffic.error_spike';
    route(URLS.hubspotFeed, rss([]), { type: 'application/rss+xml' });
    // A publish that worked before the spike, then 3 failures across 2 organizations.
    await PublishJob.create([job(orgA, 'succeeded', NOW - 3 * HOUR), job(orgA, 'failed', NOW - 2 * HOUR), job(orgB, 'failed', NOW - 90 * 60 * 1000), job(orgB, 'failed', NOW - HOUR)]);
    await monitor.runProvider('hubspot');
    assert.deepEqual(raisedKeys(), [key]);

    // Customers stopped trying: a day later the failures left the window.
    clock += DAY;
    let doc = await monitor.runProvider('hubspot');
    assert.equal(doc.reasons.some((x) => x.id === 'traffic.error_spike'), false);
    assert.deepEqual(alertsSpy.quiet, [key], 'no "clear again": nothing shows it works');

    // A new spike, then a publish that works: a real "clear again" once the failures age out.
    await PublishJob.create([job(orgA, 'failed', clock - 3 * HOUR), job(orgB, 'failed', clock - 2 * HOUR), job(orgB, 'failed', clock - 2 * HOUR)]);
    await monitor.runProvider('hubspot');
    assert.equal(countOf(raisedKeys(), key), 2);
    await PublishJob.create(job(orgA, 'succeeded', clock + 30 * 60 * 1000));
    clock += 23 * HOUR;
    doc = await monitor.runProvider('hubspot');
    assert.equal(doc.reasons.some((x) => x.id === 'traffic.error_spike'), false);
    assert.deepEqual(alertsSpy.resolved, [key, key]);
    assert.deepEqual(alertsSpy.quiet, [key], 'the recovery is not quiet');
  });

  test('a quick check before the first full run: the level and its reason show, with when it ran', async () => {
    route('https://status.wix.com/api/v2/status.json', statusBody('critical', 'Major Service Outage'));
    await monitor.runQuickChecks({ force: true });
    const wix = (await monitor.overview()).providers.find((p) => p.id === 'wix');
    assert.equal(wix.neverRun, true, 'the full check has not run');
    assert.equal(wix.level, 'watch');
    assert.deepEqual(wix.reasons.map((x) => x.id), ['status.incident']);
    assert.equal(new Date(wix.quickRunAt).getTime(), NOW);
    assert.deepEqual(raisedKeys(), ['publish.wix.status.incident']);
  });

  test('one full run at a time across replicas: a fresh claim makes another run wait, a dead one is taken over', async () => {
    // Another replica claimed the run a minute ago (on the first provider's row).
    await PublishProviderStatus.create({ provider: 'wordpress', runStartedAt: new Date(NOW - 60 * 1000) });
    assert.deepEqual(await monitor.runAll({ force: true }), { ok: false, skipped: true, reason: 'running' });
    assert.deepEqual(net.calls, [], 'nothing is read twice');
    let row = await PublishProviderStatus.findOne({ provider: 'wordpress' }).lean();
    assert.equal(row.runStartedAt.getTime(), NOW - 60 * 1000, 'the other run keeps its marker');

    // That run died 16 minutes ago: this one takes over. While it runs, no
    // other run can claim, and its marker stays on every row.
    await PublishProviderStatus.updateOne({ provider: 'wordpress' }, { $set: { runStartedAt: new Date(NOW - 16 * 60 * 1000) } });
    let during = null;
    monitor.__setTestDeps({
      fetchImpl: async (url, opts) => {
        if (during === null) {
          during = {
            other: await monitor._internals.claimRun(new Date(NOW + 1000)),
            marked: await PublishProviderStatus.countDocuments({ runStartedAt: new Date(NOW) }),
          };
        }
        return fakeFetch(url, opts);
      },
    });
    const done = await monitor.runAll({ force: true });
    assert.deepEqual(done.ran, registry.PROVIDER_IDS.slice());
    assert.deepEqual(during, { other: 'held', marked: 5 });
    row = await PublishProviderStatus.findOne({ provider: 'wordpress' }).lean();
    assert.equal(row.runStartedAt, null, 'cleared at the end');
    assert.equal(await monitor._internals.claimRun(new Date(NOW + 2000)), 'claimed', 'free again');
  });

  test('"Mark as verified" during a run stays: the release is not raised again and verified keeps the new version', async () => {
    routeWordPressFeeds();
    route(URLS.wpVersion, wpVersionBody('7.3'));
    await monitor.runProvider('wordpress');
    assert.deepEqual(raisedKeys(), ['publish.wordpress.wp.release.7_3']);
    let marked = false;
    monitor.__setTestDeps({
      fetchImpl: async (url, opts) => {
        const res = await fakeFetch(url, opts);
        if (!marked && String(url) === URLS.wpVersion) {
          marked = true;
          // The admin clicks "Mark as verified" while this run reads the release.
          await monitor.markVerified('wordpress', '7.3', { userId: new mongoose.Types.ObjectId() });
        }
        return res;
      },
    });
    clock += HOUR;
    const doc = await monitor.runProvider('wordpress');
    assert.equal(marked, true);
    assert.equal(doc.reasons.some((r) => r.id === 'wp.release.7_3'), false);
    assert.deepEqual([doc.versions.verified, doc.versions.verifiedOverride, doc.level], ['7.3', '7.3', 'ok']);
    assert.equal(alertsSpy.raised.length, 1, 'not raised again');
    assert.deepEqual(alertsSpy.resolved, ['publish.wordpress.wp.release.7_3']);
  });
});

// ─── admin routes ─────────────────────────────────────────────────────────

describe('admin publishing routes', () => {
  const routes = require('../src/routes/adminPublishingRoutes');
  const { authenticateToken } = require('../src/middleware/auth');
  const validateAdmin = require('../src/middleware/validateAdmin');
  const User = require('../src/models/User');
  const AdminAuditLog = require('../src/models/AdminAuditLog');
  const Organization = require('../src/models/Organization');
  const Workspace = require('../src/models/Workspace');

  let server;
  let base;
  let adminToken;
  let userToken;
  let n = 880000;

  const tokenFor = (user) => jwt.sign({ userId: user._id.toString(), email: user.email, tokenVersion: 0 }, process.env.ACCESS_TOKEN_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
  async function addUser(email) {
    const user = await User.create({ userId: n++, email, password: 'x', name: 'T', status: 'active', verified: true, tokenVersion: 0 });
    return tokenFor(user);
  }
  async function api(method, p, { token, body } = {}) {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, body: json };
  }

  before(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/admin/publishing', routes);
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}/api/admin/publishing`;
  });
  after(async () => {
    await new Promise((r) => server.close(r));
  });
  beforeEach(async () => {
    await clear();
    resetWorld();
    process.env.ADMIN_EMAILS = 'monitor-admin@test.local';
    adminToken = await addUser('monitor-admin@test.local');
    userToken = await addUser('someone@test.local');
  });

  test('every route is behind authenticateToken then validateAdmin', () => {
    const layers = routes.stack.filter((l) => l.route);
    assert.equal(layers.length, 6);
    for (const l of layers) {
      const handles = l.route.stack.map((s) => s.handle);
      const ai = handles.indexOf(authenticateToken);
      const vi = handles.indexOf(validateAdmin);
      assert.ok(ai === 0 && vi === 1, `${l.route.path} must start with the admin gate`);
    }
  });

  test('admin allowed, non-admin 403, no token 401', async () => {
    const ok = await api('GET', '/overview', { token: adminToken });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.providers.length, 5);
    assert.deepEqual(ok.body.providers.map((p) => p.id), ['wordpress', 'webflow', 'shopify', 'hubspot', 'wix']);
    assert.equal(ok.body.providers[0].neverRun, true);
    assert.equal((await api('GET', '/overview', { token: userToken })).status, 403);
    assert.equal((await api('GET', '/overview')).status, 401);
    assert.equal((await api('POST', '/run', { token: userToken })).status, 403);
    assert.equal((await api('POST', '/providers/wordpress/verify', { token: userToken, body: { version: '7.3' } })).status, 403);
    // The gate runs before the provider check: a non-admin learns nothing.
    assert.equal((await api('GET', '/providers/nope/signals', { token: userToken })).status, 403);
    assert.equal((await api('GET', '/providers/nope/signals', { token: adminToken })).status, 400);
  });

  test('overview: connection counts and WordPress site versions', async () => {
    await PublishConnection.create([
      { ...ids(), provider: 'wordpress', siteKey: 'a.test', authMethod: 'app_password', detected: { platformVersion: '7.3' }, health: { status: 'ok' } },
      { ...ids(), provider: 'wordpress', siteKey: 'b.test', authMethod: 'app_password', detected: { platformVersion: '7.2.1' }, status: 'needs_reconnect', health: { status: 'error' } },
      { ...ids(), provider: 'wordpress', siteKey: 'c.test', authMethod: 'app_password' },
    ]);
    const r = await api('GET', '/overview', { token: adminToken });
    const wp = r.body.providers[0];
    assert.equal(wp.connections.total, 3);
    assert.equal(wp.connections.byStatus.needs_reconnect, 1);
    assert.equal(wp.connections.byHealth.error, 1);
    assert.deepEqual(wp.siteVersions, [
      { version: '7.3', count: 1, aboveVerified: true },
      { version: '7.2', count: 1, aboveVerified: false },
      { version: 'unknown', count: 1, aboveVerified: false },
    ]);
    assert.equal(wp.wordpressVersions, undefined, 'renamed to siteVersions');
    // Every provider has siteVersions and connections; only WordPress sites report a version.
    for (const p of r.body.providers.slice(1)) {
      assert.deepEqual(p.siteVersions, [], p.id);
      assert.equal(typeof p.connections.total, 'number');
    }
    // The provider id and the API we call, as the adapter names it.
    assert.equal(wp.provider, 'wordpress');
    assert.deepEqual(wp.meta, { apiLabel: 'WordPress REST API', apiVersion: 'wp/v2' });
    assert.deepEqual(r.body.providers[3].meta, { apiLabel: 'HubSpot CMS Blog Posts API', apiVersion: '2026-09' });
    // Nothing ran yet.
    assert.deepEqual([r.body.lastRunAt, r.body.lastRunOk, r.body.running], [null, null, false]);
  });

  test('overview: lastRunAt is the newest provider run, lastRunOk is false when one did not complete', async () => {
    await PublishProviderStatus.create([
      { provider: 'wix', lastRunAt: new Date(NOW - 2 * HOUR), lastRunOk: true },
      { provider: 'hubspot', lastRunAt: new Date(NOW - HOUR), lastRunOk: true },
    ]);
    let o = await monitor.overview();
    assert.deepEqual([new Date(o.lastRunAt).getTime(), o.lastRunOk], [NOW - HOUR, true]);
    await PublishProviderStatus.updateOne({ provider: 'wix' }, { $set: { lastRunOk: false } });
    o = await monitor.overview();
    assert.deepEqual([new Date(o.lastRunAt).getTime(), o.lastRunOk], [NOW - HOUR, false]);
  });

  test('a full run on another replica shows as running through its marker; a dead marker expires', async () => {
    // Another replica started a run a minute ago.
    await PublishProviderStatus.create({ provider: 'wix', runStartedAt: new Date(NOW - 60 * 1000) });
    assert.equal((await monitor.overview()).running, true);
    assert.equal(await monitor.isRunningAnywhere(), true);
    const busy = await api('POST', '/run', { token: adminToken });
    assert.deepEqual([busy.status, busy.body.running], [202, true]);
    // 16 minutes old: that run died.
    await PublishProviderStatus.updateOne({ provider: 'wix' }, { $set: { runStartedAt: new Date(NOW - 16 * 60 * 1000) } });
    assert.equal((await monitor.overview()).running, false);
    assert.equal(await monitor.isRunningAnywhere(), false);

    // A run of this process marks every row while it runs and clears its marker at the end.
    let markedDuringRun = null;
    monitor.__setTestDeps({
      fetchImpl: async (url, opts) => {
        if (markedDuringRun === null) markedDuringRun = await PublishProviderStatus.countDocuments({ runStartedAt: new Date(NOW) });
        return fakeFetch(url, opts);
      },
    });
    await monitor.runAll({ force: true });
    assert.equal(markedDuringRun, 5);
    const rows = await PublishProviderStatus.find({}).lean();
    assert.equal(rows.length, 5);
    assert.ok(rows.every((x) => !x.runStartedAt), JSON.stringify(rows.map((x) => x.runStartedAt)));
    assert.equal((await monitor.overview()).running, false);

    // A replica whose daily run finds nothing due leaves another replica's marker alone.
    await PublishProviderStatus.updateOne({ provider: 'wix' }, { $set: { runStartedAt: new Date(NOW - 60 * 1000) } });
    const idle = await monitor.runAll();
    assert.deepEqual(idle.ran, []);
    assert.equal((await monitor.overview()).running, true);
  });

  test('run, acknowledge, verify: admin actions land in AdminAuditLog', async () => {
    route(URLS.wpVersion, wpVersionBody('7.3'));
    const run = await api('POST', '/run', { token: adminToken });
    assert.equal(run.status, 200);
    assert.equal(run.body.done, true);
    const wp = run.body.overview.providers.find((p) => p.id === 'wordpress');
    assert.equal(wp.level, 'watch');
    assert.equal(wp.reasons[0].id, 'wp.release.7_3');

    const bad = await api('POST', '/providers/wordpress/acknowledge', { token: adminToken, body: { reasonId: '' } });
    assert.equal(bad.status, 400);
    const missing = await api('POST', '/providers/wordpress/acknowledge', { token: adminToken, body: { reasonId: 'nope' } });
    assert.equal(missing.status, 404);
    const ack = await api('POST', '/providers/wordpress/acknowledge', { token: adminToken, body: { reasonId: 'wp.release.7_3' } });
    assert.equal(ack.status, 200);
    assert.equal(ack.body.provider.level, 'ok');

    const badVersion = await api('POST', '/providers/wordpress/verify', { token: adminToken, body: { version: 'x' } });
    assert.equal(badVersion.status, 400);
    const notWp = await api('POST', '/providers/shopify/verify', { token: adminToken, body: { version: '2027-01' } });
    assert.equal(notWp.status, 400);
    const ver = await api('POST', '/providers/wordpress/verify', { token: adminToken, body: { version: '7.3' } });
    assert.equal(ver.status, 200);
    assert.equal(ver.body.verified, '7.3');
    assert.equal(ver.body.provider.reasons.some((r) => r.id === 'wp.release.7_3'), false);

    let rows = [];
    for (let i = 0; i < 40 && rows.length < 3; i++) {
      rows = await AdminAuditLog.find({ targetType: 'publishing' }).sort({ createdAt: 1 }).lean();
      if (rows.length < 3) await new Promise((r) => setTimeout(r, 25));
    }
    assert.deepEqual(rows.map((r) => r.action).sort(), ['admin.publishing.monitor_run', 'admin.publishing.reason_acknowledge', 'admin.publishing.version_verify']);
    const verifyRow = rows.find((r) => r.action === 'admin.publishing.version_verify');
    assert.deepEqual(verifyRow.after, { verifiedOverride: '7.3' });
    assert.equal(verifyRow.actorEmail, 'monitor-admin@test.local');
  });

  test('signals and failures lists', async () => {
    await PublishSignal.create({ provider: 'wix', kind: 'unexpected_status', key: 'k', value: 'HTTP 410', endpoint: 'GET /blog/v3/posts/:id', count: 2, lastSeenAt: new Date() });
    const sig = await api('GET', '/providers/wix/signals', { token: adminToken });
    assert.equal(sig.status, 200);
    assert.deepEqual(sig.body.signals.map((s) => [s.kind, s.value, s.count]), [['unexpected_status', 'HTTP 410', 2]]);

    const org = await Organization.collection.insertOne({ name: 'Acme Agency', slug: 'acme-agency-monitor', ownerId: new mongoose.Types.ObjectId() });
    const ws = await Workspace.collection.insertOne({ workspaceNumber: 4242, userId: new mongoose.Types.ObjectId(), organizationId: org.insertedId });
    const finishedAt = new Date(NOW - HOUR);
    const job = await PublishJob.create({
      organizationId: org.insertedId, workspaceId: ws.insertedId, contentId: new mongoose.Types.ObjectId(), connectionId: new mongoose.Types.ObjectId(), provider: 'wix', state: 'failed',
      finishedAt, error: { code: 'PUBLISH_VALIDATION', message: 'Wix did not accept the post.', providerStatus: 400 },
    });
    // An organization and a workspace that are gone read null, never an id.
    await PublishJob.create({ ...ids(), contentId: new mongoose.Types.ObjectId(), connectionId: new mongoose.Types.ObjectId(), provider: 'wix', state: 'failed', finishedAt: new Date(NOW - 2 * HOUR) });
    const all = await api('GET', '/failures?limit=5', { token: adminToken });
    assert.equal(all.status, 200);
    assert.deepEqual(all.body.failures, [
      { id: String(job._id), provider: 'wix', code: 'PUBLISH_VALIDATION', message: 'Wix did not accept the post.', organizationName: 'Acme Agency', workspaceNumber: 4242, at: finishedAt.toISOString() },
      { id: all.body.failures[1].id, provider: 'wix', code: null, message: null, organizationName: null, workspaceNumber: null, at: new Date(NOW - 2 * HOUR).toISOString() },
    ]);
    const none = await api('GET', '/failures?provider=shopify', { token: adminToken });
    assert.equal(none.body.failures.length, 0);
    assert.equal((await api('GET', '/failures?provider=nope', { token: adminToken })).status, 400);
  });
});
