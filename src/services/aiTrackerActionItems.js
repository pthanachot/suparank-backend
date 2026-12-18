'use strict';

/**
 * AI Tracker Action Items (Retest 3 L13; UX audit H7 and H2, decisions D8 and
 * D28): what to do next, built from the current answers.
 *
 * Every item carries a stable `key` ("mention:<promptId>",
 * "citation:<promptId>", "engine:<engineId>"; `id` is the same string), the
 * engines it is about, the prompt (id and full text), the rivals named
 * instead, the sources the engines cited, a one-line `outcome`, an honest
 * per-item `scoreUplift` { low, high } (services/aiTrackerActionImpact), a
 * priority derived from that uplift and a plain-text `brief` for the Content
 * Editor. `impact` stays as one line of copy ("+1 answer names you. Score: up
 * to +7 pts") for the scan email and older frontends.
 *
 * Advice the brand cannot act on is left out:
 *  - an answer that names the brand only as the subject of the question
 *    (`ownSubjectOnly`) is never a gap;
 *  - a prompt that names the brand itself ("best Pipedrive alternatives",
 *    "Pipedrive vs HubSpot") gets no "get mentioned" advice. It still gets
 *    citation advice (the brand's page can be the cited source).
 *
 * Done, dismissed and started states live in AiTrackerActionState (one row
 * per monitor and key). applyActionStates folds them into the lists.
 */

const { isSameBrand, extractBrand } = require('./aiTrackerScanEngine');
const { isBrandedPrompt } = require('./aiTrackerView');
// Google surfaces: the engine list and names (config/aiTrackerEngines), and
// the one "is this result scored" rule (not errored, not noAnswer).
const { PLATFORM_IDS, GOOGLE_PLATFORM_IDS, platformName } = require('../config/aiTrackerEngines');
const { isMeasured } = require('./aiTrackerVisibility');
const {
  estimateUplift, scoreBase, formatUpliftText, priorityFromUplift, buildBrief,
} = require('./aiTrackerActionImpact');

/** Open items returned per list (the card shows the first few, then "Show all"). */
const ACTION_ITEMS_MAX = 10;
/** A done item that a scan this long after marking still finds is reopened. */
const ACTION_DONE_GRACE_DAYS = 7;
const DONE_LIST_MAX = 10;
const DISMISSED_LIST_MAX = 20;
const DAY_MS = 24 * 60 * 60 * 1000;
const PLATFORM_GAP_THRESHOLD = 0.5;

/** Engine order everywhere (frontend MODELS order): config/aiTrackerEngines,
 *  Google AI Overviews and AI Mode included. */
const ENGINE_ORDER = [...PLATFORM_IDS];
const ENGINE_NAMES = Object.fromEntries(PLATFORM_IDS.map((id) => [id, platformName(id)]));
// Built from the engine list, so an "engine:ai_overview" item can be marked
// done or dismissed (a 4-id pattern refused it: setActionItemState 400, and
// applyActionStates dropped a stored row).
const ACTION_KEY_RE = new RegExp(`^(?:(mention|citation):([0-9a-f]{24})|engine:(${PLATFORM_IDS.join('|')}))$`);
const TYPE_ORDER = { content: 0, technical: 1, strategy: 2 };

const engineName = (id) => ENGINE_NAMES[id] || id;
const orderEngines = (ids) => [...new Set(ids)].sort((a, b) => {
  const ia = ENGINE_ORDER.indexOf(a);
  const ib = ENGINE_ORDER.indexOf(b);
  return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || String(a).localeCompare(String(b));
});

/** "A", "A and B", "A, B and C". */
function joinNames(names) {
  const list = (names || []).filter(Boolean);
  if (list.length > 1) return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
  return list[0] || '';
}

/** A prompt quoted for a title or a sentence (long prompts shortened). */
function quotePrompt(text) {
  const t = String(text || '').trim().replace(/\s+/g, ' ');
  return `"${t.length > 80 ? `${t.slice(0, 77)}...` : t}"`;
}

const answersWord = (n) => (n === 1 ? 'answer' : 'answers');

/** Up to 3 hostnames the answers cited, most cited first. */
function sourcesOf(platforms, site) {
  const tally = new Map();
  for (const p of platforms) {
    for (const u of p.citedUrls || []) {
      let host = null;
      try { host = new URL(u).hostname.replace(/^www\./, ''); } catch { host = null; }
      if (!host || (site && (host === site || host.endsWith(`.${site}`)))) continue;
      tally.set(host, (tally.get(host) || 0) + 1);
    }
  }
  return [...tally.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([h]) => h);
}

/**
 * Every action item for a scan view, sorted by the high end of the estimated
 * uplift (then the low end). `limit` caps the list (Infinity for all; the
 * dashboard needs all to tell a closed gap from an item past the cap).
 * Options: `domain`, `brandName`, `promptTexts` (Map promptId → text),
 * `hiddenNames` (competitors left out of the copy), `resolveName` (brand →
 * the competitor table's display name), `limit`.
 */
function generateActionItems(latestScan, {
  domain = null, brandName = null, promptTexts = null, hiddenNames = [], resolveName = null, limit = ACTION_ITEMS_MAX,
} = {}) {
  if (!latestScan) return [];
  const scanResults = (latestScan.results || []).filter((r) => r && Array.isArray(r.platforms));
  const label = domain ? extractBrand(domain) : '';
  const brand = brandName || (label ? label.charAt(0).toUpperCase() + label.slice(1) : 'your brand');
  const site = domain ? String(domain).replace(/^(https?:\/\/)?(www\.)?/i, '').split('/')[0].toLowerCase() : 'your site';
  const hidden = (Array.isArray(hiddenNames) ? hiddenNames : []).filter((h) => typeof h === 'string' && h.trim());
  const textOf = (r) => (promptTexts && r.promptId && promptTexts.get(r.promptId.toString())) || r.prompt || '';
  const nameOf = (raw) => (typeof resolveName === 'function' ? resolveName(raw) : raw) || raw;
  const branded = (r) => !!domain && isBrandedPrompt(textOf(r), domain);

  // The competitors the answers name instead, most mentioned first.
  const rivalsOf = (platforms) => {
    const tally = [];
    for (const p of platforms) {
      for (const b of p.brandRanking || []) {
        if (!b || b.isTargetBrand || typeof b.brandName !== 'string' || !b.brandName.trim()) continue;
        if (label && isSameBrand(b.brandName, label)) continue;
        if (hidden.some((h) => isSameBrand(h, b.brandName))) continue;
        const name = nameOf(b.brandName);
        const hit = tally.find((t) => isSameBrand(t.name, name));
        const count = Number.isFinite(b.mentionCount) ? b.mentionCount : 1;
        if (hit) hit.count += count;
        else tally.push({ name, count });
      }
    }
    return tally.sort((a, b) => b.count - a.count).map((t) => t.name);
  };

  const items = [];
  // Every estimate of this pass starts from the same prompt scores.
  const base = scoreBase(scanResults);

  // ── 1. Not mentioned: one item per prompt, the engines that left the brand out.
  for (const r of scanResults) {
    if (!r.promptId || branded(r)) continue;
    // Google surfaces: an engine that showed no AI answer did not leave the
    // brand out (isMeasured).
    const missing = r.platforms.filter((p) => isMeasured(p) && !p.mentioned && p.ownSubjectOnly !== true);
    if (missing.length === 0) continue;
    const promptId = r.promptId.toString();
    const promptText = textOf(r);
    const engineIds = orderEngines(missing.map((p) => p.platformId));
    const engines = joinNames(engineIds.map(engineName));
    const rivals = rivalsOf(missing).slice(0, 3);
    const sources = sourcesOf(missing, site);
    const scoreUplift = estimateUplift(scanResults, new Set(missing), 'mention', base);
    const outcome = missing.length === 1 ? '+1 answer names you' : `+${missing.length} answers name you`;
    const titleLead = `Get ${brand} into the ${engines} ${answersWord(engineIds.length)} for`;
    const key = `mention:${promptId}`;
    items.push({
      id: key,
      key,
      priority: priorityFromUplift(scoreUplift),
      title: `${titleLead} ${quotePrompt(promptText)}`,
      titleLead,
      description: rivals.length > 0
        ? `${engines} named ${joinNames(rivals)} for this prompt, but not ${brand}. Publish a page that answers this question and compares ${brand} with ${rivals.length === 1 ? 'it' : 'them'}.`
        : `${engines} did not name ${brand} for this prompt. Publish a page that answers this question directly.`,
      outcome,
      scoreUplift,
      impact: `${outcome}. ${formatUpliftText(scoreUplift)}`,
      type: 'content',
      promptId,
      promptText,
      engines: engineIds,
      competitors: rivals,
      sources,
      brief: buildBrief({ kind: 'mention', brand, site, engines, engineCount: engineIds.length, prompt: promptText, rivals, sources }),
      linkedPrompts: [promptId],
      platformGap: engineIds,
    });
  }

  // ── 2. Mentioned but not cited: one item per prompt, the engines that name
  // the brand without linking to its site.
  for (const r of scanResults) {
    if (!r.promptId) continue;
    const plats = r.platforms.filter((p) => isMeasured(p) && p.mentioned && !p.cited);
    if (plats.length === 0) continue;
    const promptId = r.promptId.toString();
    const promptText = textOf(r);
    const engineIds = orderEngines(plats.map((p) => p.platformId));
    const engines = joinNames(engineIds.map(engineName));
    const sources = sourcesOf(plats, site);
    const scoreUplift = estimateUplift(scanResults, new Set(plats), 'citation', base);
    const outcome = plats.length === 1 ? '+1 answer cites your pages' : `+${plats.length} answers cite your pages`;
    const titleLead = `Get ${site} cited on ${engines} for`;
    const key = `citation:${promptId}`;
    items.push({
      id: key,
      key,
      priority: priorityFromUplift(scoreUplift),
      title: `${titleLead} ${quotePrompt(promptText)}`,
      titleLead,
      description: `${engines} ${plats.length === 1 ? 'mentions' : 'mention'} ${brand} for this prompt but ${plats.length === 1 ? 'does' : 'do'} not link to ${site}.`
        + (sources.length > 0 ? ` ${plats.length === 1 ? 'It cites' : 'They cite'} ${joinNames(sources)} instead.` : '')
        + ' Give your page on this topic a direct answer near the top and FAQ schema.',
      outcome,
      scoreUplift,
      impact: `${outcome}. ${formatUpliftText(scoreUplift)}`,
      type: 'technical',
      promptId,
      promptText,
      engines: engineIds,
      competitors: [],
      sources,
      brief: buildBrief({ kind: 'citation', brand, site, engines, engineCount: engineIds.length, prompt: promptText, sources }),
      linkedPrompts: [promptId],
      platformGap: engineIds,
    });
  }

  // ── 3. Engine gaps: an engine that names the brand in fewer than half of
  // its answers (F13-01), with the prompts it can act on. An engine whose
  // only misses are branded or subject-only prompts gets no item. Google
  // surfaces: the prompts where Google showed no AI answer are left out of
  // both counts (isMeasured), so the rate is "of the prompts it answered".
  const perEngine = new Map(); // platformId → { mentioned, total, prompts: [result], targets: [answer] }
  for (const r of scanResults) {
    for (const p of r.platforms) {
      if (!isMeasured(p)) continue;
      const stat = perEngine.get(p.platformId) || { mentioned: 0, total: 0, prompts: [], targets: [] };
      stat.total++;
      if (p.mentioned) stat.mentioned++;
      else if (r.promptId && p.ownSubjectOnly !== true && !branded(r)) {
        stat.prompts.push(r);
        stat.targets.push(p);
      }
      perEngine.set(p.platformId, stat);
    }
  }
  for (const pid of orderEngines([...perEngine.keys()])) {
    const s = perEngine.get(pid);
    if (s.total === 0 || s.mentioned / s.total >= PLATFORM_GAP_THRESHOLD || s.prompts.length === 0) continue;
    const name = engineName(pid);
    const named = s.prompts.slice(0, 2).map((r) => quotePrompt(textOf(r)));
    const more = s.prompts.length - named.length;
    const scoreUplift = estimateUplift(scanResults, new Set(s.targets), 'mention', base);
    const n = s.targets.length;
    const outcome = `+${n} ${name} ${answersWord(n)} ${n === 1 ? 'names' : 'name'} you`;
    const key = `engine:${pid}`;
    items.push({
      id: key,
      key,
      priority: priorityFromUplift(scoreUplift),
      title: `Close the gap on ${name}`,
      description: `${name} names ${brand} in ${s.mentioned} of ${s.total} prompts`
        + `${GOOGLE_PLATFORM_IDS.includes(pid) ? ' where Google showed an AI answer' : ''}.`
        + ` It leaves ${brand} out of ${more > 0 ? `${named.join(', ')} and ${more} more` : joinNames(named)}.`,
      outcome,
      scoreUplift,
      impact: `${outcome}. ${formatUpliftText(scoreUplift)}`,
      type: 'strategy',
      promptId: null,
      promptText: null,
      engines: [pid],
      competitors: [],
      sources: sourcesOf(s.targets, site),
      brief: null,
      platformGap: [pid],
      linkedPrompts: [...new Set(s.prompts.map((r) => r.promptId.toString()))],
    });
  }

  items.sort((a, b) => b.scoreUplift.high - a.scoreUplift.high
    || b.scoreUplift.low - a.scoreUplift.low
    || TYPE_ORDER[a.type] - TYPE_ORDER[b.type]
    || String(a.key).localeCompare(String(b.key)));
  return Number.isFinite(limit) ? items.slice(0, Math.max(0, limit)) : items;
}

/** The view narrowed to one engine's answers (prompts it did not answer dropped). */
function viewForEngine(view, engineId) {
  const results = [];
  for (const r of (view?.results || [])) {
    if (!r || !Array.isArray(r.platforms)) continue;
    const platforms = r.platforms.filter((p) => p && p.platformId === engineId);
    if (platforms.length > 0) results.push({ ...r, platforms });
  }
  return { ...view, results };
}

const toDate = (v) => {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isFinite(d.getTime()) ? d : null;
};
const iso = (d) => (d ? d.toISOString() : null);

/** The prompt id of a prompt key, or null for an engine key. */
function promptIdOfKey(key) {
  const m = ACTION_KEY_RE.exec(String(key || ''));
  return m && m[2] ? m[2] : null;
}

/**
 * Whether the latest answers prove that the gap of a done item closed (UX
 * audit H7, D28: "Fixed" only on positive evidence). An item also stops
 * being generated when things get worse (an engine stops naming the brand,
 * so the citation item turns into a mention item) or when an engine's
 * answer failed; neither is a fix.
 *  - mention:<pid>: every targeted engine answered without an error and
 *    names the brand.
 *  - citation:<pid>: every targeted engine answered without an error, names
 *    the brand and links to the site.
 *  - engine:<id>: the engine answered at least one prompt, and at least half
 *    of all its answers (failed ones count as misses) name the brand. Google
 *    surfaces: a noAnswer is in neither count (no AI answer is no miss).
 *  A prompt's answer that is noAnswer (Google showed no AI answer) proves
 *  nothing: the gap is not closed.
 * The targeted engines are the ones stored when the item was marked
 * (`engines`, still tracked), else every engine that answered the prompt.
 */
function gapClosed(key, { stateEngines = [], resultsByPrompt = new Map(), results = [], engineIds = null } = {}) {
  const promptId = promptIdOfKey(key);
  if (!promptId) {
    const engineId = key.slice('engine:'.length);
    let answers = 0;
    let named = 0;
    let ok = 0;
    for (const r of results) {
      for (const p of (r && Array.isArray(r.platforms) ? r.platforms : [])) {
        if (!p || p.platformId !== engineId) continue;
        if (!p.error && p.noAnswer) continue;
        answers += 1;
        if (p.error) continue;
        ok += 1;
        if (p.mentioned) named += 1;
      }
    }
    return ok > 0 && named / answers >= PLATFORM_GAP_THRESHOLD;
  }
  const platforms = (resultsByPrompt.get(promptId) || []).filter(Boolean);
  if (platforms.length === 0) return false;
  const tracked = (id) => !engineIds || engineIds.has(id);
  const stored = (Array.isArray(stateEngines) ? stateEngines : []).filter((e) => typeof e === 'string' && tracked(e));
  // Google surfaces: with no stored engines, an engine that showed no AI
  // answer is no target (it would keep the gap open until Google shows one).
  const targets = stored.length > 0
    ? [...new Set(stored)]
    : [...new Set(platforms.filter((p) => !(p && !p.error && p.noAnswer)).map((p) => p.platformId).filter(tracked))];
  if (targets.length === 0) return false;
  const citation = key.startsWith('citation:');
  return targets.every((engineId) => {
    const answer = platforms.find((p) => p.platformId === engineId);
    if (!isMeasured(answer) || answer.mentioned !== true) return false;
    return citation ? answer.cited === true : true;
  });
}

/**
 * Folds the stored states into the generated items.
 * `generated`: every all-engine item (uncapped). `states`: AiTrackerActionState
 * rows. Context: `promptScannedAt` (Map promptId → lastScannedAt),
 * `trackerScannedAt` (the monitor's lastScanAt, for engine keys),
 * `activePromptIds` and `engineIds` (Sets; a state for a paused, locked or
 * deleted prompt or an engine no longer scanned is left out), `results`
 * (the answers the items were generated from, for the "fixed" evidence).
 * Returns { view: Map key → { hide, state }, done, dismissed }:
 *  - dismissed: hidden; listed under Dismissed while the item still exists.
 *  - done, no longer generated and the answers prove the gap closed
 *    (gapClosed): listed as 'fixed'.
 *  - done, still generated, a scan more than ACTION_DONE_GRACE_DAYS after
 *    marking: back in the open list with state 'reopened'.
 *  - done otherwise (still generated, or gone without proof, e.g. an engine
 *    failed or stopped naming the brand): hidden, listed as 'waiting'
 *    (checkedAt = a scan after marking that did not show the fix, or null).
 *  - started: stays open with state 'started' and the draft's number.
 */
function applyActionStates(generated, states, {
  promptScannedAt = new Map(), trackerScannedAt = null, activePromptIds = null, engineIds = null, results = [],
} = {}) {
  const byKey = new Map((generated || []).map((i) => [i.key, i]));
  const resultList = (Array.isArray(results) ? results : []).filter((r) => r && Array.isArray(r.platforms));
  const resultsByPrompt = new Map();
  for (const r of resultList) if (r.promptId) resultsByPrompt.set(r.promptId.toString(), r.platforms);
  const view = new Map();
  const done = [];
  const dismissed = [];
  for (const s of states || []) {
    if (!s || typeof s.key !== 'string' || !ACTION_KEY_RE.test(s.key)) continue;
    const promptId = promptIdOfKey(s.key);
    if (promptId && activePromptIds && !activePromptIds.has(promptId)) continue;
    if (!promptId && engineIds && !engineIds.has(s.key.slice('engine:'.length))) continue;
    const item = byKey.get(s.key) || null;
    const at = toDate(s.at) || toDate(s.updatedAt) || new Date(0);
    const record = { key: s.key, title: item?.title || s.title || '', promptId, at: iso(at) };
    if (s.status === 'dismissed') {
      view.set(s.key, { hide: true, state: null });
      if (item) dismissed.push({ ...record, status: 'dismissed', checkedAt: null });
      continue;
    }
    if (s.status === 'started') {
      if (item) view.set(s.key, { hide: false, state: { status: 'started', contentNumber: Number.isInteger(s.contentNumber) ? s.contentNumber : null, at: iso(at) } });
      continue;
    }
    if (s.status !== 'done') continue;
    const checked = toDate(promptId ? promptScannedAt.get(promptId) : trackerScannedAt);
    const scannedSince = !!checked && checked.getTime() > at.getTime();
    if (!item && gapClosed(s.key, { stateEngines: s.engines, resultsByPrompt, results: resultList, engineIds })) {
      done.push({ ...record, status: 'fixed', checkedAt: iso(checked) });
      continue;
    }
    if (item && scannedSince && checked.getTime() > at.getTime() + ACTION_DONE_GRACE_DAYS * DAY_MS) {
      view.set(s.key, { hide: false, state: { status: 'reopened', doneAt: iso(at), checkedAt: iso(checked) } });
      continue;
    }
    view.set(s.key, { hide: true, state: null });
    done.push({ ...record, status: 'waiting', checkedAt: scannedSince ? iso(checked) : null });
  }
  const newestFirst = (a, b) => String(b.at).localeCompare(String(a.at));
  return {
    view,
    done: done.sort(newestFirst).slice(0, DONE_LIST_MAX),
    dismissed: dismissed.sort(newestFirst).slice(0, DISMISSED_LIST_MAX),
  };
}

/** The open items of one list: hidden keys left out, states attached, capped
 *  (Infinity: every open item, for the counts). */
function openActionItems(list, view, limit = ACTION_ITEMS_MAX) {
  const out = [];
  for (const item of list || []) {
    const v = view ? view.get(item.key) : null;
    if (v && v.hide) continue;
    out.push({ ...item, state: v && v.state ? v.state : null });
    if (out.length >= limit) break;
  }
  return out;
}

/** "chatgpt,perplexity": a set of engines as one key, in MODELS order. */
const engineSetKey = (ids) => orderEngines(ids).join(',');

/**
 * What the engine filter needs beyond the capped lists (UX audit H2/H7):
 *  - `counts`: how many items are open, uncapped, per scope: 'all' (the
 *    all-engine list), each engine id (that engine's own list) and each set
 *    of two or more tracked engines that is not all of them ("chatgpt,gemini":
 *    all-engine items about any of them, the list a multi-engine filter shows);
 *  - `extra`: the all-engine open items past the cap that a multi-engine
 *    filter can still need. For each engine, the first `limit` all-engine
 *    items about it are kept; the first `limit` items about any set of
 *    engines are always among them, so the narrowed list is exact.
 * `openAll`: every open all-engine item, in order. `openByEngine`: engine id
 * → every open item of that engine's own list.
 */
function actionItemScopes(openAll, openByEngine, engineIds, limit = ACTION_ITEMS_MAX) {
  const all = Array.isArray(openAll) ? openAll : [];
  const tracked = orderEngines(engineIds || []);
  const counts = { all: all.length };
  for (const e of tracked) counts[e] = Array.isArray(openByEngine?.[e]) ? openByEngine[e].length : 0;
  // Every set of 2 or more tracked engines that is not all of them.
  for (let mask = 1; mask < (1 << tracked.length) - 1; mask++) {
    const set = tracked.filter((_, i) => mask & (1 << i));
    if (set.length < 2) continue;
    counts[engineSetKey(set)] = all.filter((i) => (i.engines || []).some((e) => set.includes(e))).length;
  }
  const keep = new Set();
  if (tracked.length > 2) {
    for (const e of tracked) {
      let n = 0;
      for (const item of all) {
        if (n >= limit) break;
        if ((item.engines || []).includes(e)) { keep.add(item.key); n += 1; }
      }
    }
  }
  const extra = all.slice(limit).filter((i) => keep.has(i.key));
  return { counts, extra };
}

/** Keys the team marked done or dismissed (the scan email leaves them out). */
function settledKeys(states) {
  return new Set((states || []).filter((s) => s && (s.status === 'done' || s.status === 'dismissed')).map((s) => s.key));
}

module.exports = {
  ACTION_ITEMS_MAX,
  ACTION_DONE_GRACE_DAYS,
  ACTION_KEY_RE,
  ENGINE_ORDER,
  generateActionItems,
  viewForEngine,
  applyActionStates,
  gapClosed,
  openActionItems,
  actionItemScopes,
  engineSetKey,
  promptIdOfKey,
  settledKeys,
  joinNames,
  quotePrompt,
};
