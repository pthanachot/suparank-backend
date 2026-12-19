'use strict';

/**
 * AI Tracker v3 (lane G, UX #2 + M7 + contracts 2 and 5): a monitor's brand
 * profile, set in New monitor's "Confirm your brand" step and by "This is my
 * site":
 *  - brandAliases: other names and spellings of the brand ("Ace Quiz");
 *  - ownDomains: the brand's other sites (the monitor's main domain is
 *    implicit and always served first);
 *  - ignoreNames / ignoreDomains: look-alikes ("The Ace Quiz" trivia game,
 *    acequiz.io) that are never the brand, never a competitor and never
 *    "cited your page".
 *
 * Stored on the AiTracker document. Applied:
 *  - during a scan: runScan runs inside runWithTracker(tracker, ...), so the
 *    analysis helpers (isAliasName, isIgnoredName, insideIgnoredName,
 *    analyzerBrandNote, hostIsOwn) read the profile of the monitor being
 *    scanned (AsyncLocalStorage: concurrent scans of different monitors never
 *    see each other's profile);
 *  - at read time: the dashboard is built inside runWithTracker too, and
 *    creditOwnDomainsInPlace marks stored answers that cite another own
 *    domain as citing you, so "This is my site" takes effect on stored scans.
 * No profile in scope (other callers, tests): every helper is a no-op.
 */

const { AsyncLocalStorage } = require('node:async_hooks');

const LIMITS = Object.freeze({
  brandAliases: 10,
  ownDomains: 10, // other domains, the main one not counted
  ignoreNames: 10,
  ignoreDomains: 10,
  competitors: 10,
  nameLength: 60,
  domainLength: 253,
});

const FIELDS = Object.freeze(['brandAliases', 'ownDomains', 'ignoreNames', 'ignoreDomains']);

const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/**
 * M7: what the user typed in the website field, as a bare host name.
 * The scheme and "www." are removed in any letter case ("Https://", "HTTPS://WWW."
 * from a phone that capitalises the first letter), then the path, query,
 * hash, user info, port and trailing dot, and the host is lower-cased.
 *   "Https://acequiz.ai"            -> "acequiz.ai"
 *   "HTTPS://WWW.AceQuiz.ai"        -> "acequiz.ai"
 *   "https://www.acequiz.ai/pricing" -> "acequiz.ai"
 *   " acequiz.ai. "                 -> "acequiz.ai"
 * Not a string: ''. The result is not validated: see isValidHost.
 */
function normalizeDomainInput(value) {
  if (typeof value !== 'string') return '';
  let v = value.trim();
  // Markup, quotes or spaces anywhere: not a website someone typed. Left
  // whole (lower case) so validation refuses it instead of quietly cutting
  // "evil.com/<script>" down to "evil.com".
  if (/[<>"'`{}|\\^\s]/.test(v)) return v.toLowerCase();
  // v3 review: one to three slashes ("https:/acequiz.ai", a common typo), as
  // the website field's cleaner (brandSetup.ts SCHEME); "acequiz.ai:443"
  // has no slash after the colon and keeps its host.
  v = v.replace(/^[a-z][a-z0-9+.-]*:\/{1,3}(?=[^/])/i, '').replace(/^\/\//, '');
  v = v.split(/[/?#\\]/)[0];
  v = v.replace(/^[^@]*@/, '');
  v = v.replace(/:\d*$/, '');
  v = v.replace(/\.+$/, '');
  v = v.toLowerCase().trim();
  v = v.replace(/^www\./, '');
  return v;
}

/** A host name the tracker can use: letters, digits, hyphens, at least one dot. */
function isValidHost(host) {
  return typeof host === 'string' && host.length > 0 && host.length <= LIMITS.domainLength && HOST_RE.test(host);
}

/** A name compared without case, spaces or punctuation ("Ace Quiz" = "AceQuiz"). Unicode letters kept (Thai). */
function nameKey(name) {
  if (typeof name !== 'string') return '';
  return name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/** A display name as stored: trimmed, single spaces, no control characters or quotes that could break a prompt. */
function cleanName(name) {
  if (typeof name !== 'string') return '';
  return name.normalize('NFKC').replace(/[\u0000-\u001f\u007f"“”`<>]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function hostCovers(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * Reads one list field of a request body. Returns { value } (undefined when
 * the field is absent) or { error } (a 400 message).
 */
function readNameList(body, field, label) {
  const raw = body ? body[field] : undefined;
  if (raw === undefined || raw === null) return { value: undefined };
  if (!Array.isArray(raw)) return { error: `${label} must be a list.` };
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') return { error: `${label} must be a list of text.` };
    const name = cleanName(item);
    if (!name) continue;
    if (name.length > LIMITS.nameLength) return { error: `${label}: "${name.slice(0, 40)}..." is too long (up to ${LIMITS.nameLength} characters).` };
    // Spelling variants stay ("AceQuiz" and "Ace Quiz"); only the same
    // spelling in another letter case is a duplicate.
    const key = name.toLowerCase();
    if (!nameKey(name) || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  if (out.length > LIMITS[field]) return { error: `${label}: up to ${LIMITS[field]}.` };
  return { value: out };
}

function readDomainList(body, field, label) {
  const raw = body ? body[field] : undefined;
  if (raw === undefined || raw === null) return { value: undefined };
  if (!Array.isArray(raw)) return { error: `${label} must be a list.` };
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') return { error: `${label} must be a list of text.` };
    if (!item.trim()) continue;
    const host = normalizeDomainInput(item);
    if (!isValidHost(host)) return { error: `${label}: "${item.trim().slice(0, 60)}" is not a valid domain.` };
    if (!out.includes(host)) out.push(host);
  }
  return { value: out };
}

/**
 * Contract 5: the brand profile fields of a setup / createMonitor /
 * updateMonitor body, normalised. `mainDomain` is the monitor's domain.
 * Returns { error } or { update } where update holds only the fields sent:
 *  - ownDomains without the main domain (it is implicit), capped at 10;
 *  - ignore entries that are the brand itself (an alias, the main or an own
 *    domain) are dropped: the brand wins;
 *  - an ignored domain that is also listed as own is dropped from ignore.
 * `current` (updateMonitor): the stored profile, to check conflicts against
 * fields not sent.
 */
function readBrandProfileBody(body, mainDomain, current = null) {
  const aliases = readNameList(body, 'brandAliases', 'Brand names');
  if (aliases.error) return { error: aliases.error };
  const ignoreNames = readNameList(body, 'ignoreNames', 'Look-alikes to ignore');
  if (ignoreNames.error) return { error: ignoreNames.error };
  const own = readDomainList(body, 'ownDomains', 'Your domains');
  if (own.error) return { error: own.error };
  const ignoreDomains = readDomainList(body, 'ignoreDomains', 'Look-alike domains');
  if (ignoreDomains.error) return { error: ignoreDomains.error };

  const main = normalizeDomainInput(mainDomain || '');
  const update = {};
  const cur = current || {};
  const ownList = own.value !== undefined ? own.value.filter((d) => d !== main) : null;
  if (ownList && ownList.length > LIMITS.ownDomains) return { error: `Your domains: up to ${LIMITS.ownDomains} besides ${main || 'your main domain'}.` };
  if (aliases.value !== undefined) update.brandAliases = aliases.value;
  if (ownList) update.ownDomains = ownList;

  const effAliases = update.brandAliases || (Array.isArray(cur.brandAliases) ? cur.brandAliases : []);
  const effOwn = [main, ...(update.ownDomains || (Array.isArray(cur.ownDomains) ? cur.ownDomains : []))].filter(Boolean);
  const brandKeys = new Set([...effAliases.map(nameKey), ...effOwn.map(nameKey)]);
  const mainLabelKey = nameKey(main.split('.')[0] || '');
  if (mainLabelKey) brandKeys.add(mainLabelKey);

  if (ignoreNames.value !== undefined) {
    update.ignoreNames = ignoreNames.value.filter((n) => !brandKeys.has(nameKey(n)));
  }
  if (ignoreDomains.value !== undefined) {
    const list = ignoreDomains.value.filter((d) => !effOwn.some((o) => hostCovers(o, d) || hostCovers(d, o)));
    if (list.length > LIMITS.ignoreDomains) return { error: `Look-alike domains: up to ${LIMITS.ignoreDomains}.` };
    update.ignoreDomains = list;
  }
  return { update };
}

/** Competitor names to seed from setup's `competitors` (cleaned, unique, capped). Never throws. */
function readSeedCompetitors(body, mainDomain, aliases = [], ignoreNames = []) {
  const raw = body && Array.isArray(body.competitors) ? body.competitors : [];
  const main = normalizeDomainInput(mainDomain || '');
  const blocked = new Set([
    nameKey(main.split('.')[0] || ''), nameKey(main),
    ...(aliases || []).map(nameKey), ...(ignoreNames || []).map(nameKey),
  ].filter(Boolean));
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const name = cleanName(typeof item === 'string' ? item : '');
    if (!name || name.length > LIMITS.nameLength) continue;
    const key = nameKey(name);
    if (!key || seen.has(key) || blocked.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length >= LIMITS.competitors) break;
  }
  return out;
}

/**
 * UX #2: the website analysis's `brand` object, cleaned for the "Confirm
 * your brand" prefill: { name, spellings (<= 3), competitors (<= 5),
 * lookalikes (<= 3) }. Competitors and look-alikes that are the brand itself
 * (name, spelling, domain label) are dropped. Null when nothing usable.
 */
function readSuggestedBrand(parsed, mainDomain) {
  const b = parsed && typeof parsed === 'object' && parsed.brand && typeof parsed.brand === 'object' ? parsed.brand : null;
  if (!b) return null;
  const main = normalizeDomainInput(mainDomain || '');
  const clean = (v) => {
    const n = cleanName(typeof v === 'string' ? v : '');
    return n && n.length <= LIMITS.nameLength ? n : '';
  };
  const name = clean(b.name);
  const own = new Set([nameKey(name), nameKey(main), nameKey(main.split('.')[0] || '')].filter(Boolean));
  const pick = (list, max, { dropOwn = false, keepSpelling = false } = {}) => {
    const out = [];
    const seen = new Set();
    for (const item of Array.isArray(list) ? list : []) {
      const n = clean(item);
      if (!n) continue;
      const key = keepSpelling ? n.toLowerCase() : nameKey(n);
      if (!nameKey(n) || seen.has(key) || (dropOwn && own.has(nameKey(n)))) continue;
      if (keepSpelling && name && n.toLowerCase() === name.toLowerCase()) continue;
      seen.add(key);
      out.push(n);
      if (out.length >= max) break;
    }
    return out;
  };
  const spellings = pick(b.spellings, 3, { keepSpelling: true });
  const spellingKeys = new Set(spellings.map(nameKey));
  const competitors = pick(b.competitors, 5, { dropOwn: true }).filter((c) => !spellingKeys.has(nameKey(c)));
  const lookalikes = pick(b.lookalikes, 3)
    .map((l) => (/^\S+\.[a-z]{2,}$/i.test(l) ? normalizeDomainInput(l) || l : l))
    .filter((l) => l !== main && !(nameKey(l) === nameKey(name) && !l.includes('.')));
  if (!name && spellings.length === 0 && competitors.length === 0 && lookalikes.length === 0) return null;
  return { name, spellings, competitors, lookalikes };
}

function listOf(v) {
  return Array.isArray(v) ? v.filter((s) => typeof s === 'string' && s.trim()) : [];
}

/** Contract 5 / 2: the profile as served (the main domain first in ownDomains). */
function servedProfile(tracker) {
  const main = normalizeDomainInput(tracker && tracker.domain ? String(tracker.domain) : '');
  const extras = listOf(tracker && tracker.ownDomains).filter((d) => d !== main);
  return {
    brandAliases: listOf(tracker && tracker.brandAliases),
    ownDomains: main ? [main, ...extras] : extras,
    ignoreNames: listOf(tracker && tracker.ignoreNames),
    ignoreDomains: listOf(tracker && tracker.ignoreDomains),
  };
}

/* ───────────── the profile in scope (scan and dashboard) ───────────── */

const store = new AsyncLocalStorage();

/** The compiled profile of a tracker document (or plain object). */
function compileProfile(tracker) {
  const served = servedProfile(tracker);
  const main = served.ownDomains[0] && served.ownDomains[0] === normalizeDomainInput(tracker && tracker.domain ? String(tracker.domain) : '')
    ? served.ownDomains[0]
    : '';
  const ignoreDomains = served.ignoreDomains.map((d) => normalizeDomainInput(d)).filter(Boolean);
  return {
    mainDomain: main,
    aliases: served.brandAliases,
    aliasKeys: new Set(served.brandAliases.map(nameKey).filter(Boolean)),
    ownDomains: served.ownDomains.slice(main ? 1 : 0),
    ignoreNames: served.ignoreNames,
    ignoreDomains,
    ignoreKeys: new Set([...served.ignoreNames.map(nameKey), ...ignoreDomains.map(nameKey)].filter(Boolean)),
    // Spellings searched for in the prose (the look-alikes as written).
    ignoreTerms: [...served.ignoreNames, ...ignoreDomains].filter((t) => t.length >= 3),
    // v3 review: how each alias may match the prose (aliasMatchRejected).
    mainLabel: (main.split('.')[0] || '').toLowerCase(),
    // v3 review: the memo key part of profile-dependent results (profileKey).
    key: JSON.stringify([main, served.brandAliases, served.ownDomains, served.ignoreNames, ignoreDomains]),
    aliasRules: new Map(served.brandAliases.map((a) => [nameKey(a), aliasRule(a)]).filter(([k]) => !!k)),
  };
}

function hasAnything(p) {
  return !!p && (p.aliases.length > 0 || p.ownDomains.length > 0 || p.ignoreNames.length > 0 || p.ignoreDomains.length > 0);
}

/** Runs fn with the tracker's profile in scope (fn's async work included). */
function runWithTracker(tracker, fn) {
  if (!tracker) return fn();
  return store.run(compileProfile(tracker), fn);
}

/** The profile in scope, or null. */
function activeProfile() {
  return store.getStore() || null;
}

/**
 * v3 review: a key of the profile in scope ('' without one). A module-level
 * memo of a result that depends on the profile (mention spans) must add it
 * to its key, or one monitor's aliases and look-alikes would be served for
 * another monitor's identical answer, or stay after the profile changes.
 */
function profileKey() {
  const p = activeProfile();
  return p && hasAnything(p) ? p.key : '';
}

/** (a) The analyzer named the brand by one of its aliases ("Ace Quiz"). Never an ignored name. */
function isAliasName(name) {
  const p = activeProfile();
  if (!p || p.aliasKeys.size === 0) return false;
  const key = nameKey(name);
  return !!key && p.aliasKeys.has(key) && !p.ignoreKeys.has(key);
}

/** (c) A look-alike: never the brand, never a competitor ("The Ace Quiz", "acequiz.io"). */
function isIgnoredName(name) {
  const p = activeProfile();
  if (!p || p.ignoreKeys.size === 0) return false;
  const key = nameKey(name);
  return !!key && p.ignoreKeys.has(key);
}

/** (a) The aliases to search the prose for, as extra own-brand spellings. */
function aliasSpellings() {
  const p = activeProfile();
  // v3 review: an alias too short to be told apart from a common word
  // ("Ace") is never searched for (see aliasRule).
  return p ? p.aliases.filter((a) => aliasRule(a).searchable) : [];
}

/**
 * v3 review (word boundaries): how a user-entered alias may match prose.
 * Matches are whole words already (termRegex), so "Ace" never matches
 * "space". On top of that:
 *  - fewer than 4 letters or digits: too common to search ("Ace" would count
 *    "Ace Hardware"), unless written in capitals (an acronym such as "SAP"),
 *    which then only matches in capitals;
 *  - an alias written with a capital first letter only matches text with a
 *    capital first letter, so "Notion" does not count "a notion of"
 *    (the rule competitors already follow, QA R4).
 * Scripts without letter case (Thai) match as before.
 */
function aliasRule(alias) {
  const raw = typeof alias === 'string' ? alias.trim() : '';
  const key = nameKey(raw);
  const letters = raw.replace(/[^\p{L}\p{N}]+/gu, '');
  const acronym = letters.length >= 3 && /\p{Lu}/u.test(letters) && letters === letters.toUpperCase() && letters !== letters.toLowerCase();
  return {
    searchable: key.length >= 4 || (key.length === 3 && acronym),
    capitalsOnly: key.length < 4 && acronym,
    capitalFirst: /^\p{Lu}/u.test(raw),
  };
}

/**
 * v3 review: true when the prose at [at, at + len) matched only through an
 * alias and breaks that alias's rule (aliasRule): "ace the exam" for the
 * alias "Ace Quiz"-style capital names, or any place for a too-short alias.
 * The brand as the domain label ("acequiz") always matches as before.
 */
function aliasMatchRejected(prose, at, len) {
  const p = activeProfile();
  if (!p || !p.aliasRules || p.aliasRules.size === 0 || typeof prose !== 'string') return false;
  const text = prose.substr(at, Math.max(0, len || 0));
  const key = nameKey(text);
  // The domain label as written ("acequiz", any case) is the brand as always.
  if (!key || (p.mainLabel && text.toLowerCase() === p.mainLabel)) return false;
  const rule = p.aliasRules.get(key);
  if (!rule) return false;
  if (!rule.searchable) return true;
  if (rule.capitalsOnly) return text !== text.toUpperCase();
  return rule.capitalFirst && !/^\p{Lu}/u.test(text);
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * (c) True when [at, at + len) of the prose lies inside a written look-alike
 * ("Ace Quiz" inside "The Ace Quiz", "acequiz" inside "acequiz.io"), so that
 * place does not name the brand.
 */
function insideIgnoredName(prose, at, len) {
  const p = activeProfile();
  if (!p || p.ignoreTerms.length === 0 || typeof prose !== 'string') return false;
  const end = at + Math.max(0, len || 0);
  // v3 review (read cost): one compiled pattern per term per profile, not
  // one per brand mention checked.
  if (!p.ignoreRes) p.ignoreRes = p.ignoreTerms.map((term) => new RegExp(escapeRe(term).replace(/\s+/g, '\\s+'), 'gi'));
  for (const re of p.ignoreRes) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(prose)) !== null) {
      if (m.index <= at && m.index + m[0].length >= end) return true;
      if (m.index > at) break;
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  return false;
}

/**
 * (b)(d) Citation credit, used by urlMatchesDomain: `host` is a cited page's
 * host, `target` the domain checked, `baseMatch` the plain match. With the
 * monitor's profile in scope and target its main domain: an ignored domain
 * never matches, another own domain (or its subdomain) does.
 */
function hostIsOwn(host, target, baseMatch) {
  const p = activeProfile();
  if (!p || !p.mainDomain || typeof host !== 'string') return !!baseMatch;
  // A legacy monitor stored as "www.x.com" or "X.com" is still its main domain.
  if (target !== p.mainDomain && normalizeDomainInput(String(target || '')) !== p.mainDomain) return !!baseMatch;
  // v3 review: the most specific entry wins, so "This is my site" on
  // app.acequiz.io counts while acequiz.io stays a look-alike.
  const longest = (list) => list.reduce((m, d) => (hostCovers(host, d) && d.length > m ? d.length : m), -1);
  const ignored = longest(p.ignoreDomains);
  const own = Math.max(baseMatch ? p.mainDomain.length : -1, longest(p.ownDomains));
  if (ignored >= 0 && ignored >= own) return false;
  return own >= 0;
}

/**
 * (b) Read time: stored answers that cite another own domain count as citing
 * you (the scan only knew the main domain). Never turns a stored "cited"
 * off. `urlMatchesDomain` is the scan engine's matcher (profile aware).
 */
function creditOwnDomainsInPlace(scans, urlMatchesDomain) {
  const p = activeProfile();
  if (!p || !p.mainDomain || p.ownDomains.length === 0 || typeof urlMatchesDomain !== 'function') return 0;
  let changed = 0;
  for (const scan of Array.isArray(scans) ? scans : []) {
    for (const r of (scan && Array.isArray(scan.results) ? scan.results : [])) {
      for (const pl of (r && Array.isArray(r.platforms) ? r.platforms : [])) {
        if (!pl || pl.cited || !Array.isArray(pl.citedUrls) || pl.citedUrls.length === 0) continue;
        if (pl.citedUrls.some((u) => typeof u === 'string' && urlMatchesDomain(u, p.mainDomain))) {
          pl.cited = true;
          changed++;
        }
      }
    }
  }
  return changed;
}

/**
 * Route middleware (after the workspace and permission gates): runs the rest
 * of the request with the route's monitor profile in scope, so read views
 * that do not build the dashboard (scan details, What changed, prompt
 * history) credit own domains the same way. One small indexed read; a
 * lookup failure just continues. Lead (v3 review): every monitor runs in its
 * scope, also one without a profile, so these views credit decoded Google
 * citations of the main domain at read time like the dashboard does (an
 * empty profile changes nothing else: no alias rules, no note, key '').
 */
function scopeMiddleware(req, res, next) {
  const ws = req && req.workspace;
  if (!ws || !ws._id) return next();
  const monitorId = req.params && req.params.monitorId;
  const filter = monitorId
    ? (/^[0-9a-fA-F]{24}$/.test(String(monitorId)) ? { _id: monitorId, workspaceId: ws._id } : null)
    : { workspaceId: ws._id };
  if (!filter) return next();
  const AiTracker = require('../models/AiTracker');
  Promise.resolve()
    .then(() => AiTracker.findOne(filter).select('domain brandAliases ownDomains ignoreNames ignoreDomains').lean())
    .then((t) => t, () => null)
    .then((t) => {
      if (t) runWithTracker(t, () => next());
      else next();
    });
  return undefined;
}

/** Quotes a user-entered name for the analyzer prompt (no quotes, no new lines, capped). */
function promptSafe(s) {
  return cleanName(String(s)).replace(/[{}[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, LIMITS.nameLength);
}

/**
 * (a)(c) Extra lines for the analyzer prompt's brand context: the brand's
 * other names, and the look-alikes that are NOT the brand. '' without a profile.
 */
function analyzerBrandNote() {
  const p = activeProfile();
  if (!hasAnything(p)) return '';
  const lines = [];
  if (p.aliases.length > 0) lines.push(`Other names of the target brand: ${p.aliases.map((a) => `"${promptSafe(a)}"`).join(', ')}.`);
  if (p.ownDomains.length > 0) lines.push(`Other domains of the target brand: ${p.ownDomains.map(promptSafe).join(', ')}.`);
  const notBrand = [...p.ignoreNames.map((n) => `"${promptSafe(n)}"`), ...p.ignoreDomains.map(promptSafe)];
  if (notBrand.length > 0) lines.push(`NOT the target brand and not a competitor (a different thing with a similar name): ${notBrand.join(', ')}.`);
  return lines.length > 0 ? `\n${lines.join('\n')}` : '';
}

module.exports = {
  LIMITS,
  FIELDS,
  normalizeDomainInput,
  isValidHost,
  nameKey,
  cleanName,
  readBrandProfileBody,
  readSeedCompetitors,
  readSuggestedBrand,
  servedProfile,
  compileProfile,
  runWithTracker,
  activeProfile,
  isAliasName,
  isIgnoredName,
  aliasSpellings,
  insideIgnoredName,
  aliasMatchRejected,
  aliasRule,
  profileKey,
  hostIsOwn,
  creditOwnDomainsInPlace,
  analyzerBrandNote,
  scopeMiddleware,
};
