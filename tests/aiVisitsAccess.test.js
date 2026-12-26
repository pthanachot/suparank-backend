/**
 * AI Visits access audit (aiv/SPEC.md section 6): the RFC 9309 robots.txt
 * parser and verdicts, llms.txt detection, robots status handling, and the
 * SSRF-guarded fetch (private addresses refused, redirects re-checked,
 * gzip decoded, body capped). No network and no database: the fetch has a
 * resolver and request seam, computeAccess a fetcher seam.
 *
 *   node --test tests/aiVisitsAccess.test.js
 */
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const { Readable } = require('stream');
const zlib = require('zlib');

const access = require('../src/services/aiVisits/access');

const verdict = (robots, token) => access.verdictFor(access.parseRobots(robots), token);

afterEach(() => access._setFetcher(null));

// ─── parser ───────────────────────────────────────────────────────────────

test('groups: consecutive user-agent lines share a group; Sitemap and Crawl-delay do not end the run', () => {
  const groups = access.parseRobots([
    '﻿# comment line',
    'Disallow: /before-any-group',
    'User-agent: GPTBot/1.0',
    'Sitemap: https://example.com/sitemap.xml',
    'USER-AGENT: ClaudeBot # trailing comment',
    'Crawl-delay: 5',
    'Disallow: /a',
    'allow: /a/b',
    '',
    'User-agent: *',
    'Disallow:',
  ].join('\r\n'));
  assert.equal(groups.length, 2);
  assert.deepEqual(groups[0].agents, ['gptbot', 'claudebot']);
  assert.deepEqual(groups[0].rules, [{ allow: false, path: '/a' }, { allow: true, path: '/a/b' }]);
  assert.deepEqual(groups[1].agents, ['*']);
  assert.deepEqual(groups[1].rules, [{ allow: false, path: '' }]);
});

test('the agent name ends at the first other sign: "GPTBot*" and "GPTBot, CCBot" are GPTBot, digits stay', () => {
  const agents = (line) => access.parseRobots(`User-agent: ${line}\nDisallow: /`)[0].agents;
  assert.deepEqual(['GPTBot*', 'GPTBot, CCBot', 'GPTBot/1.2', 'AI2Bot', '*', '* everybody', 'cohere-ai', '"x"'].map(agents), [['gptbot'], ['gptbot'], ['gptbot'], ['ai2bot'], ['*'], ['*'], ['cohere-ai'], []]);
  assert.deepEqual(verdict('User-agent: *\nDisallow: /\n\nUser-agent: GPTBot*\nAllow: /\n', 'GPTBot'), { verdict: 'allowed', rule: 'specific' });
});

test('a specific group beats the * group', () => {
  const robots = 'User-agent: *\nDisallow: /\n\nUser-agent: GPTBot\nAllow: /\n';
  assert.deepEqual(verdict(robots, 'GPTBot'), { verdict: 'allowed', rule: 'specific' });
  assert.deepEqual(verdict(robots, 'ClaudeBot'), { verdict: 'blocked', rule: 'wildcard' });
});

test('the longest matching user-agent wins; a token falls back to a shorter prefix group', () => {
  const both = 'User-agent: Applebot\nDisallow: /\n\nUser-agent: Applebot-Extended\nAllow: /\n';
  assert.deepEqual(verdict(both, 'Applebot-Extended'), { verdict: 'allowed', rule: 'specific' });
  assert.deepEqual(verdict(both, 'Applebot'), { verdict: 'blocked', rule: 'specific' });
  const onlyApplebot = 'User-agent: Applebot\nDisallow: /\n';
  assert.deepEqual(verdict(onlyApplebot, 'Applebot-Extended'), { verdict: 'blocked', rule: 'specific' });
  // Matching is case-insensitive.
  assert.deepEqual(verdict('user-agent: gptbot\ndisallow: /\n', 'GPTBot'), { verdict: 'blocked', rule: 'specific' });
});

test('groups naming the same agent are merged', () => {
  const robots = 'User-agent: GPTBot\nDisallow: /x\n\nUser-agent: *\nAllow: /\n\nUser-agent: GPTBot\nDisallow: /\n';
  assert.deepEqual(verdict(robots, 'GPTBot'), { verdict: 'blocked', rule: 'specific' });
});

test('Disallow: / blocks; Allow wins a tie of the same length', () => {
  assert.deepEqual(verdict('User-agent: *\nDisallow: /\n', 'GPTBot'), { verdict: 'blocked', rule: 'wildcard' });
  // Same length: Allow wins, and the Disallow still narrows other paths -> partial.
  assert.deepEqual(verdict('User-agent: *\nDisallow: /\nAllow: /\n', 'GPTBot'), { verdict: 'partial', rule: 'wildcard' });
  assert.equal(access.isAllowed([{ allow: false, path: '/' }, { allow: true, path: '/' }], '/page'), true);
});

test('longest rule wins inside a group, with * and $ patterns', () => {
  const rules = access.parseRobots('User-agent: *\nDisallow: /\nAllow: /$\nDisallow: /*.pdf$\nAllow: /docs/\n')[0].rules;
  assert.equal(access.isAllowed(rules, '/'), true, 'Allow: /$ (2) beats Disallow: / (1)');
  assert.equal(access.isAllowed(rules, '/about'), false);
  assert.equal(access.isAllowed(rules, '/docs/guide'), true);
  assert.equal(access.isAllowed(rules, '/docs/guide.pdf'), false, 'the longer pdf rule wins');
  assert.deepEqual(verdict('User-agent: *\nDisallow: /*\n', 'GPTBot'), { verdict: 'blocked', rule: 'wildcard' });
  assert.deepEqual(verdict('User-agent: *\nDisallow: /$\n', 'GPTBot'), { verdict: 'blocked', rule: 'wildcard' });
  // Regex characters in a path are literals.
  assert.equal(access.isAllowed([{ allow: false, path: '/a+b(c)' }], '/a+b(c)/x'), false);
  assert.equal(access.isAllowed([{ allow: false, path: '/a.b' }], '/axb'), true);
});

test('path-only rules give partial; an empty Disallow allows everything', () => {
  assert.deepEqual(verdict('User-agent: GPTBot\nDisallow: /private/\n', 'GPTBot'), { verdict: 'partial', rule: 'specific' });
  assert.deepEqual(verdict('User-agent: GPTBot\nDisallow:\n', 'GPTBot'), { verdict: 'allowed', rule: 'specific' });
  assert.deepEqual(verdict('User-agent: GPTBot\nCrawl-delay: 10\n', 'GPTBot'), { verdict: 'allowed', rule: 'specific' });
});

test('no matching group and no * group: allowed with rule none', () => {
  assert.deepEqual(verdict('User-agent: Bingbot\nDisallow: /\n', 'GPTBot'), { verdict: 'allowed', rule: 'none' });
  assert.deepEqual(verdict('', 'GPTBot'), { verdict: 'allowed', rule: 'none' });
});

// ─── computeAccess ────────────────────────────────────────────────────────

function fakeFetcher(map) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts });
    const r = map[url];
    if (!r) return { status: 404, body: 'not found', contentType: 'text/html', truncated: false, url };
    if (r instanceof Error) throw r;
    return { status: r.status, body: r.body || '', contentType: r.contentType || 'text/plain', truncated: false, url };
  };
  fn.calls = calls;
  return fn;
}

const SITE = { _id: '000000000000000000000001', host: 'example.com' };

test('computeAccess: verdict per robots token, robots-only rows, llms.txt found', async () => {
  const fetcher = fakeFetcher({
    'https://example.com/robots.txt': { status: 200, body: 'User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nDisallow: /admin/\n\nUser-agent: Google-Extended\nDisallow: /\n' },
    'https://example.com/llms.txt': { status: 200, body: '# Example\n> A site.\n' },
  });
  access._setFetcher(fetcher);
  const a = await access.computeAccess(SITE, { now: new Date('2026-12-16T00:00:00Z') });
  assert.equal(a.robots.found, true);
  assert.equal(a.robots.status, 200);
  assert.equal(a.robots.error, null);
  assert.deepEqual(a.llms, { url: 'https://example.com/llms.txt', status: 200, found: true });
  assert.deepEqual(a.verdicts.gptbot, { verdict: 'blocked', rule: 'specific' });
  assert.deepEqual(a.verdicts.claudebot, { verdict: 'partial', rule: 'wildcard' });
  assert.deepEqual(a.verdicts['google-extended'], { verdict: 'blocked', rule: 'specific' });
  assert.ok(a.verdicts['applebot-extended'], 'robots-only Applebot-Extended row');
  assert.ok(!Object.keys(a.verdicts).some((k) => k.includes('.') || k.startsWith('$')), 'safe Mongo keys');
  // Both files fetched with a browser user agent, 8 s, 512 KB.
  assert.equal(fetcher.calls.length, 2);
  for (const c of fetcher.calls) {
    assert.equal(c.opts.timeoutMs, 8000);
    assert.equal(c.opts.maxBytes, 512 * 1024);
    assert.match(c.opts.userAgent, /^Mozilla\/5\.0 .*Chrome/);
  }
});

test('computeAccess: robots.txt 404 allows everything; an HTML llms.txt is not found', async () => {
  access._setFetcher(fakeFetcher({
    'https://example.com/llms.txt': { status: 200, body: '<!doctype html><html><body>Not here</body></html>', contentType: 'text/html; charset=utf-8' },
  }));
  const a = await access.computeAccess(SITE);
  assert.equal(a.robots.status, 404);
  assert.equal(a.robots.found, false);
  assert.equal(a.robots.error, null);
  assert.ok(Object.values(a.verdicts).every((v) => v.verdict === 'allowed' && v.rule === 'none'));
  assert.equal(a.llms.found, false);
  assert.equal(a.llms.status, 200);
});

const DASHES = new RegExp(`[${String.fromCharCode(8211, 8212)}]`);
const allUnknown = (a) => Object.values(a.verdicts).length > 0
  && Object.values(a.verdicts).every((v) => v.verdict === 'unknown' && v.rule === 'none');

test('C11: an unreadable robots.txt (5xx, timeout, DNS, firewall 401/403/429, odd redirect) gives "unknown", never a guessed verdict', async () => {
  access._setFetcher(fakeFetcher({ 'https://example.com/robots.txt': { status: 503, body: 'busy' } }));
  const down = await access.computeAccess(SITE);
  assert.ok(allUnknown(down), 'a 5xx is not "every bot blocked"');
  assert.equal(down.unreadable, true);
  assert.equal(down.robots.found, false);
  assert.equal(down.robots.status, 503);
  assert.match(down.robots.error, /error 503/);
  assert.ok(!DASHES.test(down.robots.error));

  for (const err of [
    new access.FetchError('DNS', 'We could not find this website. Check the address.'),
    new access.FetchError('TIMEOUT', 'The website did not answer in time.'),
    new access.FetchError('REDIRECTS', 'The website redirects too many times.'),
  ]) {
    access._setFetcher(fakeFetcher({ 'https://example.com/robots.txt': err }));
    const failed = await access.computeAccess(SITE);
    assert.equal(failed.robots.status, null);
    assert.match(failed.robots.error, /could not load robots\.txt/);
    assert.ok(failed.robots.error.includes(err.message));
    assert.ok(allUnknown(failed), `${err.code}: not "every bot allowed"`);
    assert.equal(failed.unreadable, true);
  }

  // Bot protection answering our check (not the file): unknown, with a hint.
  for (const status of [401, 403, 429]) {
    access._setFetcher(fakeFetcher({ 'https://example.com/robots.txt': { status, body: 'Just a moment...' } }));
    const refused = await access.computeAccess(SITE);
    assert.ok(allUnknown(refused), `status ${status}`);
    assert.equal(refused.robots.found, false);
    assert.match(refused.robots.error, new RegExp(`status ${status}\\. A firewall or bot protection may have blocked our check\\.`));
    assert.ok(!DASHES.test(refused.robots.error));
  }

  // A redirect without a Location we could follow.
  access._setFetcher(fakeFetcher({ 'https://example.com/robots.txt': { status: 302, body: '' } }));
  const odd = await access.computeAccess(SITE);
  assert.ok(allUnknown(odd));
  assert.match(odd.robots.error, /redirects/);
});

test('C11: 404, 410 and other plain 4xx mean no robots.txt (allowed, no error); a soft 404 web page is allowed with a note', async () => {
  for (const status of [404, 410, 400]) {
    access._setFetcher(fakeFetcher({ 'https://example.com/robots.txt': { status, body: 'nope' } }));
    const none = await access.computeAccess(SITE);
    assert.equal(none.unreadable, false);
    assert.equal(none.robots.error, null, `status ${status}`);
    assert.ok(Object.values(none.verdicts).every((v) => v.verdict === 'allowed' && v.rule === 'none'));
  }
  // A web page served as robots.txt (soft 404) is not a robots file, and
  // bots get that same page: allowed, with a note.
  access._setFetcher(fakeFetcher({ 'https://example.com/robots.txt': { status: 200, body: '<html><body>Home</body></html>', contentType: 'text/html' } }));
  const soft = await access.computeAccess(SITE);
  assert.equal(soft.robots.found, false);
  assert.equal(soft.unreadable, false);
  assert.match(soft.robots.error, /web page/);
  assert.ok(Object.values(soft.verdicts).every((v) => v.verdict === 'allowed'));
});

// ─── hostile robots.txt (C1) ──────────────────────────────────────────────

/** The old regex matcher, as a reference for short patterns only. */
function regexMatches(pattern, path) {
  const anchored = pattern.endsWith('$');
  const body = (anchored ? pattern.slice(0, -1) : pattern)
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${body}${anchored ? '$' : ''}`).test(path);
}

test('C1: the linear matcher agrees with the regex reference on * and $ patterns', () => {
  const patterns = ['', '/', '*', '**', '/*', '/**', '*/', '$', '/$', '*$', '/*$', '/a', '/a$', '/a*', '/a*$', '/*.pdf$', '/*.pdf',
    '*x', '***x', '/a*b*c', '/a**b', '/a*b$', '/a$b', '/a.b', '/a+b(c)', '/docs/', '/docs/*/print$', '/*?*', '/aa*aa$', '*a*a*a*a'];
  const paths = ['/', '/a', '/ab', '/abc', '/axbxc', '/a$b', '/a.b', '/axb', '/a+b(c)/x', '/docs/', '/docs/guide.pdf', '/x.pdf?y',
    '/docs/v1/print', '/docs/v1/print/more', '/?q=1', '/aaa', '/aaaa', '/aaaaa', '/xa'];
  for (const p of patterns) {
    for (const path of paths) {
      assert.equal(access.patternMatches(p, path), regexMatches(p, path), `${JSON.stringify(p)} vs ${path}`);
    }
  }
});

test('C1: an 18,000 star rule and 2,000 star heavy rules are audited in under 1 s, with the right verdicts', async () => {
  const lines = ['User-agent: *', `Disallow: ${'*'.repeat(18000)}x`];
  for (let i = 0; i < 2000; i += 1) lines.push(`Disallow: ${'*'.repeat(60)}x${i}`);
  lines.push('', 'User-agent: GPTBot', `Allow: ${'*'.repeat(18000)}y`, 'Disallow: /');
  const body = lines.join('\n');
  assert.ok(body.length < 512 * 1024, 'fits the 512 KB fetch cap');
  access._setFetcher(fakeFetcher({ 'https://example.com/robots.txt': { status: 200, body } }));
  const started = process.hrtime.bigint();
  const a = await access.computeAccess(SITE);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(ms < 1000, `the audit took ${Math.round(ms)} ms`);
  assert.equal(a.robots.found, true);
  // "*...*x" never matches "/", but it is a Disallow: partial for the * group.
  assert.deepEqual(a.verdicts.claudebot, { verdict: 'partial', rule: 'wildcard' });
  assert.deepEqual(a.verdicts.gptbot, { verdict: 'blocked', rule: 'specific' });
  assert.ok(Object.keys(a.verdicts).length > 20, 'every robots token got a verdict');
});

test('C1: rule values are capped (star runs collapse first) and reading stops after the rule and user-agent caps', () => {
  const stars = access.parseRobots(`User-agent: *\nDisallow: ${'*'.repeat(18000)}x\n`)[0].rules[0];
  assert.deepEqual(stars, { allow: false, path: '*x' });
  const long = access.parseRobots(`User-agent: *\nDisallow: /${'ab*'.repeat(3000)}\n`)[0].rules[0];
  assert.equal(long.path.length, access.MAX_RULE_PATH);
  assert.ok(long.path.startsWith('/ab*ab*'));
  // Short values are kept as written (the longest match counts their length).
  assert.deepEqual(access.parseRobots('User-agent: *\nDisallow: /**\n')[0].rules[0], { allow: false, path: '/**' });

  // The line caps only guard callers that pass more than a fetched file can
  // hold (512 KB, at least 7 bytes per rule line).
  assert.ok(access.MAX_RULES * 7 > 512 * 1024, 'the rule cap is above what a fetched file can reach');
  assert.ok(access.MAX_AGENT_LINES * 7 > 512 * 1024, 'the user-agent cap too');
  const over = ['User-agent: *'];
  for (let i = 0; i < access.MAX_RULES; i += 1) over.push(`Disallow: /p${i}`);
  over.push('', 'User-agent: GPTBot', 'Disallow: /');
  const capped = access.parseRobots(over.join('\n'));
  assert.equal(capped.length, 1, 'nothing after the rule cap is read');
  assert.equal(capped[0].rules.length, access.MAX_RULES);
});

test('V1-1: a large real robots.txt is read to the end (AI bot blocks are usually appended last)', () => {
  // About 250 KB: 10,001 rules for everyone, then a GPTBot block.
  const big = ['User-agent: *'];
  for (let i = 0; i <= 10000; i += 1) big.push(`Disallow: /old-section-${i}/`);
  big.push('', 'User-agent: GPTBot', 'Disallow: /');
  const groups = access.parseRobots(big.join('\n'));
  assert.equal(groups.length, 2);
  assert.deepEqual(access.verdictFor(groups, 'GPTBot'), { verdict: 'blocked', rule: 'specific' });

  // One group of 10,005 user-agent lines that ends in Disallow: / blocks them all.
  const agents = [];
  for (let i = 0; i < 10005; i += 1) agents.push(`User-agent: ${i === 0 ? 'GPTBot' : `bot${i}`}`);
  agents.push('Disallow: /');
  const one = access.parseRobots(agents.join('\n'));
  assert.equal(one[0].agents.length, 10005);
  assert.equal(one[0].rules.length, 1);
  assert.deepEqual(access.verdictFor(one, 'GPTBot'), { verdict: 'blocked', rule: 'specific' });
});

test('C1: verdictsFor reads each group once and gives the same answers as verdictFor', () => {
  const groups = access.parseRobots([
    'User-agent: *', 'Disallow: /private/',
    'User-agent: GPTBot', 'User-agent: ClaudeBot', 'Disallow: /',
    'User-agent: Applebot', 'Allow: /', 'Disallow: /x',
  ].join('\n'));
  const tokens = ['gptbot', 'claudebot', 'applebot', 'applebot-extended', 'perplexitybot', 'ccbot'];
  const all = access.verdictsFor(groups, tokens);
  for (const t of tokens) assert.deepEqual(all[t], access.verdictFor(groups, t), t);
  assert.deepEqual(all.gptbot, { verdict: 'blocked', rule: 'specific' });
  assert.deepEqual(all['applebot-extended'], { verdict: 'partial', rule: 'specific' });
  assert.deepEqual(all.ccbot, { verdict: 'partial', rule: 'wildcard' });
  // Separate objects per token (stored as Mongo subdocuments).
  assert.notEqual(all.perplexitybot, all.ccbot);
});

// ─── getAccess: cache, claim and the never-run audit (C10, C11) ───────────

const AiVisitSite = require('../src/models/AiVisitSite');
const query = require('../src/services/aiVisits/query');

/** Stubs the model calls getAccess makes; restores them after the test. */
function stubSiteModel(t, { claim = { _id: SITE._id }, failSave = false } = {}) {
  const calls = { claims: [], updates: [] };
  const orig = {
    findOneAndUpdate: AiVisitSite.findOneAndUpdate,
    updateOne: AiVisitSite.updateOne,
    botHits28d: query.botHits28d,
  };
  AiVisitSite.findOneAndUpdate = (filter, update) => {
    calls.claims.push({ filter, update });
    return { select: () => ({ lean: async () => claim }) };
  };
  AiVisitSite.updateOne = async (filter, update) => {
    calls.updates.push({ filter, update });
    if (failSave && calls.updates.length === 1) throw new Error('write failed');
    return { acknowledged: true };
  };
  query.botHits28d = async () => new Map([['gptbot', 3]]);
  t.after(() => {
    AiVisitSite.findOneAndUpdate = orig.findOneAndUpdate;
    AiVisitSite.updateOne = orig.updateOne;
    query.botHits28d = orig.botHits28d;
  });
  return calls;
}

const NOW = new Date('2026-12-16T12:00:00.000Z');
const minutesAgo = (m) => new Date(NOW.getTime() - m * 60 * 1000);

test('C10: a GET that loses the claim before the first audit gets checkedAt null, not stale, no bots (the UI waits)', async (t) => {
  const calls = stubSiteModel(t, { claim: null });
  const site = { ...SITE, workspaceId: 'ws1', access: null, accessCheckedAt: new Date(NOW.getTime() - 5000) };
  const r = await access.getAccess(site, { now: NOW });
  assert.equal(r.checkedAt, null);
  assert.equal(r.stale, false, 'an audit that never ran is not "more than a day old"');
  assert.equal(r.canRefresh, false);
  assert.deepEqual(r.bots, []);
  assert.deepEqual(r.robots, { url: 'https://example.com/robots.txt', status: null, found: false, error: null });
  // The claim frees itself 30 s after a compute died when there is no audit yet.
  const or = calls.claims[0].filter.$or;
  assert.deepEqual(or[2], { access: null, accessCheckedAt: { $lte: new Date(NOW.getTime() - access.FIRST_CLAIM_LEASE_MS) } });
  // A refresh inside that lease is told to wait the lease, not 10 minutes.
  await assert.rejects(access.getAccess(site, { now: NOW, force: true }), (err) => {
    assert.equal(err.status, 429);
    assert.equal(err.code, 'AIV_RATE_LIMITED');
    assert.equal(err.extra.retryAfter, 25);
    assert.equal(err.message, 'You can check again in 1 minute.');
    return true;
  });
});

test('C10: a GET that loses the claim with an old audit serves it as stale', async (t) => {
  stubSiteModel(t, { claim: null });
  access._setFetcher(fakeFetcher({ 'https://example.com/robots.txt': { status: 200, body: 'User-agent: GPTBot\nDisallow: /\n' } }));
  const old = await access.computeAccess(SITE, { now: new Date(NOW.getTime() - 25 * 3600 * 1000) });
  const r = await access.getAccess({ ...SITE, workspaceId: 'ws1', access: old, accessCheckedAt: minutesAgo(1) }, { now: NOW });
  assert.equal(r.stale, true);
  assert.ok(r.checkedAt);
  assert.equal(r.canRefresh, false);
  const gpt = r.bots.find((b) => b.id === 'gptbot');
  assert.equal(gpt.verdict, 'blocked');
  assert.equal(gpt.note, 'Blocked but still visiting');
});

test('C10: a compute that fails gives the claim back and rethrows (the site is not locked for 10 minutes)', async (t) => {
  const calls = stubSiteModel(t, { failSave: true });
  access._setFetcher(fakeFetcher({ 'https://example.com/robots.txt': { status: 200, body: 'User-agent: *\nDisallow:\n' } }));
  const before = minutesAgo(30);
  await assert.rejects(access.getAccess({ ...SITE, workspaceId: 'ws1', access: null, accessCheckedAt: before }, { now: NOW }), /write failed/);
  assert.equal(calls.claims.length, 1);
  assert.equal(calls.updates.length, 2, 'the failed save, then the release');
  assert.deepEqual(calls.updates[1].filter, { _id: SITE._id, accessCheckedAt: NOW });
  assert.deepEqual(calls.updates[1].update, { $set: { accessCheckedAt: before } });

  // Never claimed before: the release clears it.
  const again = stubSiteModel(t, { failSave: true });
  await assert.rejects(access.getAccess({ ...SITE, workspaceId: 'ws1', access: null, accessCheckedAt: null }, { now: NOW }), /write failed/);
  assert.deepEqual(again.updates[1].update, { $set: { accessCheckedAt: null } });
});

test('C11: an unreadable audit is cached 1 hour, a readable one 24 hours; unknown rows never say "blocked but still visiting"', async (t) => {
  const calls = stubSiteModel(t, { claim: null });
  access._setFetcher(fakeFetcher({ 'https://example.com/robots.txt': { status: 503, body: 'busy' } }));
  const down = await access.computeAccess(SITE, { now: minutesAgo(30) });
  const fresh = await access.getAccess({ ...SITE, workspaceId: 'ws1', access: down, accessCheckedAt: minutesAgo(30) }, { now: NOW });
  assert.equal(calls.claims.length, 0, 'served from the cache');
  assert.equal(fresh.stale, false);
  assert.equal(fresh.canRefresh, true);
  assert.equal(fresh.robots.error.includes('503'), true);
  const gpt = fresh.bots.find((b) => b.id === 'gptbot');
  assert.equal(gpt.verdict, 'unknown');
  assert.equal(gpt.rule, 'none');
  assert.equal(gpt.hits28d, 3);
  assert.equal(gpt.note, null);
  assert.ok(fresh.bots.every((b) => b.verdict === 'unknown'));

  const downOld = await access.computeAccess(SITE, { now: minutesAgo(61) });
  await access.getAccess({ ...SITE, workspaceId: 'ws1', access: downOld, accessCheckedAt: minutesAgo(61) }, { now: NOW });
  assert.equal(calls.claims.length, 1, 'over 1 hour: computed again');

  access._setFetcher(fakeFetcher({ 'https://example.com/robots.txt': { status: 200, body: 'User-agent: *\nDisallow:\n' } }));
  const okOld = await access.computeAccess(SITE, { now: minutesAgo(120) });
  const served = await access.getAccess({ ...SITE, workspaceId: 'ws1', access: okOld, accessCheckedAt: minutesAgo(120) }, { now: NOW });
  assert.equal(calls.claims.length, 1, 'a readable audit stays fresh for 24 hours');
  assert.equal(served.stale, false);
});

// ─── the guarded fetch ────────────────────────────────────────────────────

test('fetch: private, loopback and metadata addresses are refused before any request', async () => {
  let requested = 0;
  const httpRequest = () => { requested += 1; throw new Error('must not be called'); };
  for (const url of ['https://127.0.0.1/robots.txt', 'https://localhost/robots.txt', 'https://10.0.0.5/', 'https://[::1]/', 'https://169.254.169.254/latest']) {
    await assert.rejects(access._defaultFetch(url, { httpRequest }), (err) => err instanceof access.FetchError && err.code === 'BLOCKED', url);
  }
  // A public name that resolves to a private address is refused too.
  const resolver = async () => [{ address: '192.168.1.10', family: 4 }];
  await assert.rejects(access._defaultFetch('https://evil.example/robots.txt', { resolver, httpRequest }), (err) => err.code === 'BLOCKED');
  const noDns = async () => { throw new Error('ENOTFOUND'); };
  await assert.rejects(access._defaultFetch('https://nowhere.example/', { resolver: noDns, httpRequest }), (err) => err.code === 'DNS');
  assert.equal(requested, 0);
});

/** A fake http(s).request: answers per path, records the options. */
function fakeHttp(routes) {
  const calls = [];
  const fn = (opts, cb) => {
    const req = new EventEmitter();
    req.end = () => {
      calls.push(opts);
      const r = routes[opts.path] || { status: 404, body: '' };
      const body = Buffer.isBuffer(r.body) ? r.body : Buffer.from(r.body || '');
      const res = Readable.from([body]);
      res.statusCode = r.status;
      res.headers = r.headers || {};
      setImmediate(() => cb(res));
    };
    return req;
  };
  fn.calls = calls;
  return fn;
}

test('fetch: follows redirects through the guard, decodes gzip, caps the body, pins the lookup', async () => {
  const resolver = async () => [{ address: '93.184.216.34', family: 4 }];
  const httpRequest = fakeHttp({
    '/robots.txt': { status: 301, headers: { location: '/robots2.txt' } },
    '/robots2.txt': { status: 200, headers: { 'content-encoding': 'gzip', 'content-type': 'text/plain' }, body: zlib.gzipSync('User-agent: *\nDisallow: /x\n') },
    '/big': { status: 200, body: 'a'.repeat(5000) },
  });
  const r = await access._defaultFetch('https://example.com/robots.txt', { resolver, httpRequest, userAgent: 'TestUA' });
  assert.equal(r.status, 200);
  assert.equal(r.body, 'User-agent: *\nDisallow: /x\n');
  assert.equal(r.url, 'https://example.com/robots2.txt');
  assert.equal(httpRequest.calls.length, 2);
  for (const c of httpRequest.calls) {
    assert.equal(c.headers['User-Agent'], 'TestUA');
    assert.equal(typeof c.lookup, 'function', 'the socket uses the checked addresses only');
    assert.equal(c.agent, false);
  }
  const big = await access._defaultFetch('https://example.com/big', { resolver, httpRequest, maxBytes: 1000 });
  assert.equal(big.body.length, 1000);
  assert.equal(big.truncated, true);

  const loop = fakeHttp({ '/a': { status: 302, headers: { location: '/a' } } });
  await assert.rejects(access._defaultFetch('https://example.com/a', { resolver, httpRequest: loop, maxRedirects: 3 }), (err) => err.code === 'REDIRECTS');
  assert.equal(loop.calls.length, 4);

  // A redirect to a private address is refused at the next hop.
  const pivot = fakeHttp({ '/go': { status: 302, headers: { location: 'http://127.0.0.1/admin' } } });
  await assert.rejects(access._defaultFetch('https://example.com/go', { resolver, httpRequest: pivot }), (err) => err.code === 'BLOCKED');
});
