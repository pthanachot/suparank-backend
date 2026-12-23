'use strict';

/**
 * AI Audits: can AI search tools read this website, and does it say what an
 * assistant needs? (aud/SPEC.md section 5, aud/maps/site-readiness.md 3, 4)
 *
 * Plain GET requests, about ten, no model. Stores ids and small facts only:
 * siteCopy.js makes the sentences, so wording can change without a new scan.
 *
 * Two rules everywhere: what we could not check is 'unknown', never a fault
 * of the site, and a block page is never read as the site.
 */

const { parseRobots, selectGroup, isAllowed, verdictsFor } = require('../aiVisits/access');
const { registrableDomain, _internals: { parseSitemapXml, classifyRobotsSitemapLines } } = require('../sitemapCrawlerService');
const { auditFetch } = require('./siteFetch');
const { readOptions, finishPage, mentions, scriptsDiffer, textVerdict, latestDate, robotsFix } = require('./siteRules');
const { readPageApart, PAGE_MS } = require('./sitePageThread');

const DEADLINE_MS = 30 * 1000;
const CALL_MS = 10 * 1000;
const SMALL_CALL_MS = 8 * 1000;
const RETRY_WAIT_MS = 2 * 1000;
const TEXT_BYTES = 512 * 1024;
const SITEMAP_BYTES = 2 * 1024 * 1024;
const MAX_SITEMAP_ENTRIES = 1000;
const MAX_CODE_CHARS = 3000;

// The one AI user agent AI Visits knows as a probe and drops. Any other fake
// bot name would be counted as an AI visit on sites that run our tracker.
const PROBE_UA = 'GPTBot/1.0 (+https://openai.com/gptbot)';

/** Robots tokens with their official spelling. */
const SEARCH_BOTS = { 'oai-searchbot': 'OAI-SearchBot', 'claude-searchbot': 'Claude-SearchBot', perplexitybot: 'PerplexityBot', googlebot: 'Googlebot', bingbot: 'Bingbot' };
const LIVE_BOTS = { 'chatgpt-user': 'ChatGPT-User', 'claude-user': 'Claude-User', 'perplexity-user': 'Perplexity-User', 'google-extended': 'Google-Extended' };
const TRAINING_BOTS = { gptbot: 'GPTBot', claudebot: 'ClaudeBot', ccbot: 'CCBot', 'applebot-extended': 'Applebot-Extended', 'meta-externalagent': 'meta-externalagent', bytespider: 'Bytespider' };

/** Order of the list in the report. weight 0 = information, never counted. */
const CHECKS = [
  { id: 'search_bots', group: 'access', severity: 'critical', weight: 18 },
  { id: 'live_bots', group: 'access', severity: 'medium', weight: 5 },
  { id: 'firewall', group: 'access', severity: 'high', weight: 10 },
  { id: 'indexable', group: 'access', severity: 'critical', weight: 12 },
  { id: 'https', group: 'access', severity: 'high', weight: 4 },
  { id: 'readable_text', group: 'content', severity: 'critical', weight: 14 },
  { id: 'service_place', group: 'content', severity: 'medium', weight: 8 },
  { id: 'page_basics', group: 'content', severity: 'medium', weight: 7 },
  { id: 'questions', group: 'content', severity: 'medium', weight: 5 },
  { id: 'trust', group: 'trust', severity: 'medium', weight: 6 },
  { id: 'business_schema', group: 'trust', severity: 'medium', weight: 4 },
  { id: 'freshness', group: 'trust', severity: 'low', weight: 2 },
  { id: 'sitemap', group: 'access', severity: 'low', weight: 3 },
  { id: 'canonical', group: 'access', severity: 'low', weight: 2 },
  { id: 'training_bots', group: 'info', severity: 'info', weight: 0 },
  { id: 'llms_txt', group: 'info', severity: 'info', weight: 0 },
];
const BLOCKERS = ['search_bots', 'indexable', 'readable_text'];

const answered = (r) => !!r && !r.error;
const readable = (r) => answered(r) && r.ok && r.html;

/** The homepage: https, the www twin, then http. The first real answer wins. */
async function openHome(get, host, path, wait) {
  const twin = host.startsWith('www.') ? host.slice(4) : `www.${host}`;
  const usable = (r) => answered(r) && (r.status < 500 || !!r.vendor);
  const first = await get(`https://${host}${path}`);
  if (usable(first)) return { page: first, https: first };
  const second = await get(`https://${twin}${path}`);
  if (usable(second)) return { page: second, https: second };
  // One quiet moment is not a broken site: ask once more before giving up.
  let again = null;
  if (!first.error || first.error === 'NETWORK') {
    await wait(RETRY_WAIT_MS);
    again = await get(`https://${host}${path}`);
    if (usable(again)) return { page: again, https: again };
  }
  const tls = first.error === 'DNS' ? second : first;
  if (tls.error === 'DNS' || tls.error === 'BLOCKED') return { page: tls, https: tls };
  const plain = await get(`http://${host}${path}`);
  if (usable(plain)) return { page: plain, https: tls };
  return { page: plain.error === 'CERT' || tls.error === 'CERT' ? { ...tls, error: 'CERT' } : tls, https: tls };
}

function stateOf(page) {
  if (readable(page)) return { state: 'ok', reason: null };
  if (page.error) {
    const reason = page.error === 'BLOCKED' ? 'DNS' : page.error;
    return { state: 'unreachable', reason };
  }
  if (page.refused) return { state: 'blocked', reason: page.vendor ? 'BOT_PROTECTION' : 'REFUSED' };
  return { state: 'unreachable', reason: page.status >= 500 ? 'NETWORK' : 'NOT_HTML' };
}

/** robots.txt as { known, groups, managed, lines }. A file we could not read is unknown, no file is "all allowed". */
function readRobots(r) {
  if (!answered(r) || r.vendor || r.status >= 500 || [401, 403, 429].includes(r.status)) return { known: false, groups: [], managed: false, lines: [] };
  if (r.status < 200 || r.status >= 300 || r.html) return { known: true, groups: [], managed: false, lines: [] };
  return {
    known: true,
    groups: parseRobots(r.body),
    managed: /cloudflare managed/i.test(r.body),
    lines: r.body.split(/\r\n|\r|\n/).map((l) => /^\s*sitemap\s*:\s*(\S+)/i.exec(l)).filter(Boolean).map((m) => m[1]).slice(0, 20),
  };
}

function blockedBots(robots, bots, path) {
  const verdicts = verdictsFor(robots.groups, Object.keys(bots));
  return Object.keys(bots).filter((t) => (path === '/'
    ? verdicts[t].verdict === 'blocked'
    : !isAllowed(selectGroup(robots.groups, t).rules, path))).map((t) => bots[t]);
}

function codeFor(robots, names) {
  let code = robotsFix(robots.groups, names);
  if (code.length > MAX_CODE_CHARS) code = code.slice(0, code.lastIndexOf('\n', MAX_CODE_CHARS));
  return code;
}

/** The sitemap: robots.txt lines first, then the usual places, one at a time until one works. */
async function findSitemap(get, origin, robots) {
  const listed = classifyRobotsSitemapLines(robots.lines, origin).valid.slice(0, 2);
  const usual = ['/sitemap.xml', '/sitemap_index.xml', '/wp-sitemap.xml'].map((p) => origin + p);
  const out = { status: 'warn', listed: listed.length > 0, urls: [], lastmods: [] };
  const read = (r) => {
    const entries = [];
    const parsed = parseSitemapXml(r.body, { onEntry: (e) => { entries.push(e); return entries.length < MAX_SITEMAP_ENTRIES; } });
    out.urls = entries.map((e) => e.loc);
    out.lastmods = entries.map((e) => e.lastmod).filter(Boolean);
    return parsed;
  };
  for (const url of [...new Set([...listed, ...usual])].slice(0, 4)) {
    const r = await get(url, { maxBytes: SITEMAP_BYTES, timeoutMs: SMALL_CALL_MS, accept: 'application/xml,text/xml;q=0.9,*/*;q=0.5' });
    if (!answered(r) || r.refused || r.status >= 500) {
      out.status = 'unknown';
      if (r.error === 'TIMEOUT') break;
      continue;
    }
    if (r.status !== 200) continue;
    if (/\.gz($|\?)/i.test(r.url) || /gzip/.test(r.type)) return { ...out, status: 'pass' };
    const parsed = read(r);
    if (parsed.kind === 'invalid') continue;
    if (parsed.kind === 'index' && parsed.children.length) {
      // One child: it holds the page addresses that name services and places.
      const child = parsed.children.find((c) => /page|service|location|area/i.test(c)) || parsed.children[0];
      if (/^https?:\/\//i.test(child) && !/\.gz($|\?)/i.test(child)) {
        const c = await get(child, { maxBytes: SITEMAP_BYTES, timeoutMs: SMALL_CALL_MS });
        if (answered(c) && c.status === 200) read(c);
      }
    }
    return { ...out, status: 'pass' };
  }
  return out;
}

/** The town in "Austin, TX": sites seldom write the state beside it. */
const townOf = (area) => String(area || '').split(',')[0].trim();

function servicePlace({ pages, sitemap, service, area }) {
  const text = pages.map((p) => [p.title, p.h1, p.metaDescription, p.text].join(' ')).join(' ');
  const decoded = [...pages.map((p) => p.hrefs), ...sitemap.urls].join(' ').slice(0, 300000)
    .replace(/%[0-9a-f]{2}(?:%[0-9a-f]{2})*/gi, (m) => { try { return decodeURIComponent(m); } catch { return ' '; } })
    .replace(/[-_/.]+/g, ' ');
  const places = pages.flatMap((p) => p.schema.business.flatMap((b) => b.places)).join(' ');
  const seen = (phrase, extra) => {
    const here = mentions(text, phrase);
    if (here !== false) return here;
    if (mentions(`${decoded} ${extra}`, phrase)) return true;
    return scriptsDiffer(text, phrase) ? null : false;
  };
  const offers = seen(service, '');
  let place = area ? seen(area, places) : null;
  if (place === false && townOf(area) !== area) place = seen(townOf(area), places);
  return { service: offers, area: place };
}

/** Sorts leads by how much is wrong. Never shown as a grade: null under 60 measured points. */
function scoreOf(checks) {
  let measured = 0;
  let got = 0;
  for (const c of checks) {
    const { weight } = CHECKS.find((d) => d.id === c.id);
    if (!weight || !['pass', 'warn', 'fail'].includes(c.status)) continue;
    measured += weight;
    got += c.status === 'pass' ? weight : c.status === 'warn' ? weight / 2 : 0;
  }
  const total = CHECKS.reduce((s, d) => s + d.weight, 0);
  const coverage = Math.round((100 * measured) / total);
  if (coverage < 60) return { sortScore: null, coverage };
  const score = Math.round((100 * got) / measured);
  const blocked = checks.some((c) => c.status === 'fail' && BLOCKERS.includes(c.id));
  return { sortScore: blocked ? Math.min(49, score) : score, coverage };
}

const EMPTY_IDENTITY = { siteName: '', schemaNames: [], title: '', h1: '', sameAs: [], lang: null };

function assemble({ host, checkedAt, finalUrl = null, state, reason, vendor = null, pagesRead = [], results = {}, identity = EMPTY_IDENTITY }) {
  const checks = CHECKS.map((d) => {
    const r = results[d.id] || { status: 'unknown' };
    return { id: d.id, group: d.group, severity: d.severity, status: r.status, evidence: r.evidence || {} };
  });
  const counted = checks.filter((c) => c.group !== 'info');
  const count = (s) => counted.filter((c) => c.status === s).length;
  return {
    v: 1, checkedAt, enteredHost: host, finalUrl, state, reason, vendor, pagesRead, checks,
    counts: { pass: count('pass'), warn: count('warn'), fail: count('fail'), unknown: count('unknown') },
    blockers: checks.filter((c) => c.status === 'fail' && BLOCKERS.includes(c.id)).map((c) => c.id),
    ...scoreOf(checks),
    identity,
  };
}

function robotsChecks(robots, path, results) {
  if (!robots.known) return;
  const search = blockedBots(robots, SEARCH_BOTS, path);
  results.search_bots = search.length
    ? { status: 'fail', evidence: { names: search, managed: robots.managed, code: codeFor(robots, search) } }
    : { status: 'pass' };
  const live = blockedBots(robots, LIVE_BOTS, path);
  const users = live.filter((n) => n !== 'Google-Extended');
  results.live_bots = live.length
    ? { status: 'warn', evidence: { names: live, managed: robots.managed, googleOnly: users.length === 0, code: codeFor(robots, users.length ? users : live) } }
    : { status: 'pass' };
  results.training_bots = { status: 'info', evidence: { names: blockedBots(robots, TRAINING_BOTS, path), managed: robots.managed } };
}

function httpsCheck(tls, page) {
  if (tls.error === 'CERT') {
    const partial = tls.certCode === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE';
    return { status: partial ? 'warn' : 'fail', evidence: { problem: partial ? 'chain' : 'certificate' } };
  }
  if (!readable(page)) return { status: 'unknown' };
  if (page.url.startsWith('https:')) return { status: 'pass' };
  if (tls.error === 'TIMEOUT') return { status: 'unknown' };
  return { status: 'fail', evidence: { problem: tls.error ? 'refused' : 'redirect' } };
}

function canonicalCheck(home) {
  const same = (u) => u.replace(/^https?:\/\/(?:www\.)?/i, '').replace(/[/?#]+$/, '').toLowerCase();
  const list = [...new Map(home.canonicals.map((u) => [same(u), u])).values()];
  if (!list.length) return { status: 'warn', evidence: { problem: 'none' } };
  const own = registrableDomain(new URL(home.url).hostname);
  const away = list.find((u) => registrableDomain(new URL(u).hostname) !== own);
  if (away) return { status: 'fail', evidence: { problem: 'other', url: away.slice(0, 300) } };
  return list.length > 1 ? { status: 'fail', evidence: { problem: 'several' } } : { status: 'pass' };
}

function contentChecks({ home, pages, sitemap, service, area, now, results }) {
  // A cut page: what we saw counts, what we did not see says nothing.
  const cut = pages.some((p) => p.truncated);
  const missing = (r) => (cut ? { status: 'unknown', evidence: { cut: true } } : r);

  results.indexable = home.noindex ? { status: 'fail' }
    : home.nosnippet ? { status: 'warn', evidence: { snippet: true } } : { status: 'pass' };

  const text = textVerdict(home);
  results.readable_text = text === 'pass' ? { status: 'pass' }
    : home.truncated ? { status: 'unknown', evidence: { cut: true } }
      : { status: text, evidence: { words: home.words } };

  const basics = [!home.title && 'title', !home.metaDescription && 'description', !home.h1 && 'heading'].filter(Boolean);
  results.page_basics = !basics.length ? { status: 'pass' }
    : home.truncated && basics.join() === 'heading' ? { status: 'unknown', evidence: { cut: true } }
      : { status: home.title ? 'warn' : 'fail', evidence: { missing: basics } };

  const said = text === 'fail' ? { service: null, area: null } : servicePlace({ pages, sitemap, service, area });
  const unsaid = ['service', 'area'].filter((k) => said[k] === false);
  results.service_place = unsaid.length ? missing({ status: 'warn', evidence: { missing: unsaid } })
    : said.service === null && said.area === null ? { status: 'unknown' }
      : said.service === null || (area && said.area === null) ? { status: 'unknown' } : { status: 'pass' };

  const count = new Set(pages.flatMap((p) => p.questions)).size;
  const answersQuestions = count >= 3 || pages.some((p) => p.faqHeading || p.schema.faq);
  results.questions = answersQuestions ? { status: 'pass', evidence: { count } } : missing({ status: 'warn', evidence: { count } });

  const have = {
    about: pages.some((p) => p.links.about),
    contact: pages.some((p) => p.links.contact || p.email),
    phone: pages.some((p) => p.phone),
    address: pages.some((p) => p.address),
  };
  const lacking = Object.keys(have).filter((k) => !have[k]);
  results.trust = lacking.length <= 1 ? { status: 'pass' } : missing({ status: 'warn', evidence: { missing: lacking } });

  const named = pages.some((p) => p.schema.business.length || p.schema.micro.length);
  const broken = !named && pages.some((p) => p.schema.invalid > 0);
  results.business_schema = named ? { status: 'pass' } : missing({ status: 'warn', evidence: { broken } });

  const { latest } = latestDate(pages.flatMap((p) => p.dates), sitemap.lastmods, now.getTime());
  const years = pages.map((p) => p.copyright).filter(Boolean);
  const copyright = years.length ? Math.max(...years) : null;
  // An old article date alone proves nothing: a law firm's 2021 page is still right.
  if (latest && Date.parse(latest) > now.getTime() - 366 * 864e5) results.freshness = { status: 'pass', evidence: { date: latest } };
  else if (copyright && copyright <= now.getUTCFullYear() - 2) results.freshness = { status: 'warn', evidence: { date: latest, year: copyright } };

  results.canonical = canonicalCheck(home);
}

/**
 * @param {object} p
 * @param {string} p.host the prospect's host (no scheme); `path` for pages that live under a path
 * @param {string} p.service what they sell, @param {string} p.area where, as typed in the form
 * @returns {Promise<object>} never throws; see the shape in aud/SPEC.md section 5
 */
async function checkReadiness({ host, path = '/', service, area, city, languageCode, now = new Date(), deps = {} } = {}) {
  const fetchPage = deps.fetch || auditFetch;
  const clock = deps.clock || Date.now;
  const wait = deps.wait || ((ms) => new Promise((r) => { setTimeout(r, ms); }));
  const end = clock() + DEADLINE_MS;
  const place = area || city || '';
  const checkedAt = new Date(now).toISOString();
  const lang = /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i.test(languageCode || '') && !/^en/i.test(languageCode) ? `${languageCode},en;q=0.5` : 'en,*;q=0.5';
  const get = async (url, opts = {}) => {
    const left = end - clock();
    if (left < 300) return { ok: false, error: 'TIMEOUT', url, chain: [] };
    return fetchPage(url, { timeoutMs: CALL_MS, acceptLanguage: lang, ...opts, ...(left < (opts.timeoutMs || CALL_MS) && { timeoutMs: left }) });
  };

  /** The facts of a page we have, or null when it was too much for the reader. */
  const read = async (r, limits) => {
    const page = await (deps.readPage || readPageApart)(r.body, readOptions(r), limits);
    return page && finishPage(page);
  };

  const results = {};
  let known = { host, checkedAt, state: 'unreachable', reason: 'NETWORK' };
  try {
    const { page, https: tls } = await openHome(get, host, path, wait);
    const { state, reason } = stateOf(page);
    known = { ...known, state, reason, vendor: page.vendor || null, finalUrl: answered(page) ? page.url : null };
    results.https = httpsCheck(tls, page);
    if (reason === 'DNS' || reason === 'CERT') return assemble({ ...known, results });

    const origin = new URL(answered(page) ? page.url : `https://${host}/`).origin;
    const homePath = answered(page) && path !== '/' ? new URL(page.url).pathname : '/';
    const [robotsFile, llms, probe] = await Promise.all([
      get(`${origin}/robots.txt`, { maxBytes: TEXT_BYTES, timeoutMs: SMALL_CALL_MS, accept: 'text/plain,*/*;q=0.5' }),
      get(`${origin}/llms.txt`, { maxBytes: TEXT_BYTES, timeoutMs: SMALL_CALL_MS, accept: 'text/plain,*/*;q=0.5' }),
      state === 'ok' ? get(page.url, { ua: PROBE_UA, maxBytes: TEXT_BYTES, timeoutMs: SMALL_CALL_MS }) : null,
    ]);
    const robots = readRobots(robotsFile);
    robotsChecks(robots, homePath, results);
    if (answered(llms) && !llms.refused && llms.status < 500) {
      results.llms_txt = { status: 'info', evidence: { present: llms.status === 200 && !llms.html && llms.body.trim() !== '' } };
    }
    if (state !== 'ok') return assemble({ ...known, results });

    if (answered(probe)) {
      if (probe.refused || probe.status === 402) results.firewall = { status: 'warn', evidence: { code: probe.status, vendor: probe.vendor } };
      else if (probe.ok) results.firewall = { status: 'pass' };
    }

    const home = await read(page);
    if (!home) return assemble({ ...known, state: 'unreachable', reason: 'TOO_HEAVY', results });
    const everyone = selectGroup(robots.groups, '*').rules;
    const seen = new Set([home.url.replace(/\/$/, '')]);
    const inner = Object.values(home.links).filter((u) => {
      const key = u && u.replace(/\/$/, '');
      if (!key || seen.has(key)) return false;
      seen.add(key);
      const { pathname, search } = new URL(u);
      return isAllowed(everyone, pathname + search);
    });
    const [sitemap, ...rest] = await Promise.all([
      findSitemap(get, origin, robots),
      ...inner.map((u) => get(u)),
    ]);
    results.sitemap = { status: sitemap.status, evidence: { listed: sitemap.listed } };
    const pages = [home];
    // One after the other: an audit has one reader thread at a time. After a
    // page that had to be stopped, the rest of that site is not worth a try.
    for (const r of rest.filter(readable)) {
      const left = end - clock();
      const facts = left > 0 ? await read(r, { pageMs: Math.min(PAGE_MS, left), startMs: left }) : null;
      if (!facts) break;
      pages.push(facts);
    }

    contentChecks({ home, pages, sitemap, service, area: place, now: new Date(now), results });
    const uniq = (list, n) => [...new Set(list)].slice(0, n);
    return assemble({
      ...known,
      pagesRead: uniq(pages.map((p) => p.url), 4),
      results,
      identity: {
        siteName: home.siteName,
        schemaNames: uniq(pages.flatMap((p) => p.schema.business.map((b) => b.name)), 5),
        title: home.title,
        h1: home.h1,
        sameAs: uniq(pages.flatMap((p) => p.schema.sameAs), 20),
        lang: home.lang,
      },
    });
  } catch (err) {
    // A page our parser cannot take must not cost the audit.
    console.warn('[visibility-audit] site check stopped early:', (err && err.code) || (err && err.name) || 'error');
    return assemble({ ...known, results });
  }
}

module.exports = { checkReadiness, CHECKS, PROBE_UA };
