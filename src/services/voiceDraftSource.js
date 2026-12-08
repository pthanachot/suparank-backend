'use strict';

/**
 * Brand Voice QA round 3, recommendation 7.3(a): start a voice from the
 * client's own content. The page sends a URL or pasted text; this module
 * fetches the page safely, pulls out its readable text, builds the model
 * prompt, and turns the model's JSON into voice settings that are checked and
 * clamped field by field (never trusted as sent).
 *
 * URL fetches go through the shared SSRF guard (services/ssrfGuard, the
 * sitemap crawler's): http(s) only, no credentials, no private, loopback or
 * link-local address, and every redirect hop is checked again (redirects are
 * followed by hand, at most 5). Bodies are capped (2 MB) and the whole fetch
 * times out (20 s; DNS 5 s, a silent socket 15 s).
 *
 * Round 3 trace (D2, DNS rebinding): each hop resolves its host ONCE, checks
 * every address, and connects through a pinned lookup that only hands out
 * those checked addresses (ssrfGuard.resolveAllowedAddresses + pinnedLookup).
 * A plain fetch resolved the name again when it connected, so a name that
 * answered a public address to the check and a private one to the connect
 * reached the private address. Every failure to load a page (refused,
 * timed out, TLS, an HTTP error status) gets the same message, so the answer
 * can't be used to map which ports answer. The page title is capped.
 */

const http = require('http');
const https = require('https');
const net = require('net');
const zlib = require('zlib');
const cheerio = require('cheerio');
const { resolveAllowedAddresses, pinnedLookup } = require('./ssrfGuard');
const { normalizeWordList } = require('./brandVoiceMarkdown');

const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;
const SOCKET_IDLE_MS = 15_000;
const DNS_TIMEOUT_MS = 5000;
const MAX_SOURCE_CHARS = 8000;
const MIN_SOURCE_WORDS = 60;
const MAX_TEXT_INPUT_CHARS = 20_000;
const MAX_TITLE_CHARS = 120;
const MAX_SUMMARY_CHARS = 240;

// The user-facing refusals. LOAD_FAILED is the one answer for every failure
// to load a page, whatever the cause.
const BAD_ADDRESS = 'Enter a full web address, starting with https://.';
const NOT_PUBLIC = 'That address can’t be read. Use a public web page.';
const LOAD_FAILED = 'Could not load that page. Check the address and try again.';
const TOO_LARGE = 'That page is too large to read. Paste a part of its text instead.';

const HABIT_KEYS = ['questions-as-headings', 'short-paragraphs', 'numbered-lists', 'bold-openers', 'no-intro-filler'];
const PERSPECTIVES = ['you', 'we', 'they'];
const STYLES = ['short', 'mixed', 'detailed'];
const SLIDERS = ['formality', 'warmth', 'humor', 'technicality'];
const MAX_DRAFT_WORDS = 8;

/** A user-facing refusal (400): the message is safe to show. */
class DraftSourceError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DraftSourceError';
  }
}

function countWords(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean).length;
}

/** At most `max` characters (code points), trimmed. */
function capChars(s, max) {
  const chars = [...String(s || '')];
  return (chars.length > max ? chars.slice(0, max).join('') : chars.join('')).trim();
}

/** The readable text of an HTML page: main or article if there is one, without scripts, menus and footers. */
function extractReadableText(html) {
  const $ = cheerio.load(String(html || ''));
  $('script, style, noscript, svg, iframe, template, nav, header, footer, aside, form, button').remove();
  // D2: the title goes back to the page as it is, so it is capped.
  const title = capChars($('title').first().text().replace(/\s+/g, ' ').trim(), MAX_TITLE_CHARS);
  let root = $('main').first();
  if (!root.length || countWords(root.text()) < MIN_SOURCE_WORDS) root = $('article').first();
  if (!root.length || countWords(root.text()) < MIN_SOURCE_WORDS) root = $('body').first();
  // Block elements end a line, so sentences from two paragraphs do not run together.
  root.find('p, li, h1, h2, h3, h4, h5, h6, br, div, section, blockquote, td').each((_, el) => {
    $(el).append('\n');
  });
  const text = (root.length ? root.text() : $.root().text())
    .replace(/[ \t ]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
  return { title, text: text.slice(0, MAX_SOURCE_CHARS) };
}

/** A header's value as one lower-case string ('' when absent). */
function headerOf(res, name) {
  const v = res && res.headers ? res.headers[name] : undefined;
  return (Array.isArray(v) ? v.join(', ') : String(v || '')).trim().toLowerCase();
}

/** The response body as plain bytes: gzip, deflate and br are decoded. null for an unknown coding. */
function decodedBody(res) {
  const encoding = headerOf(res, 'content-encoding');
  let decoder = null;
  if (encoding === 'gzip' || encoding === 'x-gzip') decoder = zlib.createGunzip();
  else if (encoding === 'deflate') decoder = zlib.createInflate();
  else if (encoding === 'br') decoder = zlib.createBrotliDecompress();
  else if (encoding && encoding !== 'identity') return null;
  if (!decoder) return res;
  res.on('error', (err) => decoder.destroy(err));
  return res.pipe(decoder);
}

/**
 * Read a response body up to the cap (a bigger page is refused, not cut
 * mid-way). The cap counts the decoded bytes, so a small compressed body
 * can't unpack into a huge one.
 */
async function readCapped(res) {
  const declared = Number(headerOf(res, 'content-length') || 0);
  const encoding = headerOf(res, 'content-encoding');
  if ((!encoding || encoding === 'identity') && declared > MAX_BODY_BYTES) {
    res.destroy();
    throw new DraftSourceError(TOO_LARGE);
  }
  const stream = decodedBody(res);
  if (!stream) {
    res.destroy();
    throw new DraftSourceError(LOAD_FAILED);
  }
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_BODY_BYTES) throw new DraftSourceError(TOO_LARGE);
      chunks.push(buf);
    }
  } catch (err) {
    res.destroy();
    if (err instanceof DraftSourceError) throw err;
    throw new DraftSourceError(LOAD_FAILED);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The URL as typed, when it is a full http(s) address; else a DraftSourceError. No network. */
function checkUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('scheme');
    return u.href;
  } catch {
    throw new DraftSourceError(BAD_ADDRESS);
  }
}

/**
 * One GET to the hop's checked addresses only: the socket's lookup is pinned
 * to them (D2), with no connection pooling. Resolves with the response once
 * its headers are in.
 */
function requestOnce(urlStr, addresses, { httpRequest, signal }) {
  const url = new URL(urlStr);
  const isHttps = url.protocol === 'https:';
  const request = httpRequest || (isHttps ? https.request : http.request);
  const host = url.hostname.startsWith('[') && url.hostname.endsWith(']') ? url.hostname.slice(1, -1) : url.hostname;
  return new Promise((resolve, reject) => {
    let req;
    try {
      req = request({
        protocol: url.protocol,
        hostname: host,
        port: url.port ? Number(url.port) : undefined,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; SupaRankBot/1.0; brand voice draft)',
          Accept: 'text/html,text/plain;q=0.9',
          'Accept-Encoding': 'gzip, deflate, br',
        },
        lookup: pinnedLookup(addresses),
        agent: false,
        timeout: SOCKET_IDLE_MS,
        signal,
        ...(isHttps && !net.isIP(host) ? { servername: host } : {}),
      }, resolve);
    } catch (err) {
      reject(err);
      return;
    }
    req.on('timeout', () => req.destroy(new Error('socket timeout')));
    req.on('error', reject);
    req.end();
  });
}

/**
 * Fetch a public page and return its readable text. Every hop is resolved
 * once, checked, and connected through a pinned lookup (D2). `deps` is the
 * test seam: { resolver, httpRequest, signal, dnsTimeoutMs }. `signal` stops
 * the fetch (the client left).
 * @returns {Promise<{ host: string, title: string, text: string }>}
 */
async function fetchReadableText(rawUrl, deps = {}) {
  let current = checkUrl(rawUrl);
  const deadline = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const signal = deps.signal ? AbortSignal.any([deps.signal, deadline]) : deadline;
  let res;
  for (let hop = 0; ; hop += 1) {
    let target;
    try {
      target = await resolveAllowedAddresses(current, { resolver: deps.resolver, timeoutMs: deps.dnsTimeoutMs || DNS_TIMEOUT_MS });
    } catch (err) {
      // A refused address says so; a name that does not resolve (or not in
      // time) is a page that can't be loaded.
      throw new DraftSourceError(err && err.code === 'SSRF_BLOCKED' ? NOT_PUBLIC : LOAD_FAILED);
    }
    try {
      res = await requestOnce(current, target.addresses, { httpRequest: deps.httpRequest, signal });
    } catch {
      throw new DraftSourceError(LOAD_FAILED);
    }
    const status = res.statusCode || 0;
    const location = status >= 300 && status < 400 ? res.headers.location : null;
    if (!location) break;
    res.resume();
    if (hop >= MAX_REDIRECTS) throw new DraftSourceError('That page redirects too many times.');
    try {
      current = new URL(String(location), current).href;
    } catch {
      throw new DraftSourceError(LOAD_FAILED);
    }
  }
  const status = res.statusCode || 0;
  if (status < 200 || status >= 300) {
    res.resume();
    throw new DraftSourceError(LOAD_FAILED);
  }
  const type = headerOf(res, 'content-type');
  if (type && !type.includes('text/html') && !type.includes('text/plain') && !type.includes('application/xhtml')) {
    res.resume();
    throw new DraftSourceError('That address is not a web page. Paste its text instead.');
  }
  const body = await readCapped(res);
  const { title, text } = type.includes('text/plain') ? { title: '', text: body.slice(0, MAX_SOURCE_CHARS) } : extractReadableText(body);
  if (countWords(text) < MIN_SOURCE_WORDS) {
    throw new DraftSourceError('That page has too little text to learn from. Try an article or an About page.');
  }
  return { host: new URL(current).hostname.replace(/^www\./, ''), title, text };
}

/** Pasted text, tidied and checked. */
function readPastedText(raw) {
  const text = String(raw || '').slice(0, MAX_TEXT_INPUT_CHARS).replace(/\r\n/g, '\n').trim();
  if (countWords(text) < MIN_SOURCE_WORDS) {
    throw new DraftSourceError(`Paste at least ${MIN_SOURCE_WORDS} words of the client's writing.`);
  }
  return text.slice(0, MAX_SOURCE_CHARS);
}

/** The model's task: describe the writing as voice settings, as JSON only. */
function buildDraftPrompt() {
  return `You analyse the writing style of a text and describe it as brand voice settings.
Return ONLY one JSON object, with no text before or after it, in this shape:
{"formality":0-100,"warmth":0-100,"humor":0-100,"technicality":0-100,"perspective":"you"|"we"|"they","sentenceStyle":"short"|"mixed"|"detailed","formattingHabits":[],"useWords":[],"summary":""}

How to judge:
- formality: 0 is chatty and casual, 100 is formal and corporate.
- warmth: 0 is neutral and factual, 100 is warm and encouraging.
- humor: 0 is serious, 100 is playful and witty.
- technicality: 0 is plain language for anyone, 100 is expert jargon.
- perspective: "you" if it mostly speaks to the reader, "we" if it mostly speaks as the company, "they" if it mostly describes other people.
- sentenceStyle: "short" if most sentences have 12 words or fewer, "detailed" if most have 20 or more, else "mixed".
- formattingHabits: only from this list, and only if the text clearly does it: "questions-as-headings", "short-paragraphs", "numbered-lists", "bold-openers", "no-intro-filler".
- useWords: up to ${MAX_DRAFT_WORDS} distinctive words or short phrases the text itself uses often and that carry its voice. Copy them exactly from the text. No brand names, product names, people or numbers.
- summary: one short sentence that describes the voice. No facts about the company.`;
}

/** The first JSON object in the model's answer, or null. */
function parseJsonObject(raw) {
  const s = String(raw || '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const obj = JSON.parse(s.slice(start, end + 1));
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The model's answer as voice settings, every field checked and clamped:
 * sliders are whole numbers from 0 to 100 (a missing one keeps `base`),
 * perspective and sentence style must be known values, habits are filtered to
 * the known keys, and always-use words must really appear in the source text
 * (so the model can't invent them), at most 8, 40 characters each. Never-use
 * words are never drafted: a page can show how a brand writes, not what it bans.
 * @returns {{ settings: object, summary: string }|null} null when the answer has no usable JSON
 */
function parseDraftSettings(raw, sourceText, base) {
  const obj = parseJsonObject(raw);
  if (!obj) return null;
  const out = { ...base };
  let used = 0;
  for (const key of SLIDERS) {
    const n = Number(obj[key]);
    if (obj[key] !== undefined && obj[key] !== null && obj[key] !== '' && Number.isFinite(n)) {
      out[key] = Math.max(0, Math.min(100, Math.round(n)));
      used += 1;
    }
  }
  if (PERSPECTIVES.includes(obj.perspective)) { out.perspective = obj.perspective; used += 1; }
  if (STYLES.includes(obj.sentenceStyle)) { out.sentenceStyle = obj.sentenceStyle; used += 1; }
  if (Array.isArray(obj.formattingHabits)) {
    out.formattingHabits = [...new Set(obj.formattingHabits.filter((h) => typeof h === 'string' && HABIT_KEYS.includes(h)))];
  }
  const source = String(sourceText || '');
  const words = Array.isArray(obj.useWords) ? normalizeWordList(obj.useWords.filter((w) => typeof w === 'string')) : [];
  out.useWords = words
    .filter((w) => [...w].length <= 40 && !/\d/.test(w))
    .filter((w) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(w).replace(/\s+/g, '\\s+')}(?![\\p{L}\\p{N}])`, 'iu').test(source))
    .slice(0, MAX_DRAFT_WORDS);
  out.avoidWords = Array.isArray(base?.avoidWords) ? [...base.avoidWords] : [];
  if (used === 0) return null;
  const summary = typeof obj.summary === 'string' ? cleanSummary(obj.summary) : '';
  return { settings: out, summary };
}

/**
 * The model's one-sentence summary as the page may show it (round 3 trace,
 * N8): one line, no em or en dash used as a dash (a comma instead, as the
 * page's copy rules ask), at most 240 characters.
 */
function cleanSummary(raw) {
  const text = String(raw || '')
    .replace(/\s+/g, ' ')
    // An em dash always; an en dash only between spaces ("10–20" stays).
    .replace(/\s*—\s*/g, ', ')
    .replace(/\s+–\s+/g, ', ')
    .replace(/,\s*,/g, ',')
    .replace(/,\s*([.!?])/g, '$1')
    .replace(/^,\s*/, '')
    .trim();
  return capChars(text, MAX_SUMMARY_CHARS);
}

module.exports = {
  DraftSourceError,
  extractReadableText,
  fetchReadableText,
  checkUrl,
  readPastedText,
  buildDraftPrompt,
  parseDraftSettings,
  cleanSummary,
  MIN_SOURCE_WORDS,
  MAX_TITLE_CHARS,
  LOAD_FAILED,
};
