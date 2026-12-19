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

const GOOGLE_HOST = /^(?:www\.|m\.)?google\.(?:com|[a-z]{2,3}|co\.[a-z]{2}|com\.[a-z]{2})$/i;
const REDIRECT_PATH = /^\/(?:goto|url)\/?$/;
const SEARCH_PATH = /^\/search\/?$/;

// ─── Test report v3 (C1): Google's /goto links ──────────────────────────────
// Google's new "https://google.com/goto?url=CAES..." links carry the
// destination as a base64 (or base64url) Protocol Buffers message, not as a
// plain address (SerpApi, Aug 2026). The decoder below reads it offline: no
// network, no packages. When the token cannot be read (Google may encrypt
// it), the caller falls back to the DataForSEO reference's own domain; a
// google.com redirect is never stored or counted as a citation of google.com.

const MAX_TOKEN = 8192;
const MAX_PROTO_DEPTH = 8;
const MAX_PROTO_FIELDS = 512;

/** A plain http(s) address (absolute, a dotted host, no spaces), or null. */
function plainUrl(s) {
  if (typeof s !== 'string') return null;
  const t = s.trim();
  if (!/^https?:\/\/[^\s]/i.test(t) || t.length > 4096 || /[\s\u0000-\u001f\u007f]/.test(t)) return null;
  try {
    const u = new URL(t);
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !u.hostname.includes('.')) return null;
    return t;
  } catch { return null; }
}

/** Bytes of a base64 / base64url token (padding optional), or null. */
function tokenBytes(token) {
  if (typeof token !== 'string') return null;
  const t = token.trim().replace(/=+$/, '');
  if (t.length < 4 || t.length > MAX_TOKEN || !/^[A-Za-z0-9+/_-]+$/.test(t) || t.length % 4 === 1) return null;
  try {
    const buf = Buffer.from(t.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    return buf.length > 0 ? buf : null;
  } catch { return null; }
}

/** One protobuf varint at buf[pos]: { value, pos } or null. */
function readVarint(buf, pos) {
  let value = 0;
  for (let i = 0; i < 10; i++) {
    if (pos >= buf.length) return null;
    const b = buf[pos++];
    value += (b & 0x7f) * 2 ** (7 * i);
    if ((b & 0x80) === 0) return { value, pos };
  }
  return null;
}

/**
 * The first http(s) address in a protobuf message: its length-delimited
 * fields read as UTF-8 strings first, then as nested messages (depth and
 * size guarded). Null when the bytes are not a message or hold no address.
 */
function protoUrl(buf, depth = 0) {
  if (!buf || buf.length < 2 || depth > MAX_PROTO_DEPTH) return null;
  const nested = [];
  let pos = 0;
  let fields = 0;
  while (pos < buf.length) {
    const key = readVarint(buf, pos);
    if (!key) return null;
    pos = key.pos;
    const field = Math.floor(key.value / 8);
    const wire = key.value % 8;
    if (field === 0 || ++fields > MAX_PROTO_FIELDS) return null;
    if (wire === 0) {
      const v = readVarint(buf, pos);
      if (!v) return null;
      pos = v.pos;
    } else if (wire === 1) {
      pos += 8;
    } else if (wire === 5) {
      pos += 4;
    } else if (wire === 2) {
      const len = readVarint(buf, pos);
      if (!len || len.pos + len.value > buf.length) return null;
      const sub = buf.subarray(len.pos, len.pos + len.value);
      pos = len.pos + len.value;
      const str = plainUrl(sub.toString('utf8'));
      if (str) return str;
      if (sub.length >= 2) nested.push(sub);
    } else {
      return null;
    }
    if (pos > buf.length) return null;
  }
  for (const sub of nested) {
    const found = protoUrl(sub, depth + 1);
    if (found) return found;
  }
  return null;
}

/** Fallback: the first http(s) run in raw bytes, cut at the first byte no URL holds. */
function scanBytesForUrl(buf) {
  const m = buf.toString('latin1').match(/https?:\/\/[\x21-\x7e]+/i);
  if (!m) return null;
  const run = m[0].split(/["<>\\^`{|}]/)[0].replace(/[.,;:!?)\]'*]+$/, '');
  return plainUrl(run);
}

/**
 * The destination inside one /goto (or /url) parameter value: a plain
 * address, or a base64 / base64url protobuf token (percent-encoded or not).
 * Null when nothing can be read.
 */
function decodeGotoToken(value) {
  if (typeof value !== 'string' || !value) return null;
  const plain = plainUrl(value);
  if (plain) return plain;
  const tries = [value];
  if (/%[0-9a-f]{2}/i.test(value)) {
    try { tries.push(decodeURIComponent(value)); } catch { /* keep the raw value */ }
  }
  // A query string may turn a standard base64 "+" into a space.
  if (/ /.test(value)) tries.push(value.replace(/ /g, '+'));
  for (const t of tries) {
    const p = plainUrl(t);
    if (p) return p;
    const buf = tokenBytes(t);
    if (!buf) continue;
    const found = protoUrl(buf) || scanBytesForUrl(buf);
    if (found) return found;
  }
  return null;
}

/** The query string's pairs, values percent-decoded with "+" kept (base64). */
function rawQueryPairs(u) {
  const out = [];
  for (const pair of u.search.replace(/^\?/, '').split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const rawKey = eq === -1 ? pair : pair.slice(0, eq);
    const rawVal = eq === -1 ? '' : pair.slice(eq + 1);
    let key = rawKey;
    try { key = decodeURIComponent(rawKey.replace(/\+/g, ' ')); } catch { /* raw */ }
    let val = rawVal;
    try { val = decodeURIComponent(rawVal); } catch { /* raw */ }
    out.push([key.toLowerCase(), val]);
  }
  return out;
}

/** True for a Google redirect link (google.com/goto or /url, any country host), readable or not. */
function isGoogleRedirectLink(url) {
  if (typeof url !== 'string' || !/google\./i.test(url)) return false;
  try {
    const u = new URL(url.trim());
    return GOOGLE_HOST.test(u.hostname) && REDIRECT_PATH.test(u.pathname);
  } catch { return false; }
}

/** True for a Google search link (google.com/search?q=..., any country host): an entity link, never a source. */
function isGoogleSearchLink(url) {
  if (typeof url !== 'string' || !/google\./i.test(url)) return false;
  try {
    const u = new URL(url.trim());
    return GOOGLE_HOST.test(u.hostname) && SEARCH_PATH.test(u.pathname);
  } catch { return false; }
}

/** The destination of one Google redirect level, or null. */
function redirectTarget(url) {
  let u;
  try { u = new URL(url.trim()); } catch { return null; }
  if (!GOOGLE_HOST.test(u.hostname) || !REDIRECT_PATH.test(u.pathname)) return null;
  const pairs = rawQueryPairs(u);
  // url= and q= first, then any other parameter.
  const ordered = [
    ...pairs.filter(([k]) => k === 'url'),
    ...pairs.filter(([k]) => k === 'q'),
    ...pairs.filter(([k]) => k !== 'url' && k !== 'q'),
  ];
  for (const [, v] of ordered) {
    const found = decodeGotoToken(v);
    if (found) return found;
  }
  return null;
}

/**
 * The real address behind a Google redirect link, or the input unchanged when
 * it is not one (or its destination cannot be read). No network.
 */
// Read time decodes the same stored links on every dashboard read: one
// bounded memo (pure function; the oldest entry goes when full).
const unwrapMemo = new Map();
const UNWRAP_MEMO_LIMIT = 16384;

function unwrapGoogleRedirect(url) {
  if (typeof url !== 'string' || !/google\./i.test(url)) return url;
  const hit = unwrapMemo.get(url);
  if (hit !== undefined) return hit;
  let current = url.trim();
  let changed = false;
  for (let depth = 0; depth < 3; depth++) {
    const target = redirectTarget(current);
    if (!target) break;
    current = target;
    changed = true;
  }
  const out = changed ? current : url;
  if (url.length <= MAX_TOKEN) {
    if (unwrapMemo.size >= UNWRAP_MEMO_LIMIT) unwrapMemo.delete(unwrapMemo.keys().next().value);
    unwrapMemo.set(url, out);
  }
  return out;
}

/** True for a Google redirect link whose destination can be read. */
function isGoogleRedirect(url) {
  return typeof url === 'string' && unwrapGoogleRedirect(url) !== url;
}

/**
 * A link that is never a citation: a Google search link, or a Google
 * redirect whose destination cannot be read (it would count as google.com).
 */
const nonCitationMemo = new Map();
function isGoogleNonCitation(url) {
  if (typeof url !== 'string' || !/google\./i.test(url)) return false;
  const hit = nonCitationMemo.get(url);
  if (hit !== undefined) return hit;
  const real = unwrapGoogleRedirect(url);
  const out = isGoogleRedirectLink(real) || isGoogleSearchLink(real);
  if (url.length <= MAX_TOKEN) {
    if (nonCitationMemo.size >= UNWRAP_MEMO_LIMIT) nonCitationMemo.delete(nonCitationMemo.keys().next().value);
    nonCitationMemo.set(url, out);
  }
  return out;
}

/** A reference's own site as a bare host ("www.AceQuiz.ai/x" -> "acequiz.ai"), or ''. */
function referenceHost(v) {
  if (typeof v !== 'string') return '';
  const host = v.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split(/[/?#\s]/)[0].replace(/^www\./, '').replace(/\.$/, '');
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(host)) return '';
  if (GOOGLE_HOST.test(host) || GOOGLE_HOST.test(`www.${host}`)) return '';
  return host;
}

/**
 * The citation address of one DataForSEO reference (ai_overview_reference:
 * source, domain, url, title, text): its URL, a Google redirect read
 * offline, else (an unreadable token) the reference's own domain as
 * "https://<domain>/" (domain-level credit). Null for a Google search link,
 * or a redirect with no domain to fall back on.
 */
function referenceCitationUrl(ref) {
  if (!ref || typeof ref !== 'object') return null;
  const raw = typeof ref.url === 'string' ? ref.url.trim() : '';
  if (raw && !isGoogleNonCitation(raw)) {
    const real = unwrapGoogleRedirect(raw);
    // v3 review (C1): a token that decodes to an unsafe address (a private
    // host) falls back to the reference's domain like an unreadable one.
    if (real === raw || engine().isSafeCitationURL(real)) return real;
  }
  if (raw && isGoogleSearchLink(unwrapGoogleRedirect(raw))) return null;
  const host = referenceHost(ref.domain) || referenceHost(ref.source);
  return host ? `https://${host}/` : null;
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
  let removed = false;
  // v3 (C1): "[[1]](goto)" (a marker whose label holds brackets) too.
  let out = text.replace(/\[((?:\[[^\[\]\n]*\]|[^\[\]\n])*)\]\((https?:\/\/(?:www\.|m\.)?google\.[a-z.]{2,7}\/(?:goto|url|search)\/?\?[^)\s]*)\)/gi, (m, label, url) => {
    const sourceOnly = MARKER_LABEL.test(label) || GOOGLE_LABEL.test(label);
    // v3 (C1): an unreadable redirect or a Google search link is not a
    // source: the link goes, its text stays (a marker has none).
    if (isGoogleNonCitation(url)) {
      removed = true;
      return sourceOnly ? '' : label;
    }
    const real = unwrapGoogleRedirect(url);
    if (real === url) return m;
    if (!isSafeCitationURL(real)) return sourceOnly ? '' : label;
    return `[${sourceOnly ? domainOf(real) : label}](${real})`;
  });
  // Bare redirect URLs (not a link target).
  out = out.replace(/(^|[^(\w/])(https?:\/\/(?:www\.|m\.)?google\.[a-z.]{2,7}\/(?:goto|url)\/?\?[^\s)\]]+)/gi, (m, pre, url) => {
    if (isGoogleNonCitation(url)) {
      removed = true;
      return pre;
    }
    const real = unwrapGoogleRedirect(url);
    if (real === url) return m;
    return isSafeCitationURL(real) ? pre + real : pre;
  });
  if (removed) {
    // A marker taken out leaves no doubled space inside a line, no trailing
    // space and no "Sources:" line without sources.
    out = out.replace(/(?<=\S)[ \t]{2,}(?=\S)/g, ' ').replace(/[ \t]+$/gm, '')
      .replace(/(^|\n)Sources:[ \t]*(?:,[ \t]*)*(?=\n|$)/g, '$1').replace(/\n{3,}/g, '\n\n').trimEnd();
  }
  return dedupeAdjacentLinks(out);
}

/** "[a](u) [a](u)" -> "[a](u)" (same line, only spaces between). */
function dedupeAdjacentLinks(text) {
  let prev;
  let out = text;
  // v3 review (cost): a link is only looked for where "](" occurs, and its
  // label reads up to the next bracket (linear on a line of unclosed "[").
  if (!text.includes('](')) return text;
  do {
    prev = out;
    out = out.replace(/(\[(?:\[[^[\]\n]*\]|[^[\]\n])*\]\([^)\s]+\))(?:[ \t]*\1)+/g, '$1');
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
  // A marker without its pair (a highlight across a line break leaves two):
  // removed, one space kept between words. Review (issue 2): a space on one
  // side only ("is [Highlight start]best", "teams[Highlight end] and") is
  // kept too; "isbest" / "teamsand" glued brand names out of mention matching.
  // None at a line edge, before closing or after opening punctuation, or
  // between the marker and the bold it sits inside ("**[Highlight start] X").
  return out.replace(/([ \t]?)\[\s*highlight\s+(start|end)\s*\]([ \t]?)/gi, (m, a, kind, b, offset, s) => {
    if (a && b) return ' ';
    if (!a && !b) return '';
    const before = s[offset - 1] || '';
    const after = s[offset + m.length] || '';
    if (!before || !after || /\s/.test(before) || /\s/.test(after)) return '';
    if (/[.,;:!?)\]}”’…]/.test(after) || /[(\[{“‘]/.test(before)) return '';
    if (kind.toLowerCase() === 'start' ? /[*_]/.test(before) : /[*_]/.test(after)) return '';
    return ' ';
  });
}

// ─── Test report v3 (C2): Google's source chips ─────────────────────────────
// A chip is the site name Google shows after a sentence, with the number of
// other sources: "AceQuiz +3", "Salesforce +2", "Reddit·r/Productivity". The
// page text glues it to the sentence (after punctuation, a bold end, Thai
// script, a lower-case word) and before the markers. It is taken out before
// the answer is stored and analysed, so brand detection never sees it.

// Links and bare URLs are masked (same length) so a chip is never looked for
// inside them; a masked link right after a chip reads as "a marker follows".
const LINK_MASK = '\uE000';
const URL_MASK = '\uE001';
function maskLinks(text) {
  return text
    .replace(/\[(?:\[[^\[\]\n]*\]|[^\[\]\n])*\]\([^)\s]*\)/g, (m) => LINK_MASK.repeat(m.length))
    .replace(/https?:\/\/[^\s)\]"'<>\uE000]+/gi, (m) => URL_MASK.repeat(m.length));
}

// A chip word: a capital or digit first ("Scrap.io", "G2", "PCMag",
// "YouTube-OneHourProfessor"); a "." inside only before a lower-case letter
// or digit, so "CRM.Techila" is a sentence end, not one word.
const CW_BODY = "(?:[\\p{L}\\p{N}&'’_/\\-]|\\.(?=[\\p{Ll}\\p{N}]))*";
const CW_TITLE = `[\\p{Lu}\\p{N}]${CW_BODY}`;
const CW_ANY = `[\\p{L}\\p{N}]${CW_BODY}`;
// A lower-case site name must look like a host ("monday.com").
const CW_HOST = '\\p{Ll}[\\p{Ll}\\p{N}-]*(?:\\.[\\p{Ll}\\p{N}-]+)*\\.\\p{Ll}{2,}';
// "Techila Global Services", "Reddit·r/Productivity", "YouTube · OneHourProfessor".
const CHIP_NAME = `(?:${CW_TITLE}|${CW_HOST})(?: ${CW_TITLE}|[ \\t]?·[ \\t]?${CW_ANY}){0,5}`;
const COUNT = '[ \\u00A0\\u202F]\\+\\d{1,3}(?![\\p{L}\\p{N}%]|[.,]\\d)';
const CHIP_COUNTED = new RegExp(`(${CHIP_NAME})${COUNT}`, 'gu');
const CHIP_DOTTED = new RegExp(`${CW_TITLE}(?: ${CW_TITLE})*[ \\t]?·[ \\t]?${CW_ANY}(?:[ \\t]?·[ \\t]?${CW_ANY}| ${CW_TITLE}){0,4}`, 'gu');
const CHIP_TAIL = new RegExp(`${CW_TITLE}(?: ${CW_TITLE}){0,4}`, 'gu');
// v3 review (C2): a whole link label that is a chip ("[AceQuiz +3](url)", "[Reddit·r/Productivity](url)").
const CHIP_LINK = new RegExp(`\\[((?:${CHIP_NAME})${COUNT}|${CW_TITLE}(?: ${CW_TITLE})*[ \\t]?·[ \\t]?${CW_ANY})\\]\\((https?:\\/\\/[^)\\s]+)\\)`, 'gu');

const SENTENCE_END = /[.!?…。]/;
const CLOSE_GLUE = /[.!?…。)\]*_"”’»\uE000]/;
// A sentence end (maybe closed by bold / italic) glued to a capital or digit: what CHIP_TAIL needs.
const TAIL_HINT = /[.!?…。][*_]{0,3}[\p{Lu}\p{N}]/u;

// Review (Dec 19): the "." of a host name ("www.g2.com", "https://www.g2.com")
// is not a sentence end. The word before (links masked) is read.
function inHostName(mask, at) {
  const tok = mask.slice(Math.max(0, at - 300), at).split(/\s/).pop() || '';
  return /^\(?(?:https?:|www$|www\.)/i.test(tok) || /[/@\uE001]/.test(tok);
}

// Review (issue 10): nor is the "." inside a number ("4.5 [1]", "$49.99/user
// [](url)" lost its decimals: a digit before it, the chip read from a digit
// after it), nor, for a name without a count, the "." between a host's
// labels: a lower-case host name right after a host label continues that
// host ("app.hubspot.com" with the source domain "hubspot.com"). A counted
// one ("teams.monday.com +2") is still a chip.
function inDottedToken(mask, at, name, strict) {
  if (at < 2 || mask[at - 1] !== '.') return false;
  const before = mask[at - 2];
  if (/\p{Nd}/u.test(before) && /^\p{Nd}/u.test(name)) return true;
  return strict && /[\p{Ll}\p{Nd}-]/u.test(before) && /^\p{Ll}[\p{Ll}\p{Nd}-]*\.[\p{Ll}\p{Nd}]/u.test(name);
}

/**
 * Is the character before a chip a place a chip can be glued to? Sentence or
 * bold / link end, an invisible format character, a letter of another script
 * (Thai), or (name with a capital) a lower-case word ("teamsPipedrive").
 */
function chipGlue(mask, at, name, { strict = false } = {}) {
  if (at <= 0) return false;
  const prev = mask[at - 1];
  if (/\s/.test(prev)) return false;
  if (inHostName(mask, at) || inDottedToken(mask, at, name, strict)) return false;
  // No count: only after a sentence end, maybe closed by bold / italic
  // ("operations.**Scrap.io"), never after "**Best for teams:**".
  if (strict) return SENTENCE_END.test(prev) || /[.!?…。][*_]{1,3}$/.test(mask.slice(Math.max(0, at - 4), at));
  if (CLOSE_GLUE.test(prev) || /\p{Cf}/u.test(prev)) return true;
  if (/[\p{L}\p{M}]/u.test(prev) && !/\p{Script=Latin}/u.test(prev)) return true;
  if (/\p{Ll}/u.test(prev) && /^\p{Lu}/u.test(name)) {
    // The run of letters before is one lower-case word of 2+ letters, so a
    // camel-case name ("HubSpot", "AceQuiz", "iPhone") is never cut in two.
    const run = mask.slice(0, at).match(/\p{L}+$/u)[0];
    return run.length >= 2 && /^\p{Ll}+$/u.test(run);
  }
  return false;
}

/** What may follow a chip that has no count: a marker, the line end, or a new sentence. */
function chipEndsHere(mask, end) {
  const rest = mask.slice(end, end + 3);
  return /^[ \t]*(?:$|\n|\uE000|\[)/.test(mask.slice(end, end + 200)) || /^[ \t]+[\p{Lu}\p{N}]/u.test(rest);
}

/** Every range [start, end) the regex finds that `ok` accepts (left to right, no overlap). */
function chipRanges(mask, re, ok) {
  const out = [];
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(mask)) !== null) {
    const at = m.index;
    if (ok(m, at) && m[0].length > 0) {
      out.push([at, at + m[0].length]);
      re.lastIndex = at + m[0].length;
    } else {
      // One whole code point on: a "u" regex set inside a surrogate pair
      // starts again at the pair, which would match the same place forever.
      re.lastIndex = at + (mask.codePointAt(at) > 0xffff ? 2 : 1);
    }
  }
  return out;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Usable chip names: trimmed, 2-80 characters, one line, longest first. */
function chipNames(sourceNames) {
  return [...new Set((Array.isArray(sourceNames) ? sourceNames : [])
    .filter((n) => typeof n === 'string')
    .map((n) => n.trim().replace(/\s+/g, ' '))
    .filter((n) => n.length >= 2 && n.length <= 80 && /[\p{L}\p{N}]/u.test(n)))]
    .sort((a, b) => b.length - a.length);
}

/**
 * C2 (v3) / M2 (Dec 19): Google's inline source chips are removed, keeping
 * the sentence's own punctuation (and one space before a marker right after
 * it). Found by shape ("<Name> +N" glued to the text before; a name with "·";
 * a capitalised name glued after a sentence end that runs into a marker) and,
 * when `sourceNames` are given (the response's reference sources, titles and
 * domains, or a stored result's source names), by those names with or
 * without a count. Fixes the Dec 19 cut of "Scrap.io +2" to "Scrap.".
 */
function stripSourceChips(text, sourceNames = []) {
  if (typeof text !== 'string' || !text) return text;
  const names = chipNames(sourceNames);
  const nameRe = names.length > 0
    ? new RegExp(`(?:${names.map(escapeRe).join('|')})(${COUNT})?`, 'gu')
    : null;
  // v3 review (C2): a chip written as a link ("[AceQuiz +3](url)") is a
  // source marker, never a name: it keeps its link, named by its domain.
  let out = text.includes('](') ? text.replace(CHIP_LINK, (m, label, url) => `[${domainOf(url)}](${url})`) : text;
  for (let pass = 0; pass < 3; pass++) {
    const mask = maskLinks(out);
    // v3 review (read-time cost): a family runs only when the text holds what
    // each of its matches needs ("+<digit>", "·", a sentence end glued to a
    // capital); the same ranges, a fraction of the regex work.
    let ranges = [
      ...(/\+\d/.test(mask) ? chipRanges(mask, CHIP_COUNTED, (m, at) => chipGlue(mask, at, m[1])) : []),
      ...(mask.includes('·') ? chipRanges(mask, CHIP_DOTTED, (m, at) => chipGlue(mask, at, m[0]) && chipEndsHere(mask, at + m[0].length)) : []),
      ...(TAIL_HINT.test(mask) ? chipRanges(mask, CHIP_TAIL, (m, at) => chipGlue(mask, at, m[0], { strict: true })
        && /^[ \t]*(?:\uE000|\[\d)/.test(mask.slice(at + m[0].length, at + m[0].length + 40))) : []),
    ];
    if (nameRe) {
      ranges = ranges.concat(chipRanges(mask, nameRe, (m, at) => {
        // A name must not run on into a longer word ("G2" in "G2Crowd").
        const after = mask[at + m[0].length];
        if (!m[1] && after && /[\p{L}\p{N}]/u.test(after)) return false;
        // With a count, "teams. Pipedrive +2" (a space after a sentence end)
        // too. Without one, only right after a sentence, bold or link end,
        // and only before a marker, the line end or a new sentence.
        const spaced = !!m[1] && at >= 2 && mask[at - 1] === ' ' && SENTENCE_END.test(mask[at - 2]);
        const glued = chipGlue(mask, at, m[0], { strict: !m[1] });
        if (!spaced && !glued) return false;
        // v3 review (C2): after a space, a counted name is a chip only when a
        // marker, the line end or a new sentence follows ("teams. Pipedrive +2
        // seats are extra." is prose).
        if (!glued) return chipEndsHere(mask, at + m[0].length);
        return m[1] ? true : chipEndsHere(mask, at + m[0].length);
      }));
    }
    if (ranges.length === 0) break;
    ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const kept = [];
    for (const r of ranges) {
      if (kept.length > 0 && r[0] < kept[kept.length - 1][1]) continue;
      kept.push(r);
    }
    let next = out;
    for (let k = kept.length - 1; k >= 0; k--) {
      let [a, b] = kept[k];
      if (a >= 1 && next[a - 1] === ' ' && a >= 2 && SENTENCE_END.test(next[a - 2])) a -= 1;
      const glue = next[a - 1];
      const follow = mask[b];
      const space = glue && SENTENCE_END.test(glue) && (follow === LINK_MASK || follow === '[') ? ' ' : '';
      next = next.slice(0, a) + space + next.slice(b);
    }
    if (next === out) break;
    out = next;
  }
  return out;
}

/**
 * v3 review (C2, the live capture): an element read from its plain `text`
 * (no markdown) ends with its source chip after a space: "...eating and
 * fasting. Johns Hopkins Medicine". Only that trailing chip, and only one of
 * the element's own reference names (with or without a count), goes.
 */
function stripTrailingTextChip(text, names) {
  if (typeof text !== 'string' || !text) return text;
  for (const n of chipNames(names)) {
    const m = text.match(new RegExp(`[.!?…。][ \\t]+${escapeRe(n)}(?:${COUNT})?[ \\t]*$`, 'u'));
    if (m) return text.slice(0, m.index + 1);
  }
  return text;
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

// ─── Test report v3 (H2): names written twice ───────────────────────────────
// The rendered answers read "PipedrivePipedrive", "HubSpot Sales
// PricingHubSpot Sales Pricing", "AceQuiz Official WebsiteAceQuiz Official
// Website": the stored text holds a name next to its own copy, plain or as a
// link / bold run: X[X](url), [X](url)X, X [X](url), **X**X, X**X**, XX.

const NOT_LATIN_WORD = '(?![\\p{Script=Latin}\\p{N}])';
const NAME_RUN = "[\\p{Lu}\\p{N}][\\p{L}\\p{N}.&'’+\\-]*(?: [\\p{L}\\p{N}][\\p{L}\\p{N}.&'’+\\-]*){0,5}";
const PLAIN_DOUBLE = new RegExp(`(?<![\\p{Script=Latin}\\p{N}])(${NAME_RUN})\\1${NOT_LATIN_WORD}`, 'gu');
const BOLD_THEN_PLAIN = new RegExp(`\\*\\*(${NAME_RUN})\\*\\*\\1${NOT_LATIN_WORD}`, 'gu');
const PLAIN_THEN_BOLD = new RegExp(`(?<![\\p{Script=Latin}\\p{N}])(${NAME_RUN})\\*\\*\\1\\*\\*`, 'gu');
// v3 review (H2): both copies bold and glued, "**Pipedrive****Pipedrive**".
const BOLD_THEN_BOLD = new RegExp(`\\*\\*(${NAME_RUN})\\*\\*\\*\\*\\1\\*\\*`, 'gu');

/** A doubled name worth collapsing: 4+ characters with a letter (not "TomTom"-short). */
const doubleOk = (x) => typeof x === 'string' && x.length >= 4 && /\p{L}/u.test(x);

/** A link label that only names its source (a marker), not a name. */
const isMarkerLabel = (label) => MARKER_LABEL.test(label) || GOOGLE_LABEL.test(label);

/**
 * H2 (v3): a name next to its own copy is written once. A link copy stays a
 * link when it points at a real page (not a Google search or unreadable
 * redirect link); otherwise the plain name is kept. Word boundaries on both
 * sides, case-sensitive, 4+ characters, so real words survive.
 */
function collapseRepeatedNames(text) {
  if (typeof text !== 'string' || !text) return text;
  let out = collapseLinkDoubles(text);
  // Bold forms: **X****X** -> **X**, **X**X -> **X**, X**X** -> X (Dec 19 covers "X **X**").
  out = out.replace(BOLD_THEN_BOLD, (m, x) => (doubleOk(x) ? `**${x}**` : m));
  out = out.replace(BOLD_THEN_PLAIN, (m, x) => (doubleOk(x) ? `**${x}**` : m));
  out = out.replace(PLAIN_THEN_BOLD, (m, x) => (doubleOk(x) ? x : m));
  // Plain: XX -> X.
  out = out.replace(PLAIN_DOUBLE, (m, x) => (doubleOk(x) ? x : m));
  return out;
}

/** X[X](url), X [X](url), **X**[X](url), [X](url)X, [X](url) X, [X](url)**X**: one copy. */
function collapseLinkDoubles(text) {
  if (!text.includes('](')) return text;
  let res = '';
  let i = 0;
  while (i < text.length) {
    const at = text.indexOf('[', i);
    if (at === -1) { res += text.slice(i); break; }
    const link = readLink(text, at);
    if (!link) { res += text.slice(i, at + 1); i = at + 1; continue; }
    res += text.slice(i, at);
    const label = link.label.replace(/\s+/g, ' ').trim();
    let md = text.slice(at, link.end);
    let end = link.end;
    if (label.length >= 2 && !isMarkerLabel(label) && /^[\p{Lu}\p{N}]/u.test(label) && text[at - 1] !== '!') {
      const esc = escapeRe(label);
      const real = !isGoogleNonCitation(link.url);
      const pm = res.match(new RegExp(`(?<![\\p{Script=Latin}\\p{N}])(?:\\*\\*${esc}\\*\\*|${esc})[ \\t]?$`, 'u'));
      const am = pm ? null : text.slice(end).match(new RegExp(`^[ \\t]?(?:\\*\\*${esc}\\*\\*|${esc})${NOT_LATIN_WORD}`, 'u'));
      if (pm) {
        res = res.slice(0, res.length - pm[0].length);
        md = real ? md : label;
      } else if (am) {
        end += am[0].length;
        md = real ? md : label;
      }
    }
    res += md;
    i = end;
  }
  return res;
}

// v3 review (read-time cost): a label or address longer than any real link is
// not one, so a long line of unclosed "[" is read in linear time, not quadratic.
const MAX_LINK_LABEL = 1000;
const MAX_LINK_URL = MAX_TOKEN + 1024;

/** One markdown link at s[i] === '[' (labels may hold "[1]"), or null. */
function readLink(s, i) {
  let j = i + 1;
  let depth = 1;
  for (; j < s.length; j++) {
    const ch = s[j];
    if (ch === '\n' || j - i > MAX_LINK_LABEL) return null;
    if (ch === '[') depth++;
    else if (ch === ']') { depth--; if (depth === 0) break; }
  }
  if (j >= s.length || s[j + 1] !== '(') return null;
  let k = j + 2;
  let parens = 1;
  for (; k < s.length; k++) {
    const ch = s[k];
    if (/\s/.test(ch) || k - j > MAX_LINK_URL) return null;
    if (ch === '(') parens++;
    else if (ch === ')') { parens--; if (parens === 0) break; }
  }
  if (k >= s.length || k === j + 2) return null;
  return { label: s.slice(i + 1, j), url: s.slice(j + 2, k), end: k + 1 };
}

/**
 * v3 (C1, H2): Google's in-text entity links ("[Pipedrive](https://www.google
 * .com/search?q=Pipedrive)") are not sources: the link goes, its text stays
 * (a marker label goes with it).
 */
function unlinkGoogleSearch(text) {
  if (typeof text !== 'string' || !/google\.[a-z.]{2,7}\/search/i.test(text)) return text;
  return text.replace(/\[((?:\[[^\[\]\n]*\]|[^\[\]\n])*)\]\((https?:\/\/(?:www\.|m\.)?google\.[a-z.]{2,7}\/search\/?\?[^)\s]*)\)/gi, (m, label, url) => {
    if (!isGoogleSearchLink(url)) return m;
    return isMarkerLabel(label) ? '' : label;
  });
}

// "I'll search for current information on X." / "Let me search ..." /
// "I will look up ..." at the very start, up to its sentence end.
// Review: an abbreviation's period ("HubSpot vs. Pipedrive") does not end it.
// Review (issue 9): nor does "No. 1", nor an initialism's ("the U.S. market",
// "U.K."): it cut "I'll check the U.S. market first. HubSpot leads." to
// "S. market first. ...". The sentence ends at the text's end, before
// whitespace (after an initialism, only before a word that is not lower
// case), or before a capital glued to it (blocks joined as written: "X.Based
// on") that is not an initialism's next letter ("U.S").
const TOOL_PREAMBLE = /^\s*(?:I['’]ll|I will|Let me|I'm going to|I am going to)\s+(?:also\s+)?(?:search|look up|look for|check|find)\b[^\n]{0,300}?(?<!\b(?:vs|e\.g|i\.e|etc|approx|Inc|Ltd|Corp|Co|Mr|Ms|Dr|St|No))[.:!](?=\s*$|(?<!\.[A-Z]\.)\s|\s+[^\sa-z]|[A-Z](?!\.))\s*/;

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

// Bug report v3 (M1, lane B): the app-answer rules live in
// aiTrackerAppAnswer.js (pure, no requires at load time).
const appAnswer = require('./aiTrackerAppAnswer');

/**
 * M3 / v3 M1: the trailing block of follow-up suggestion lines an app answer
 * ends with (before an appended "Sources:" line, which is kept). Only a block
 * at the very end, and never the whole answer. v3: a line that goes on after
 * the arrow ("Compare HubSpot vs. Pipedrive vs. Salesforce -> <prompt>") is a
 * suggestion too when it starts with a request (aiTrackerAppAnswer).
 */
function stripTrailingSuggestions(text) {
  return appAnswer.stripSuggestionBlock(text);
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
  // v3: Google search links unlinked (H2: "Pipedrive[Pipedrive](search)"),
  // doubled names written once, chips out (C2), then the Dec 19 bold forms
  // and one more collapse for a double the chip removal brought together.
  let out = unlinkGoogleSearch(convertHighlights(text));
  out = collapseRepeatedNames(out);
  out = stripSourceChips(out, sourceNames);
  out = collapseDoubledNames(out);
  return collapseRepeatedNames(out);
}

/** The chip names a stored result still knows: its sources' site names, titles and real domains. */
function storedSourceNames(sources) {
  const out = [];
  for (const s of Array.isArray(sources) ? sources : []) {
    if (!s || typeof s !== 'object') continue;
    if (typeof s.sourceName === 'string') out.push(s.sourceName);
    if (typeof s.title === 'string') out.push(s.title);
    const host = referenceHost(s.domain);
    if (host) out.push(host);
  }
  return out;
}

/**
 * One stored answer's text repaired for reading (pure, idempotent).
 * `platformId` and `source` pick the engine-specific rules; `sourceNames`
 * (Google) the chip names the stored result knows.
 */
function repairAnswerText(text, { platformId = null, source = null, sourceNames = [] } = {}) {
  if (typeof text !== 'string' || !text) return text;
  let out = unwrapAnswerLinks(text);
  if (GOOGLE_ENGINES.has(platformId)) out = cleanGoogleText(out, { sourceNames });
  if (platformId === 'claude') out = stripToolPreamble(out);
  if (APP_ENGINES.has(platformId) && source === 'app') out = appAnswer.cleanAppAnswerText(out); // v3 M1: suggestions + questionnaire
  return out;
}

/** A Google redirect or search link (readable or not). */
const isGoogleLink = (u) => typeof u === 'string' && (isGoogleRedirectLink(u) || isGoogleSearchLink(u));

/**
 * Cited URLs with every Google redirect unwrapped, then safety-checked,
 * normalised and deduped on the real address (first-seen order). v3 (C1): a
 * redirect whose destination cannot be read, and a Google search link, are
 * not citations (never google.com): they are left out.
 */
function repairCitedUrls(urls) {
  if (!Array.isArray(urls)) return urls;
  if (!urls.some(isGoogleLink)) return urls;
  const { isSafeCitationURL, normalizeCitationUrl } = engine();
  const out = [];
  const seen = new Set();
  for (const raw of urls) {
    if (typeof raw !== 'string') continue;
    if (isGoogleNonCitation(raw)) continue;
    const real = unwrapGoogleRedirect(raw);
    if (!isSafeCitationURL(real)) continue;
    const norm = normalizeCitationUrl(real);
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

/**
 * Stored `sources` evidence with redirect URLs unwrapped (domain from the
 * real URL). v3 (C1): an unreadable redirect falls back to the source's own
 * domain ("https://<domain>/"), else it goes, like a Google search link.
 */
function repairSources(sources) {
  if (!Array.isArray(sources) || !sources.some((s) => s && isGoogleLink(s.url))) return sources;
  const { isSafeCitationURL } = engine();
  const out = [];
  const seen = new Set();
  for (const s of sources) {
    if (!s || typeof s !== 'object') continue;
    let real = s.url;
    if (isGoogleNonCitation(s.url)) {
      if (isGoogleSearchLink(unwrapGoogleRedirect(s.url))) continue;
      const host = referenceHost(s.domain) || referenceHost(s.sourceName);
      if (!host) continue;
      real = `https://${host}/`;
    } else {
      real = unwrapGoogleRedirect(s.url);
    }
    if (real !== s.url && !isSafeCitationURL(real)) continue;
    if (seen.has(real)) continue;
    seen.add(real);
    out.push(real === s.url ? s : { ...s, url: real, domain: domainOf(real) || s.domain });
  }
  return out;
}

/**
 * v3 (C2, old results): how often the answer names the own brand as itself,
 * with the same rule the scan used (rankByAnswerText), its aliases included.
 * Null when it cannot be measured.
 */
function ownMentionCount(text, brandRanking, ownBrand, brandAliases = []) {
  if (typeof text !== 'string' || !ownBrand) return null;
  try {
    const list = (Array.isArray(brandRanking) ? brandRanking : []).filter((b) => b && typeof b.brandName === 'string');
    const aliases = (Array.isArray(brandAliases) ? brandAliases : [])
      .filter((a) => typeof a === 'string' && a.trim().length >= 3)
      .map((a) => ({ brandName: a.trim(), isTargetBrand: true, mentionCount: 1 }));
    const ranked = engine().__test.rankByAnswerText([...list, ...aliases], text, ownBrand);
    const own = ranked.find((b) => b && b.isTargetBrand);
    return own ? own.mentionCount : 0;
  } catch {
    return null;
  }
}

/**
 * v3 (C2): a Google result whose only own-brand mentions were source chips
 * (or doubled copies) reads as measured after the repair: no mention left ->
 * not mentioned, no rank; fewer -> the lower count. Only ever lowers, and only
 * when the repaired text holds fewer mentions than the stored one.
 */
function correctOwnMention(pl, original, repaired, { ownBrand = null, brandAliases = [] } = {}) {
  if (!GOOGLE_ENGINES.has(pl.platformId) || !ownBrand || original === repaired) return false;
  if (!pl.mentioned || pl.error || pl.noAnswer || pl.analysisDegraded) return false;
  const before = ownMentionCount(original, pl.brandRanking, ownBrand, brandAliases);
  const after = ownMentionCount(repaired, pl.brandRanking, ownBrand, brandAliases);
  if (before === null || after === null || after >= before) return false;
  const list = Array.isArray(pl.brandRanking) ? pl.brandRanking : [];
  if (after === 0) {
    pl.mentioned = false;
    pl.position = null;
    pl.rank = null;
    pl.rankTotal = null;
    pl.brandRanking = list.filter((b) => !(b && b.isTargetBrand));
    return true;
  }
  const own = list.find((b) => b && b.isTargetBrand);
  if (own && Number.isFinite(own.mentionCount) && own.mentionCount > after) {
    pl.brandRanking = list.map((b) => (b === own ? { ...b, mentionCount: after } : b));
    return true;
  }
  return false;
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
function repairPlatformResult(pl, { domain = null, ownBrand = null, brandAliases = [], ownDomains = [], creditOnly = false } = {}) {
  if (!pl || typeof pl !== 'object') return false;
  // v3 M1 (lane B): app answers first, so the mentions that only the app's
  // buttons / questionnaire made are dropped with that text.
  let changed = appAnswer.repairAppResult(pl, { domain, ownDomains, brandAliases });
  const memo = repairedText.get(pl);
  if (typeof pl.aiResponse === 'string' && pl.aiResponse && (!memo || memo.text !== pl.aiResponse)) {
    const original = pl.aiResponse;
    // v3 (C2): a Google result's stored source names find its chips too.
    const sourceNames = GOOGLE_ENGINES.has(pl.platformId) ? storedSourceNames(pl.sources) : [];
    const text = repairAnswerText(original, { platformId: pl.platformId, source: pl.source || null, sourceNames });
    if (text !== original) { pl.aiResponse = text; changed = true; }
    repairedText.set(pl, { text, original, corrected: !!ownBrand });
    // v3 (C2): a mention only a chip (or a doubled copy) made goes with it.
    if (correctOwnMention(pl, original, text, { ownBrand, brandAliases })) changed = true;
  } else if (memo && ownBrand && !memo.corrected && memo.text === pl.aiResponse) {
    // v3 review (C2): repaired first without the brand (a report's first
    // pass), the chip-only mention is still corrected once the brand is known.
    memo.corrected = true;
    if (correctOwnMention(pl, memo.original, memo.text, { ownBrand, brandAliases })) changed = true;
  }
  const urls = repairCitedUrls(pl.citedUrls);
  if (urls !== pl.citedUrls) {
    pl.citedUrls = urls;
    pl.citationCount = urls.length;
    const sites = [domain, ...(Array.isArray(ownDomains) ? ownDomains : [])].filter((d) => typeof d === 'string' && d.trim());
    if (sites.length > 0) {
      const match = urls.some((u) => sites.some((d) => engine().urlMatchesDomain(u, d)));
      // v3 review (C1): read time only adds the credit the real addresses
      // earn (a stored "cited" is never turned off there); the migration
      // recomputes it.
      pl.cited = creditOnly ? (pl.cited === true || match) : match;
    }
    changed = true;
  }
  const sources = repairSources(pl.sources);
  if (sources !== pl.sources) { pl.sources = sources; changed = true; }
  return changed;
}

/**
 * v3 review (C1): at read time (no `domain` given) the monitor in scope
 * (brandProfile.runWithTracker: the dashboard, the monitor routes) names the
 * sites, so an old answer whose Google redirects now read as your pages is
 * credited as citing you. Credit only: a stored "cited" stays.
 */
function readTimeSites(opts) {
  if (opts.domain) return opts;
  let p = null;
  try { p = require('./aiTrackerBrandProfile').activeProfile(); } catch { p = null; }
  if (!p || !p.mainDomain) return opts;
  const own = Array.isArray(opts.ownDomains) ? opts.ownDomains : [];
  const aliases = Array.isArray(opts.brandAliases) && opts.brandAliases.length > 0 ? opts.brandAliases : (Array.isArray(p.aliases) ? p.aliases : []);
  return { ...opts, domain: p.mainDomain, ownDomains: [...own, ...(Array.isArray(p.ownDomains) ? p.ownDomains : [])], brandAliases: aliases, creditOnly: true };
}

/** Every platform result of every scan, in place. Returns the scans. */
function repairScansInPlace(scans, opts = {}) {
  const o = readTimeSites(opts || {});
  for (const scan of Array.isArray(scans) ? scans : (scans instanceof Set ? [...scans] : [])) {
    for (const r of (scan && scan.results) || []) {
      for (const pl of (r && r.platforms) || []) repairPlatformResult(pl, o);
    }
  }
  return scans;
}

module.exports = {
  unwrapGoogleRedirect,
  isGoogleRedirect,
  // v3 (C1): the /goto decoder and Google link checks.
  decodeGotoToken,
  isGoogleRedirectLink,
  isGoogleSearchLink,
  isGoogleNonCitation,
  referenceCitationUrl,
  referenceHost,
  unlinkGoogleSearch,
  collapseRepeatedNames,
  correctOwnMention,
  storedSourceNames,
  unwrapAnswerLinks,
  convertHighlights,
  stripSourceChips,
  stripTrailingTextChip,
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
