'use strict';

/**
 * AI Audits: from raw answers to the report (aud/SPEC.md D3, D4, section 5).
 *
 * analyzeAll asks the AI Tracker's batch analyzer which businesses each
 * answer names. buildResult counts. It is pure: the same audit always gives
 * the same report, and it is frozen on the audit when it is done.
 *
 * Whether an answer names the prospect is decided here from the answer's own
 * text (names.js), not by the analyzer: its brand rule merges "Austin Dental"
 * with "Austin Dental Care", and it leaves people out ("Dr. Jane Smith").
 *
 * D4 says rivals come from aggregateCompetitors. We use its filters on the
 * same input, but group and count with names.js, for the same reason: it
 * would add two different local businesses up into one.
 */

const scanEngine = require('../aiTrackerScanEngine');
const brandProfile = require('../aiTrackerBrandProfile');
const { isQuestionName } = require('../aiTrackerCompetitorFilter');
const { averagePromptVisibility } = require('../aiTrackerVisibility');
const config = require('./config');
const names = require('./names');
const { planCells } = require('./ask');
const { marketOf } = require('./questions');
const { renderReadiness, describeProblem, listWords } = require('./siteCopy');
const { plainLine } = require('./text');

const SCORING_VERSION = 1;
const MAX_RIVALS = 8;
const MAX_RIVALS_KEPT = 60;
/** Names in the short list of an open question, the rest is `more`. */
const MAX_OPEN_RIVALS = 5;
const MAX_SOURCES = 8;
const MAX_SOURCE_PAGES = 5;
const MAX_FIXES = 3;
const ANALYZER_CALLS = 4;
/** More unread answers than this and the count of rivals would be wrong. */
const MAX_DEGRADED_SHARE = 0.25;

/** Clearest buying intent first. The visitor's own question can be about anything, so it is last. */
const INTENT_RANK = ['best', 'urgent', 'price', 'compare', 'specific', 'trust', 'custom'];

const codedError = (code, message) => Object.assign(new Error(message), { code });
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const trim = (v) => plainLine(v, 240) || null;
/** A date or its text as an ISO time, null when it is neither. */
const isoOf = (v) => {
  const at = v ? new Date(v) : null;
  return at && !Number.isNaN(at.getTime()) ? at.toISOString() : null;
};

/** The identity of the prospect as this audit knows it. */
function identityOf({ input, brand, site, lead }) {
  const i = input || {};
  const id = names.buildIdentity({
    host: i.host || (lead && lead.host),
    businessName: i.businessName || (lead && lead.businessName),
    brand,
    site,
    service: i.service,
    area: i.area,
    countryName: marketOf(i.countryCode).countryName,
  });
  return { ...id, service: String(i.service || '') };
}

// ─── analyzeAll ─────────────────────────────────────────────────────────────

async function eachLimit(list, limit, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (next < list.length) {
      const item = list[next];
      next += 1;
      await fn(item);
    }
  }));
}

/** The answers to read, question by question. */
const groupsOf = (questions, answers) => (questions || []).map((question) => ({
  question,
  items: config.ENGINES
    .map((e) => ({ key: `${question.id}_${e.id}`, engine: e.id }))
    .filter(({ key }) => answers && answers[key] && answers[key].status === 'ok')
    .map((x) => ({ ...x, text: answers[x.key].text, citations: (answers[x.key].citations || []).map((c) => c.url) })),
})).filter((g) => g.items.length);

/** (group) => one analyzer call; what it says goes into `out`. */
function readerInto(out, { brand, input, site, ctx = {}, deps = {} }) {
  const analyze = deps.analyzeAnswersBatch || scanEngine.analyzeAnswersBatch;
  const id = identityOf({ input, brand, site });
  // Only the look-alikes go in as ignored names: the analyzer is told about
  // every one of them. Directories are left out in buildResult.
  const profile = { domain: id.host, brandAliases: [], ignoreNames: id.lookalikes.map((p) => p.text) };
  return ({ question, items }) => brandProfile.runWithTracker(profile, async () => {
    // The address label as the target, not the name: with "Austin Dental" the
    // analyzer would fold "Austin Dental Care" into it.
    const list = await analyze(
      items.map(({ engine, text, citations }) => ({ engine, text, citations })),
      question.text, id.label || id.host, id.host,
      { ledgerAction: config.LEDGER_ACTION, ...ctx, promptId: question.promptId },
    );
    items.forEach(({ key }, i) => {
      const a = (list && list[i]) || { fallback: true };
      if (out[key] && !out[key].degraded) return;
      out[key] = {
        names: (Array.isArray(a.brandRanking) ? a.brandRanking : []).map((b) => b && b.brandName).filter((n) => typeof n === 'string').slice(0, 40),
        degraded: a.fallback === true,
      };
    });
  });
}

/** The first try for one question, while others are still asked. analyzeAll takes the outcome as `early`. */
async function analyzeOne({ question, answers, ...about }) {
  const out = {};
  await Promise.all(groupsOf([question], answers).map(readerInto(out, about)));
  return out;
}

/**
 * The businesses each answer names, by the batch analyzer: one call per
 * question. An answer that only got the regex fallback is `degraded`: its
 * list is empty because nobody read it, not because it named nobody.
 *
 * @param {object} p.early what analyzeOne said already: not asked a first time
 *   again, but part of the second try and of the count of unread answers
 * @returns {Promise<{ [key]: { names: string[], degraded: boolean } }>}
 * @throws {{ code: 'ANALYSIS_FAILED' }} when too many answers stay unread
 */
async function analyzeAll({ questions, answers, brand, input, site, ctx, deadlineAt, early, deps } = {}) {
  const out = { ...early };
  const groups = groupsOf(questions, answers);
  const read = readerInto(out, { brand, input, site, ctx, deps });

  await eachLimit(groups.filter((g) => g.items.some(({ key }) => !out[key])), ANALYZER_CALLS, read);
  const unread = () => groups
    .map((g) => ({ ...g, items: g.items.filter(({ key }) => !out[key] || out[key].degraded) }))
    .filter((g) => g.items.length);
  if (unread().length && (!deadlineAt || Number(deadlineAt) > Date.now())) await eachLimit(unread(), ANALYZER_CALLS, read);
  const total = groups.reduce((n, g) => n + g.items.length, 0);
  const missing = unread().reduce((n, g) => n + g.items.length, 0);
  if (total && missing / total > MAX_DEGRADED_SHARE) throw codedError('ANALYSIS_FAILED', 'The answers could not be read.');
  return out;
}

// ─── The names in one answer ────────────────────────────────────────────────

const CAPITAL = "\\p{Lu}[\\p{L}'\\u2019.-]*";
const PRO_TITLE = new RegExp(`^(?:Dr|Prof)\\.?\\s+${CAPITAL}(?:\\s+${CAPITAL}){1,2}`, 'u');
const PRO_CREDENTIAL = new RegExp(`^${CAPITAL}(?:\\s+${CAPITAL}){1,3},?\\s+(?:DDS|DMD|D\\.D\\.S\\.?|D\\.M\\.D\\.?|MD|M\\.D\\.?|DO|DC|DPM|DVM|Esq\\.?|CPA|PsyD|LCSW)(?![\\p{L}\\p{N}])`, 'u');

// "MD", "DC" and "DO" are titles of a doctor and also a state, a city and a word.
const UNCLEAR_CREDENTIAL = /\s(?:MD|DC|DO)$/;
const MEDICAL = /\b(?:dental\w*|dentist\w*|doctor\w*|physician\w*|clinic\w*|medic\w*|health\w*|surg\w*|derm\w*|skin|eye|vision|optomet\w*|ophthal\w*|orthop\w*|orthod\w*|pediatr\w*|psychiatr\w*|psycholog\w*|therap\w*|chiro\w*|osteo\w*|physio\w*|pain|spine|back|allerg\w*|cardio\w*|gyn\w*|obgyn|urolog\w*|fertility|botox|cosmetic\w*|aesthetic\w*|weight loss|urgent care|family practice)\b/i;

/** Is "Silver Spring, MD" a person here? Not in a trade without doctors, not before a zip code, not in the area itself. */
function isPerson(name, after, { service, lex } = {}) {
  if (!UNCLEAR_CREDENTIAL.test(name)) return true;
  if (/^[\s,]*\d{5}/.test(after)) return false;
  // A service in another script says nothing here.
  if (service && /[a-z]/i.test(service) && !MEDICAL.test(service)) return false;
  return !lex || !lex.isArea(name.slice(-2).toLowerCase());
}

/**
 * People who ARE the business ("1. Dr. Jane Smith, DDS"): the analyzer is
 * told not to list people. Only a list item or a heading of its own: a person
 * on the line of a listed business, or on a line under it, works there
 * ("Smile Studio", then "- Dr. John Lee leads the team").
 *
 * @param {{ service?: string, lex?: object }} [about] what the audit is about
 */
function professionalsIn(text, listed, about) {
  const found = [];
  let owner = ''; // the last item or heading: a 'business', a 'person' or neither
  let numbered = false; // the list we are in has numbers, so a bullet is a detail
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const mark = /^(\s*)(?:([\u2022*-])\s*)?((?:#?\d{1,2}[.)]\s*)?)/.exec(line);
    const start = line.slice(mark[0].length);
    const bullet = !!mark[2] && !mark[3];
    if (mark[3]) numbered = true;
    const below = mark[1].length > 0 || (bullet && (owner || numbered));
    if (below) continue;
    const m = PRO_TITLE.exec(start) || PRO_CREDENTIAL.exec(start);
    const after = m ? start.slice(m[0].length) : '';
    // A line without a mark is a heading only when the name stands alone on it.
    const plainHead = !!mark[2] || !!mark[3] || ((owner !== 'business' || line.includes(' | ')) && /^\s*(?:$|[:,(|-])/.test(after));
    const person = !!m && plainHead && !listed.some((n) => line.includes(n)) && isPerson(m[0], after, about);
    if (person) found.push(m[0].trim());
    if (!bullet) owner = person ? 'person' : listed.some((n) => start.startsWith(n)) ? 'business' : '';
    if (!bullet && !mark[3]) numbered = false;
  }
  return [...new Set(found)].slice(0, 20);
}

/**
 * The tracker folds "Capital Plumbing" into "Capital City Plumbing" before we
 * see its list. The shorter one is found again at the start of its own list
 * item, when only the tracker's rule, not ours, calls the two one brand.
 */
function foldedIn(text, listed, id) {
  const found = [];
  const known = listed.map((n) => names.parseName(n, id.lex)).filter(Boolean);
  for (const line of text.split('\n')) {
    const item = /^(?:[\u2022*-]\s*)?(?:#?\d{1,2}[.)]\s*)?(.+)$/.exec(line);
    if (!item || item[1] === line) continue; // only list items, and none below another
    const name = names.cleanDisplay(item[1].split(/:|\s-\s|\s\(|\s\|\s|,\s/)[0]);
    const p = name.length <= 60 ? names.parseName(name, id.lex) : null;
    if (!p || p.tokens.length > 6 || !p.needUp || known.some((k) => k.squash === p.squash)) continue;
    // "Drain Cleaning" below "Ajax Drain Cleaning" is a service, "Austin Plumbing" is a name.
    if (!p.telling && (p.tokens.length < 2 || !p.tokens.some(id.lex.isArea))) continue;
    const folded = listed.some((n) => scanEngine.isSameBrand(name, n));
    if (folded && !known.some((k) => names.sameBusiness(k, p, id.lex))) { found.push(name); known.push(p); }
  }
  return found;
}

// Bodies that license or insure a trade: named in many answers, never for hire.
const NOT_FOR_HIRE = /\b(?:association|board of|state board|licensing board|department of|chamber of commerce|commission|medicare|medicaid|ministry)\b/i;

/** Can this name be a rival at all? */
function isRivalName(name, p, id) {
  if (!p || p.squash.length < 2) return false;
  // Trade words alone are a kind of business, not a business ("Plumber", "Local dentists").
  if (!p.telling && (p.tokens.length < 2 || !p.needUp)) return false;
  return !names.isDirectory(name, id.lex)
    && !names.isTown(name, id.lex, { people: MEDICAL.test(id.service || '') })
    && !names.isAssistant(name)
    && !scanEngine.isPublisherName(name, id.label)
    && !scanEngine.isSourceSiteName(name, id.label)
    && !isQuestionName(name)
    && !NOT_FOR_HIRE.test(name)
    && !id.lookalikes.some((x) => names.sameBusiness(x, p, id.lex));
}

/** Every cell of the audit with its status and, when there is an answer, who is in it. */
function readCells({ questions, engines, answers, analyses, id }) {
  return planCells({ questions, engines }).map((cell, order) => {
    const answer = (answers && answers[cell.key]) || null;
    const base = { ...cell, order, answer, rivals: [], spans: [] };
    if (!answer || (answer.status !== 'ok' && answer.status !== 'no_answer')) return { ...base, status: 'not_checked' };
    if (answer.status === 'no_answer') return { ...base, status: 'no_ai_answer' };
    const analysis = (analyses && analyses[cell.key]) || answer.analysis || null;
    const text = String(answer.text || '');
    const fromAnalyzer = ((analysis && analysis.names) || []).map((n) => names.cleanDisplay(n)).filter(Boolean);
    const brands = [...fromAnalyzer, ...foldedIn(text, fromAnalyzer, id)];
    const listed = [...brands, ...professionalsIn(text, brands, { service: id.service, lex: id.lex })];
    const ti = names.indexText(text);
    const cited = (answer.citations || []).some((c) => names.sameSite(c.url, id.host));
    const own = names.findOwn(ti, id, { listed, links: answer.links || [], cited });
    const others = listed.filter((n) => !own.names.includes(n))
      .map((name) => ({ name, p: names.parseName(name, id.lex) }))
      .filter((x) => isRivalName(x.name, x.p, id));
    return {
      ...base, ti, own, others, listed,
      status: own.named ? 'named' : 'not_named',
    };
  });
}

// ─── Rivals ─────────────────────────────────────────────────────────────────

/**
 * One group per business, its answers counted with the same reading rules as
 * the prospect's: in the analyzer's list, or found in the text.
 */
function groupRivals(cells, id) {
  const read = cells.filter((c) => c.others);
  const seen = new Map();
  for (const c of read) {
    for (const { name, p } of c.others) {
      const s = seen.get(p.squash) || { p, count: 0, shown: new Map() };
      s.count += 1;
      s.shown.set(name, (s.shown.get(name) || 0) + 1);
      seen.set(p.squash, s);
    }
  }
  // The most used spelling leads its group, so the grouping never depends on
  // which answer came first.
  const groups = [];
  const spellings = [...seen.values()].sort((a, b) => b.count - a.count || a.p.squash.length - b.p.squash.length || byText(a.p.squash, b.p.squash));
  for (const s of spellings) {
    const g = groups.find((x) => names.sameBusiness(x.members[0].p, s.p, id.lex));
    if (g) g.members.push(s); else groups.push({ members: [s] });
  }
  for (const g of groups) {
    let best = null;
    for (const m of g.members) for (const [name, n] of m.shown) if (!best || scanEngine.preferDisplayName(name, n, best.name, best.n)) best = { name, n };
    g.name = best.name;
    g.keys = new Set(g.members.map((m) => m.p.squash));
  }

  for (const c of read) {
    const places = [];
    for (const g of groups) {
      const listed = c.others.some((o) => g.keys.has(o.p.squash));
      // Without the analyzer only names of two words or more are safe to look for.
      const spans = g.members.filter((m) => listed || (m.p.telling && m.p.tokens.length > 1) || m.p.letters)
        .flatMap((m) => names.findName(c.ti, m.p, id.lex, { listed: c.others.some((o) => o.p.squash === m.p.squash) }));
      if (listed || spans.length) places.push({ g, listed, spans });
    }
    const every = [...c.own.spans, ...places.flatMap((x) => x.spans)];
    const isOwn = (s) => c.own.spans.some((o) => o.start < s.end && s.start < o.end);
    for (const x of places) {
      // The same words are the prospect or a rival, never both.
      const onlyOwn = x.spans.length > 0 && x.spans.every(isOwn);
      x.spans = x.spans.filter((s) => !every.some((o) => names.covers(o, s)) && !isOwn(s));
      if ((x.listed && !onlyOwn) || x.spans.length) c.rivals.push(x.g);
    }
    const spans = [
      ...c.own.spans.map((s) => ({ ...s, kind: 'you', name: id.name })),
      ...places.flatMap((x) => (c.rivals.includes(x.g) ? x.spans.map((s) => ({ ...s, kind: 'rival', name: x.g.name })) : [])),
    ];
    c.spans = names.tidySpans(spans);
  }
  const counted = groups.map((g) => {
    const inCells = cells.filter((c) => c.rivals.includes(g));
    return { g, named: inCells.length, first: inCells.length ? inCells[0].order : Infinity };
  }).filter((x) => x.named > 0);
  return counted.sort((a, b) => b.named - a.named || a.first - b.first || byText(a.g.name, b.g.name));
}

// ─── Score, proof, sources ──────────────────────────────────────────────────

function scoreOf(named, measured, engineCount) {
  const enough = measured >= config.MIN_MEASURED && engineCount >= config.MIN_ENGINES;
  const value = enough ? Math.round((100 * named) / measured) : null;
  const level = value === null ? null : value >= 40 ? 'often' : value >= 10 ? 'sometimes' : 'rarely';
  return { value, level, named, measured };
}

function headlineOf(score, businessesNamed) {
  if (score.value === null) return 'not_enough';
  if (score.named === 0) return businessesNamed === 0 ? 'no_business' : 'none';
  return { rarely: 'low', sometimes: 'middle', often: 'high' }[score.level];
}

/**
 * The one answer shown in full, by a fixed rule: the clearest buying intent
 * among the answers that name 2 businesses or more, one without the prospect
 * when there is one, then question order, then engine order. Never the
 * "worst" answer.
 */
function pickProof(measured) {
  const businesses = (c) => c.rivals.length + (c.status === 'named' ? 1 : 0);
  const rank = (c) => {
    const i = INTENT_RANK.indexOf(c.question.intent);
    return i < 0 ? INTENT_RANK.length : i;
  };
  for (const least of [2, 1, 0]) {
    const enough = measured.filter((c) => businesses(c) >= least);
    if (!enough.length) continue;
    const without = enough.filter((c) => c.status === 'not_named');
    return [...(without.length ? without : enough)].sort((a, b) => rank(a) - rank(b) || a.order - b.order)[0];
  }
  return null;
}

/** An answer of the paid API under the app's name would mislead, so it says so. */
function labelOf(engine, from) {
  const row = config.ENGINES.find((e) => e.id === engine);
  return from === 'api' && row.from === 'app' ? `${row.label} (API)` : row.label;
}

function detailOf(c) {
  const a = c.answer || {};
  return {
    questionId: c.questionId,
    question: c.question.text,
    engine: c.engine,
    engineLabel: labelOf(c.engine, a.from),
    status: c.status,
    text: a.text || '',
    spans: c.spans,
    sources: (a.citations || []).map(({ url, title }) => ({ url, host: names.bareHost(url), title: trim(title) })),
    askedAt: isoOf(a.askedAt),
  };
}

/** Do these words stand one after the other in a part of the address? Whole words: "bloom" is not in "bloomington". */
function inSegment(seg, p) {
  const list = names.indexText(seg.replace(/\.[a-z]{2,5}$/i, '').replace(/[-_+]+/g, ' ')).words.filter((w) => !w.conn).map((w) => w.f);
  return list.some((_, i) => {
    let joined = '';
    for (let k = i; k < list.length && joined.length < p.squash.length; k += 1) joined += list[k];
    return joined === p.squash;
  });
}

/** Does the address or title of a cited page name the prospect? Nobody opened the page. */
function pageNames(citation, id) {
  let path = '';
  try { path = decodeURIComponent(new URL(citation.url).pathname); } catch { return false; }
  const title = names.indexText(citation.title || '');
  const segments = path.split('/').filter(Boolean);
  const search = segments.some((s) => /^(?:search|find|s)$/i.test(s));
  return id.spellings.some((p) => {
    if (p.squash.length < 5) return false;
    if (names.findName(title, p, id.lex).length) return true;
    // "Best roofers in Summit, CO": here Summit is a town.
    const first = p.tokens[0].replace(/[^\p{L}\p{N}]/gu, '');
    if (search || (first && new RegExp(`\\b(?:in|near|around)\\s+${first}\\b`, 'iu').test(citation.title || ''))) return false;
    return segments.some((seg) => {
      if (p.telling) return inSegment(seg, p);
      const parsed = names.parseName(seg.replace(/\.[a-z]{2,5}$/i, '').replace(/[-_+]+/g, ' '), id.lex);
      return !!parsed && parsed.squash === p.squash;
    });
  });
}

/**
 * Is this the rival's own website? By its address, or by the name of the site
 * at the end of a page title ("Denver injury lawyers | Johnson & Lee").
 */
function isRivalSite(row, rivals, id) {
  const label = names.labelOf(row.host);
  const members = rivals.flatMap(({ g }) => g.members.map((m) => m.p));
  if (members.some((p) => names.labelMatches(label, p, id.lex))) return true;
  return [...row.pages].some(([url, title]) => {
    const parts = plainLine(title || '', 240).split(/\s+[|\u00b7\u2022-]\s+/).filter(Boolean);
    let home = false;
    try { home = new URL(url).pathname === '/'; } catch { /* not a page */ }
    if (parts.length < 2 && !home) return false;
    return (home ? parts : parts.slice(-1)).some((part) => {
      const p = names.parseName(part, id.lex);
      return !!p && p.telling && members.some((m) => m.telling && names.sameBusiness(m, p, id.lex));
    });
  });
}

/** The sites behind the answers that named others and not the prospect. */
function sourcesOf(measured, rivals, id) {
  const hosts = new Map();
  for (const c of measured) {
    if (c.status !== 'not_named' || !c.rivals.length) continue;
    const here = new Set();
    for (const cite of c.answer.citations || []) {
      const host = names.siteOf(cite.url);
      if (!host) continue;
      const row = hosts.get(host) || { host, answers: 0, pages: new Map(), first: c.order };
      hosts.set(host, row);
      if (!here.has(host)) row.answers += 1;
      here.add(host);
      if (!row.pages.has(cite.url)) row.pages.set(cite.url, trim(cite.title));
    }
  }
  const everyCitation = measured.flatMap((c) => c.answer.citations || []);
  // The prospect's own site is not a site to get listed on, see ownSiteOf.
  return [...hosts.values()].filter((row) => !names.sameSite(row.host, id.host)).map((row) => {
    const directory = config.isDirectoryHost(row.host);
    const seen = everyCitation.some((c) => names.sameSite(c.url, row.host) && pageNames(c, id));
    return {
      host: row.host,
      answers: row.answers,
      kind: directory ? 'directory' : isRivalSite(row, rivals, id) ? 'rival' : 'other',
      you: seen ? 'seen' : 'not_seen',
      pages: [...row.pages].slice(0, MAX_SOURCE_PAGES).map(([url, title]) => ({ url, title })),
      first: row.first,
    };
  }).sort((a, b) => b.answers - a.answers || a.first - b.first || byText(a.host, b.host))
    .map(({ first, ...row }) => row);
}

/** Answers that used the prospect's own website and still did not name the business. */
function ownSiteOf(measured, id) {
  const answers = measured.filter((c) => c.status === 'not_named' && (c.answer.citations || []).some((x) => names.sameSite(x.url, id.host))).length;
  return answers ? { host: id.host, answers } : null;
}

// ─── Fixes ──────────────────────────────────────────────────────────────────

/** Sites where a business cannot simply list itself. */
const NO_LISTING = new Set(['reddit.com', 'quora.com', 'wikipedia.org', 'youtube.com', 'x.com', 'twitter.com', 'tiktok.com', 'pinterest.com', 'craigslist.org', 'indeed.com', 'glassdoor.com', 'upwork.com', 'fiverr.com']);
const answersWord = (n) => `${n} ${n === 1 ? 'answer' : 'answers'}`;
const quoted = (q) => `"${q}"`;

function listingFix(sources) {
  const open = sources.filter((s) => s.you === 'not_seen' && !NO_LISTING.has(s.host));
  const directories = open.filter((s) => s.kind === 'directory').slice(0, 3);
  const top = directories.length ? directories : open.filter((s) => s.kind === 'other').slice(0, 3);
  if (!top.length) return null;
  const used = listWords(top.map((s) => `${s.host} in ${answersWord(s.answers)}`));
  // Nobody opened these pages, so we only say what their titles show.
  const saw = `When AI named others and not you, it used ${used}. The page titles do not show your name. We did not open the pages.`;
  return directories.length
    ? { id: 'listings', area: 'listings', title: 'Check your listings where AI looks', saw, action: 'Open these pages and look for your business. If you are not there, add it. If you are there, complete your profile. Use the same name, address and phone number everywhere. Then ask happy customers for a review.' }
    : { id: 'mentions', area: 'listings', title: 'Look at the pages AI used', saw, action: 'Open these pages and see which businesses are on them. If a site lists businesses like yours, ask how to get on it. Keep your details the same everywhere.' };
}

/** The words for one open question. Without names (the agency hid them all) it says "other businesses". */
const askedLine = (q, first) => `${first ? 'We' : 'We also'} asked ${quoted(q.text)} AI named ${listWords(q.rivals.slice(0, 3)) || 'other businesses'} and not you.`;

/** One fix for one open question, or for several: they need the same work. */
function questionFix(q, area) {
  const list = Array.isArray(q) ? q : [q];
  const many = list.length > 1;
  const where = area ? `, where in ${area}` : '';
  return {
    id: `open_${list[0].id}`,
    area: 'content',
    title: many ? 'Answer these questions on your site' : 'Answer this question on your site',
    saw: list.map((x, i) => askedLine(x, i === 0)).join(' '),
    action: many
      ? `Give each question a clear answer in plain words: what you do${where}, what it costs, how fast you can help and how to book. If your site has the answer already, make it easier to find.`
      : `Give it a clear answer in plain words: what you do${where}, what it costs, how fast you can help and how to book. If your site has the answer already, make it easier to find.`,
    questionIds: list.map((x) => x.id),
  };
}

/** At most 3, each with something this check really saw. The order is the spec's. */
function pickFixes({ site, siteCtx, sources, openQuestions, headline, area, questions }) {
  const fromCheck = (id, fixArea, title, statuses) => {
    const found = describeProblem(site, id, siteCtx, statuses);
    return found && { id, area: fixArea, title, ...found };
  };
  const access = [
    fromCheck('search_bots', 'access', 'Let AI search read your site', ['fail']),
    fromCheck('indexable', 'access', 'Let search tools list your homepage', ['fail']),
    fromCheck('readable_text', 'access', 'Put your text in the page itself', ['fail']),
    fromCheck('https', 'access', 'Fix your secure address', ['fail']),
  ].filter(Boolean).slice(0, 2);
  const listings = [listingFix(sources)];
  const open = openQuestions.slice(0, 2);
  const content = [open.length ? questionFix(open, area) : null, fromCheck('service_place', 'content', 'Say what you do and where')];
  if (!open.length && headline === 'no_business' && questions.length) {
    content.push({
      id: 'first_answer', area: 'content', title: 'Be the first clear answer',
      saw: `We asked ${quoted(questions[0].text)} AI gave advice and named no business.`,
      action: 'Add a page that answers this question in plain words, with your name, your place and your prices on it.',
    });
  }
  const trust = [
    fromCheck('trust', 'trust', 'Make it easy to see who you are'),
    fromCheck('business_schema', 'trust', 'State your business details in code'),
  ];
  const closed = site && site.state === 'blocked'
    ? { id: 'site_blocked', area: 'access', title: 'Check that AI search tools can open your site', saw: 'Your site refused our checker, so we could not read it. Real AI bots may be let in.', action: 'Ask your web person to confirm that OAI-SearchBot, Claude-SearchBot and PerplexityBot are allowed in your firewall.' }
    : null;
  const small = [
    closed,
    fromCheck('questions', 'content', 'Answer what customers ask'),
    fromCheck('page_basics', 'content', 'Complete your title and main heading'),
    fromCheck('firewall', 'access', 'Check your firewall'),
  ];
  // Named often already: the questions still open come right after a real block.
  const order = headline === 'high' ? [access, content, listings, trust, small] : [access, listings, content, trust, small];
  return order.flat().filter(Boolean).slice(0, MAX_FIXES)
    .map((f) => ({ id: f.id, area: f.area, title: f.title, saw: f.saw, action: f.action, code: f.code || null, help: null, ...(f.questionIds ? { questionIds: f.questionIds } : {}) }));
}

// ─── The tracker's own score ────────────────────────────────────────────────

/** The same answers in the AI Tracker's formula, so a client's first scan can be compared. */
function trackerScoreOf(cells, id) {
  const byQuestion = new Map();
  for (const c of cells) {
    if (c.status !== 'named' && c.status !== 'not_named') continue;
    const order = [];
    for (const s of c.spans) if (!order.includes(s.name)) order.push(s.name);
    const platform = {
      platformId: c.engine,
      mentioned: c.status === 'named',
      cited: (c.answer.citations || []).some((x) => names.sameSite(x.url, id.host)),
      brandRanking: order.map((name) => ({ brandName: name, isTargetBrand: name === id.name, mentionCount: c.spans.filter((s) => s.name === name).length })),
    };
    byQuestion.set(c.questionId, [...(byQuestion.get(c.questionId) || []), platform]);
  }
  return averagePromptVisibility([...byQuestion.values()].map((platforms) => ({ platforms }))).score;
}

// ─── buildResult ────────────────────────────────────────────────────────────

const plain = (doc) => (doc && typeof doc.toObject === 'function' ? doc.toObject() : doc);

/**
 * @param {object} p
 * @param {object} p.audit needs input, questions, engines, startedAt or createdAt
 * @param {object} [p.lead]
 * @param {object} [p.answers] default audit.answers; p.site and p.brand likewise
 * @param {object} [p.analyses] from analyzeAll; default answers[key].analysis
 * @throws {{ code: 'TOO_FEW_ANSWERS' }}
 */
function buildResult({ audit: auditDoc, lead: leadDoc, answers, site, brand, analyses } = {}) {
  const audit = plain(auditDoc) || {};
  const lead = plain(leadDoc) || null;
  const input = audit.input || {};
  const given = answers || audit.answers || {};
  const checked = site || audit.site || null;
  const id = identityOf({ input, brand: brand || audit.brand, site: checked, lead });
  const questions = (audit.questions || []).map((q) => ({ id: q.id, text: q.text, intent: q.intent }));

  const cells = readCells({ questions, engines: audit.engines || config.ENGINE_IDS, answers: given, analyses, id });
  const measured = cells.filter((c) => c.status === 'named' || c.status === 'not_named');
  const engineIds = config.ENGINES.map((e) => e.id).filter((e) => cells.some((c) => c.engine === e));
  const answering = engineIds.filter((e) => measured.some((c) => c.engine === e));
  if (measured.length < config.MIN_REPORT_MEASURED || answering.length < config.MIN_REPORT_ENGINES) {
    throw codedError('TOO_FEW_ANSWERS', 'Too few AI answers came back for a report.');
  }

  const groups = groupRivals(cells, id);
  const named = measured.filter((c) => c.status === 'named').length;
  const score = scoreOf(named, measured.length, answering.length);
  const headline = headlineOf(score, groups.length);

  // Every rival of an open question counts, not only the five we name.
  const openOf = questions.map((q) => {
    const here = measured.filter((c) => c.questionId === q.id);
    if (!here.length || here.some((c) => c.status === 'named')) return null;
    const list = groups.slice(0, MAX_RIVALS_KEPT).map((x) => ({ g: x.g, n: here.filter((c) => c.rivals.includes(x.g)).length }))
      .filter((x) => x.n).sort((a, b) => b.n - a.n);
    return list.length ? { q, groups: new Set(list.map((x) => x.g)), names: list.map((x) => x.g.name), n: list[0].n } : null;
  }).filter(Boolean);
  const openQuestions = openOf.map(({ q, names: all, n }) => ({
    id: q.id, text: q.text, rivals: all.slice(0, MAX_OPEN_RIVALS), more: Math.max(0, all.length - MAX_OPEN_RIVALS), n,
  }));

  // Two answers make a rival, one is enough while there are hardly any.
  const least = groups.filter((x) => x.named >= 2).length >= 3 ? 2 : 1;
  const rivalsAll = groups.slice(0, MAX_RIVALS_KEPT).map((x) => ({
    name: x.g.name,
    named: x.named,
    percent: Math.round((100 * x.named) / measured.length),
    ahead: x.named - named >= 4 && x.named >= 2 * named,
    openQuestions: openOf.filter((q) => q.groups.has(x.g)).length,
    listed: x.named >= least,
  }));
  const rivals = rivalsAll.filter((r) => r.listed).slice(0, MAX_RIVALS).map(({ listed, ...row }) => row);
  // Every highlighted name can be hidden by the agency, so none may be missing from rivalsAll.
  const known = new Set(rivalsAll.map((r) => r.name));
  for (const c of cells) c.spans = c.spans.filter((s) => s.kind === 'you' || known.has(s.name));

  const service = plainLine(input.service, 120);
  const area = plainLine(input.area, 120) || null;
  const siteCtx = { businessName: id.name, service, area, host: id.host, questions: (openQuestions.length ? openQuestions : questions).map((q) => q.text) };
  const readiness = renderReadiness(checked, siteCtx);
  const sources = sourcesOf(measured, groups, id);
  const strongest = [...openQuestions].sort((a, b) => b.n - a.n);
  const fixes = pickFixes({ site: checked, siteCtx, sources, openQuestions: strongest, headline, area, questions });
  const proofCell = pickProof(measured);
  const asked = cells.map((c) => c.answer && c.status !== 'not_checked' && isoOf(c.answer.askedAt)).filter(Boolean).sort();

  return {
    business: {
      name: id.name, host: id.host, service, area, country: marketOf(input.countryCode).countryName,
      nameGuessed: Boolean((brand || audit.brand || {}).nameGuessed),
    },
    checkedAt: asked[asked.length - 1] || isoOf(audit.startedAt) || isoOf(audit.createdAt),
    headline,
    score,
    engines: engineIds.map((e) => {
      const own = cells.filter((c) => c.engine === e);
      const count = (...s) => own.filter((c) => s.includes(c.status)).length;
      const row = config.ENGINES.find((x) => x.id === e);
      const got = own.filter((c) => c.answer && c.status !== 'not_checked');
      const from = got.length && got.every((c) => c.answer.from === 'api') ? 'api' : row.from;
      return {
        id: e, label: labelOf(e, from), asked: own.length, measured: count('named', 'not_named'), named: count('named'),
        noAnswer: count('no_ai_answer'), failed: count('not_checked'), from,
      };
    }),
    questions: questions.map((q) => ({ id: q.id, text: q.text, answers: cells.filter((c) => c.questionId === q.id).map((c) => ({ engine: c.engine, status: c.status })) })),
    proof: proofCell ? detailOf(proofCell) : null,
    rivals,
    businessesNamed: groups.length,
    sources: sources.slice(0, MAX_SOURCES),
    ownSite: ownSiteOf(measured, id),
    readiness,
    fixes,
    openQuestions: openQuestions.map(({ n, ...q }) => q),
    rivalsAll,
    spansByKey: Object.fromEntries(cells.filter((c) => c.spans.length).map((c) => [c.key, c.spans])),
    statusByKey: Object.fromEntries(cells.map((c) => [c.key, c.status])),
    summary: {
      score: score.value,
      named,
      measured: measured.length,
      topRival: rivals.length ? rivals[0].name : null,
      topRivalNamed: rivals.length ? rivals[0].named : null,
      topFix: fixes.length ? fixes[0].title : null,
    },
    scoringVersion: SCORING_VERSION,
    trackerScore: trackerScoreOf(cells, id),
  };
}

module.exports = { analyzeAll, analyzeOne, ANALYZER_CALLS, buildResult, questionFix, professionalsIn, labelOf, SCORING_VERSION, INTENT_RANK };
