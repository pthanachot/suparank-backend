'use strict';

/**
 * AI Tracker test report (Dec 19): answer text and citation repair.
 *
 * Pure helpers, shared by the scan engine (parse time, new answers) and the
 * read paths (stored answers, read-time repair). Every function is idempotent:
 * repairing a repaired answer changes nothing.
 *
 *  - C1: Google AI Overviews / AI Mode link every source through a Google
 *    redirect ("https://google.com/goto?url=<real>", "www.google.com/url?q=").
 *    The real address is in the query string: unwrapGoogleRedirect reads it
 *    (no network). Links in the text, cited URLs and sources are unwrapped,
 *    then safety-checked and deduped on the REAL address.
 *  - H2: "[Highlight start] X [Highlight end]" becomes "**X**".
 *  - M2: Google's source chips glued to a sentence ("operations.Scrap.io +2")
 *    are removed, keeping a space after the sentence.
 *  - H3: AI Mode writes an entity's name twice ("Close **Close**", "Zoho
 *    CRM**Zoho** CRM"): the second copy is dropped.
 *  - M1: Claude's tool preamble ("I'll search for ...") at the start goes.
 *  - M3: app answers (ChatGPT / Gemini apps) lose their trailing follow-up
 *    suggestion lines ("Compare top CRMs -> ...").
 */

// Lazy: the scan engine requires this module.
function engine() {
  return require('./aiTrackerScanEngine');
}

const GOOGLE_HOST = /^(?:www\.)?google\.(?:com|[a-z]{2,3}|co\.[a-z]{2}|com\.[a-z]{2})$/i;
const REDIRECT_PATH = /^\/(?:goto|url)\/?$/;

/**
 * The real address behind a Google redirect link, or the input unchanged when
 * it is not one (or carries no http(s) address). No network.
 */
function unwrapGoogleRedirect(url) {
  if (typeof url !== 'string' || !/google\./i.test(url)) return url;
  let current = url.trim();
  for (let depth = 0; depth < 3; depth++) {
    let u;
    try { u = new URL(current); } catch { return depth === 0 ? url : current; }
    if (!GOOGLE_HOST.test(u.hostname) || !REDIRECT_PATH.test(u.pathname)) return depth === 0 ? url : current;
    const target = u.searchParams.get('url') || u.searchParams.get('q') || '';
    if (!/^https?:\/\//i.test(target.trim())) return depth === 0 ? url : current;
    current = target.trim();
  }
  return current;
}

/** True for a Google redirect link (unwrapGoogleRedirect would change it). */
function isGoogleRedirect(url) {
  return typeof url === 'string' && unwrapGoogleRedirect(url) !== url;
}

/** "https://www.g2.com/x" -> "g2.com". */
function domainOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

// A link label that only names its source: empty, a number, "[1]", or a
// Google host (what a marker was named after before C1).
const MARKER_LABEL = /^\s*(\[\s*\d+\s*\]|\d+)?\s*$/;
const GOOGLE_LABEL = /^\s*(?:www\.)?google\.[a-z.]{2,7}\s*$/i;

/**
 * Markdown links (and bare URLs) through a Google redirect point at the real
 * page. A label that named Google becomes the real domain. A real address that
 * is not safe loses its link (the label is kept unless it only named the
 * source). Identical links written twice in a row are then written once.
 */
function unwrapAnswerLinks(text) {
  if (typeof text !== 'string' || !/google\./i.test(text)) return text;
  const { isSafeCitationURL } = engine();
  let out = text.replace(/\[([^\]\n]*)\]\((https?:\/\/(?:www\.)?google\.[a-z.]{2,7}\/(?:goto|url)\/?\?[^)\s]*)\)/gi, (m, label, url) => {
    const real = unwrapGoogleRedirect(url);
    if (real === url) return m;
    const sourceOnly = MARKER_LABEL.test(label) || GOOGLE_LABEL.test(label);
    if (!isSafeCitationURL(real)) return sourceOnly ? '' : label;
    return `[${sourceOnly ? domainOf(real) : label}](${real})`;
  });
  // Bare redirect URLs (not a link target).
  out = out.replace(/(^|[^(\w/])(https?:\/\/(?:www\.)?google\.[a-z.]{2,7}\/(?:goto|url)\/?\?[^\s)\]]+)/gi, (m, pre, url) => {
    const real = unwrapGoogleRedirect(url);
    if (real === url) return m;
    return isSafeCitationURL(real) ? pre + real : pre;
  });
  return dedupeAdjacentLinks(out);
}

/** "[a](u) [a](u)" -> "[a](u)" (same line, only spaces between). */
function dedupeAdjacentLinks(text) {
  let prev;
  let out = text;
  do {
    prev = out;
    out = out.replace(/(\[[^\]\n]*\]\([^)\s]+\))(?:[ \t]*\1)+/g, '$1');
  } while (out !== prev);
  return out;
}

/** H2: "[Highlight start] X [Highlight end]" -> "**X**"; a lone marker goes. */
function convertHighlights(text) {
  if (typeof text !== 'string' || !/\[\s*highlight\s+(?:start|end)\s*\]/i.test(text)) return text;
  const out = text.replace(/\[\s*highlight\s+start\s*\]([^\n]*?)\[\s*highlight\s+end\s*\]/gi, (m, inner, offset, s) => {
    const core = inner.trim().replace(/^\*\*([\s\S]*)\*\*$/, '$1').trim();
    if (!core) return '';
    // Review: already bold around or inside ("**[Highlight start]X[...]**",
    // "[Highlight start]**X** Y[...]"): the text as is, never "****".
    const wrapped = s.slice(Math.max(0, offset - 2), offset) === '**' && s.slice(offset + m.length, offset + m.length + 2) === '**';
    return wrapped || core.includes('**') ? core : `**${core}**`;
  });
  // A marker without its pair: removed, one space kept between words.
  return out.replace(/([ \t]?)\[\s*highlight\s+(?:start|end)\s*\]([ \t]?)/gi, (m, a, b) => (a && b ? ' ' : ''));
}

// A chip label: up to 5 words, each starting with a letter or digit, made of
// letters, digits and . & ' - _ (Scrap.io, YouTube-OneHourProfessor, G2).
const CHIP_WORD = "[\\p{L}\\p{N}][\\p{L}\\p{N}.&'’_-]*";
const CHIP_SHAPE = new RegExp(`([.!?])\\p{L}[\\p{L}\\p{N}.&'’_-]*(?: ${CHIP_WORD}){0,4} \\+\\d{1,3}(?=\\s|$|\\[)`, 'gu');
// Review: the "." of a host name ("www.g2.com", "https://www.g2.com") is not
// a sentence end. The word before the punctuation (links taken out) is read.
const inHostName = (offset, s) => {
  const tok = s.slice(Math.max(0, offset - 300), offset)
    .replace(/\[[^\]\n]*\]\([^)\s]*\)/g, ' ')
    .split(/\s/).pop() || '';
  return /^\(?(?:https?:|www$|www\.)/i.test(tok) || /[/@]/.test(tok);
};
// The sentence end kept; a space only when a link follows straight away.
const keepEnd = (m, end, offset, s) => {
  if (inHostName(offset, s)) return m;
  const next = s[offset + m.length];
  return next === '[' ? `${end} ` : end;
};
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * M2: Google's inline source chips glued to the end of a sentence
 * ("operations.Scrap.io +2", "the bill.YouTube-OneHourProfessor +3") are
 * removed, keeping one space after the sentence. Shape only (a name right
 * after sentence punctuation, then " +<count>"), plus, when `sourceNames`
 * are given (the response's reference sources, titles and domains), the
 * same names without a count.
 */
function stripSourceChips(text, sourceNames = []) {
  if (typeof text !== 'string' || !text) return text;
  let out = text.replace(CHIP_SHAPE, (m, end, offset, s) => keepEnd(m, end, offset, s));
  const names = [...new Set((Array.isArray(sourceNames) ? sourceNames : [])
    .filter((n) => typeof n === 'string')
    .map((n) => n.trim())
    .filter((n) => n.length >= 2 && n.length <= 60 && !/\n/.test(n)))]
    .sort((a, b) => b.length - a.length);
  if (names.length > 0) {
    const alt = names.map(escapeRe).join('|');
    const re = new RegExp(`([.!?])(?:${alt})(?: \\+\\d{1,3})?(?=\\s|$|\\[)`, 'gu');
    out = out.replace(re, (m, end, offset, s) => keepEnd(m, end, offset, s));
  }
  return out;
}

/**
 * H3: AI Mode writes an entity twice, the plain name then a copy with a bold
 * part: "Close **Close**", "Zoho CRM**Zoho** CRM", "HubSpot Sales
 * Hub**HubSpot** Sales Hub", or a link then the copy. The copy is dropped.
 * Only a bold run that starts with a capital letter or digit and repeats, word
 * for word (same case), the name right before it.
 */
const DOUBLE_GAP = new Set([' ', '\t', '✓', '✔']);
const LINK_WINDOW = 4096;
function collapseDoubledNames(text) {
  if (typeof text !== 'string' || !text.includes('**')) return text;
  const re = /\*\*([A-Z0-9][^*\n]{0,79}?)\*\*/g;
  const hits = [];
  let m;
  while ((m = re.exec(text)) !== null) hits.push({ at: m.index, end: m.index + m[0].length, inner: m[1] });
  let out = text;
  // Last to first, so earlier offsets stay valid. Review (read-time cost):
  // only a bounded window around each bold run is read, never the whole text
  // per run (a 10 KB answer with 120 bold runs took ~8 ms, now well under 1).
  for (let h = hits.length - 1; h >= 0; h--) {
    const { at, end, inner } = hits[h];
    let headEnd = at; // out.slice(0, headEnd): the text before, gap removed
    while (headEnd > 0 && DOUBLE_GAP.has(out[headEnd - 1])) headEnd--;
    if (headEnd === 0) continue;
    // The first copy as a link: "[HubSpot Sales Hub](url)**HubSpot** Sales Hub".
    const link = out[headEnd - 1] === ')'
      ? out.slice(Math.max(0, headEnd - LINK_WINDOW), headEnd).match(/\[([^\]\n]+)\]\([^)\s]+\)$/)
      : null;
    const linkLabel = link ? link[1].replace(/\s+/g, ' ').trim() : null;
    const restWords = out.slice(end, end + 400).match(/^(?:[ \t]+[^\s*[\]().,:;!?]+){0,4}/)[0].match(/[ \t]+[^\s*[\]().,:;!?]+/g) || [];
    for (let k = 0; k <= restWords.length; k++) {
      const rest = restWords.slice(0, k).join('');
      const full = (inner.trim() + rest).replace(/\s+/g, ' ');
      // Quick reject: the plain copy ends where the text before ends.
      if (linkLabel === null && out[headEnd - 1] !== full[full.length - 1]) continue;
      const plainAt = headEnd - full.length;
      const plain = plainAt >= 0 ? out.slice(plainAt, headEnd).replace(/\s+/g, ' ') : null;
      const boundaryOk = plainAt === 0 || (plainAt > 0 && !/[\p{L}\p{N}]/u.test(out[plainAt - 1]));
      const matched = (plain === full && boundaryOk) || (linkLabel !== null && linkLabel === full);
      if (matched) {
        out = out.slice(0, headEnd) + out.slice(end + rest.length);
        break;
      }
    }
  }
  return out;
}

// "I'll search for current information on X." / "Let me search ..." /
// "I will look up ..." at the very start, up to its sentence end.
// Review: an abbreviation's period ("HubSpot vs. Pipedrive") does not end it.
const TOOL_PREAMBLE = /^\s*(?:I['’]ll|I will|Let me|I'm going to|I am going to)\s+(?:also\s+)?(?:search|look up|look for|check|find)\b[^\n]{0,300}?(?<!\b(?:vs|e\.g|i\.e|etc|approx|Inc|Ltd|Corp|Co|Mr|Ms|Dr|St))[.:!](?=\s|[A-Z]|$)\s*/;

/**
 * M1: Claude's leading tool-use sentences (one per search: "I'll search for
 * X.Let me search for more specific pricing."), when real answer text follows.
 */
function stripToolPreamble(text) {
  if (typeof text !== 'string') return text;
  let out = text;
  for (let n = 0; n < 4; n++) {
    const m = out.match(TOOL_PREAMBLE);
    if (!m) break;
    const rest = out.slice(m[0].length);
    if (!/[\p{L}\p{N}]/u.test(rest)) break;
    out = rest;
  }
  return out;
}

// A follow-up suggestion line: short, ending with an arrow (and maybe an
// ellipsis): "Compare top CRMs for a small outbound team -> ...", "Build a
// checklist →". Review: an arrow with text after it is answer text
// ("- Budget → Zoho", "Start with Pipedrive -> upgrade later."), kept.
const SUGGESTION_LINE = /^\s*(?:[-*+•]\s+)?[^\n|]{2,160}?\s*(?:→|->|➜|➔)\s*(?:\.{3}|…)?\s*$/;

/**
 * M3: the trailing block of follow-up suggestion lines an app answer ends
 * with (before an appended "Sources:" line, which is kept). Only a block at
 * the very end, and never the whole answer.
 */
function stripTrailingSuggestions(text) {
  if (typeof text !== 'string' || !/→|->|➜|➔/.test(text)) return text;
  const lines = text.split('\n');
  let sources = null;
  let end = lines.length;
  while (end > 0 && !lines[end - 1].trim()) end--;
  if (end > 0 && /^Sources: /.test(lines[end - 1])) {
    sources = lines[end - 1];
    end--;
  }
  let cut = end;
  let removed = 0;
  for (let i = end - 1; i >= 0; i--) {
    const l = lines[i];
    if (!l.trim()) { cut = i; continue; }
    if (!SUGGESTION_LINE.test(l) || /\]\(https?:/.test(l)) break;
    cut = i;
    removed++;
  }
  if (removed === 0) return text;
  const body = lines.slice(0, cut).join('\n').trimEnd();
  if (!/[\p{L}\p{N}]/u.test(body)) return text;
  return sources ? `${body}\n\n${sources}` : body;
}

const GOOGLE_ENGINES = new Set(['ai_overview', 'ai_mode']);
const APP_ENGINES = new Set(['chatgpt', 'gemini']);

/**
 * Google surfaces' text clean-up (H2, M2, H3), used at parse time before the
 * links are normalised and at read time. `sourceNames`: the response's
 * reference names (parse time only).
 */
function cleanGoogleText(text, { sourceNames = [] } = {}) {
  if (typeof text !== 'string' || !text) return text;
  return collapseDoubledNames(stripSourceChips(convertHighlights(text), sourceNames));
}

/**
 * One stored answer's text repaired for reading (pure, idempotent).
 * `platformId` and `source` pick the engine-specific rules.
 */
function repairAnswerText(text, { platformId = null, source = null } = {}) {
  if (typeof text !== 'string' || !text) return text;
  let out = unwrapAnswerLinks(text);
  if (GOOGLE_ENGINES.has(platformId)) out = cleanGoogleText(out);
  if (platformId === 'claude') out = stripToolPreamble(out);
  if (APP_ENGINES.has(platformId) && source === 'app') out = stripTrailingSuggestions(out);
  return out;
}

/**
 * Cited URLs with every Google redirect unwrapped, then safety-checked,
 * normalised and deduped on the real address (first-seen order).
 */
function repairCitedUrls(urls) {
  if (!Array.isArray(urls)) return urls;
  if (!urls.some((u) => isGoogleRedirect(u))) return urls;
  const { isSafeCitationURL, normalizeCitationUrl } = engine();
  const out = [];
  const seen = new Set();
  for (const raw of urls) {
    if (typeof raw !== 'string') continue;
    const real = unwrapGoogleRedirect(raw);
    if (!isSafeCitationURL(real)) continue;
    const norm = normalizeCitationUrl(real);
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

/** Stored `sources` evidence with redirect URLs unwrapped (domain from the real URL). */
function repairSources(sources) {
  if (!Array.isArray(sources) || !sources.some((s) => s && isGoogleRedirect(s.url))) return sources;
  const { isSafeCitationURL } = engine();
  const out = [];
  const seen = new Set();
  for (const s of sources) {
    if (!s || typeof s !== 'object') continue;
    const real = unwrapGoogleRedirect(s.url);
    if (real !== s.url && !isSafeCitationURL(real)) continue;
    if (seen.has(real)) continue;
    seen.add(real);
    out.push(real === s.url ? s : { ...s, url: real, domain: domainOf(real) || s.domain });
  }
  return out;
}

// The answer text each result object was last repaired to (a result read
// twice, or patched with its text later, is repaired once per text).
const repairedText = new WeakMap();

/**
 * Repair one stored platform result in place (lean object): answer text,
 * cited URLs and sources. With `domain`, a result whose cited URLs changed
 * gets `cited` / `citationCount` recomputed from the real addresses. Returns
 * true when something changed.
 */
function repairPlatformResult(pl, { domain = null } = {}) {
  if (!pl || typeof pl !== 'object') return false;
  let changed = false;
  if (typeof pl.aiResponse === 'string' && pl.aiResponse && repairedText.get(pl) !== pl.aiResponse) {
    const text = repairAnswerText(pl.aiResponse, { platformId: pl.platformId, source: pl.source || null });
    if (text !== pl.aiResponse) { pl.aiResponse = text; changed = true; }
    repairedText.set(pl, text);
  }
  const urls = repairCitedUrls(pl.citedUrls);
  if (urls !== pl.citedUrls) {
    pl.citedUrls = urls;
    pl.citationCount = urls.length;
    if (domain) pl.cited = urls.some((u) => engine().urlMatchesDomain(u, domain));
    changed = true;
  }
  const sources = repairSources(pl.sources);
  if (sources !== pl.sources) { pl.sources = sources; changed = true; }
  return changed;
}

/** Every platform result of every scan, in place. Returns the scans. */
function repairScansInPlace(scans, opts = {}) {
  for (const scan of Array.isArray(scans) ? scans : (scans instanceof Set ? [...scans] : [])) {
    for (const r of (scan && scan.results) || []) {
      for (const pl of (r && r.platforms) || []) repairPlatformResult(pl, opts);
    }
  }
  return scans;
}

module.exports = {
  unwrapGoogleRedirect,
  isGoogleRedirect,
  unwrapAnswerLinks,
  convertHighlights,
  stripSourceChips,
  collapseDoubledNames,
  stripToolPreamble,
  stripTrailingSuggestions,
  cleanGoogleText,
  repairAnswerText,
  repairCitedUrls,
  repairSources,
  repairPlatformResult,
  repairScansInPlace,
};
