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
const { sentenceStats } = require('./voiceOutputCheck');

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
const BAD_ADDRESS = 'Enter a web address, like client-site.com/about.';
const NOT_PUBLIC = 'That address can’t be read. Use a public web page.';
const LOAD_FAILED = 'Could not load that page. Check the address and try again.';
const TOO_LARGE = 'That page is too large to read. Paste a part of its text instead.';

const HABIT_KEYS = ['questions-as-headings', 'short-paragraphs', 'numbered-lists', 'bold-openers', 'no-intro-filler'];
const PERSPECTIVES = ['you', 'we', 'they'];
const STYLES = ['short', 'mixed', 'detailed'];
const SLIDERS = ['formality', 'warmth', 'humor', 'technicality'];
const MAX_DRAFT_WORDS = 8;

/**
 * A user-facing refusal (400): the message is safe to show. `fetched` (round
 * 4) is true when a page was requested over HTTP before the refusal (a page
 * with too little text, an error status), false when it was refused before
 * any request (a bad, blocked, private or unknown address).
 */
class DraftSourceError extends Error {
  constructor(message, { fetched = false } = {}) {
    super(message);
    this.name = 'DraftSourceError';
    this.fetched = fetched;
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
  // Tracer fix (M10): a line break inside a paragraph's source is only
  // wrapping. Whitespace inside text nodes becomes one space first; only the
  // block elements below end a line.
  root.find('*').addBack().contents().each((_, node) => {
    if (node.type === 'text' && typeof node.data === 'string') node.data = node.data.replace(/\s+/g, ' ');
  });
  // Round 4 (M10): keep the marks the draft reads its habits from. A numbered
  // list item starts "1. ", and a paragraph or item that opens in bold keeps
  // "**" around that opener.
  root.find('ol').each((_, ol) => {
    $(ol).children('li').each((i, li) => { $(li).prepend(`${i + 1}. `); });
  });
  // Verifier fix: bullet items and headings keep a mark, so unwrapLines keeps
  // them on their own lines and the sentence length measures the prose only.
  root.find('ul').each((_, ul) => {
    $(ul).children('li').each((_i, li) => { $(li).prepend('- '); });
  });
  root.find('h1, h2, h3, h4, h5, h6').each((_, h) => { $(h).prepend('## '); });
  root.find('p > strong:first-child, p > b:first-child, li > strong:first-child, li > b:first-child').each((_, el) => {
    const parentText = $(el).parent().text().replace(/^\s*\d+\.\s*/, '').trimStart();
    const own = $(el).text().trim();
    if (own && parentText.startsWith(own)) $(el).replaceWith(`**${own}**`);
  });
  // Block elements end a line, so sentences from two paragraphs do not run together.
  root.find('p, li, h1, h2, h3, h4, h5, h6, br, div, section, blockquote, td').each((_, el) => {
    $(el).append('\n');
  });
  // A paragraph ends in a blank line, as pasted text does ("short paragraphs"
  // reads blank-line blocks only).
  root.find('p, blockquote').each((_, el) => { $(el).append('\n'); });
  const text = (root.length ? root.text() : $.root().text())
    .replace(/[ \t ]+/g, ' ')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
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

/**
 * CE10 minor: a bare domain ("acequiz.ai", "acequiz.ai/about") gets https://.
 * Only a value with no scheme of its own ("javascript:", "mailto:", "http:"
 * and "localhost:3000" keep theirs and are judged as typed), no spaces, and a
 * dot in the host part. The SSRF guard still checks the result on every hop.
 */
function withScheme(raw) {
  const s = String(raw || '').trim();
  if (!s || /\s/.test(s) || s.startsWith('/') || s.includes('://')) return s;
  if (/^[a-z][a-z0-9+-]*:/i.test(s)) return s;
  const host = s.split(/[/?#]/)[0];
  return host.includes('.') && !host.startsWith('.') ? `https://${s}` : s;
}

/** The URL as typed (a bare domain gets https://), when it is a full http(s) address; else a DraftSourceError. No network. */
function checkUrl(rawUrl) {
  try {
    const u = new URL(withScheme(rawUrl));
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
  // Round 4: from the first HTTP request on, a refusal says the page was
  // fetched (DraftSourceError.fetched); `deps.onRequest` is told once.
  let requested = false;
  const refuse = (message) => new DraftSourceError(message, { fetched: requested });
  let res;
  try {
    for (let hop = 0; ; hop += 1) {
      let target;
      try {
        target = await resolveAllowedAddresses(current, { resolver: deps.resolver, timeoutMs: deps.dnsTimeoutMs || DNS_TIMEOUT_MS });
      } catch (err) {
        // A refused address says so; a name that does not resolve (or not in
        // time) is a page that can't be loaded.
        throw refuse(err && err.code === 'SSRF_BLOCKED' ? NOT_PUBLIC : LOAD_FAILED);
      }
      if (!requested) {
        requested = true;
        if (typeof deps.onRequest === 'function') deps.onRequest();
      }
      try {
        res = await requestOnce(current, target.addresses, { httpRequest: deps.httpRequest, signal });
      } catch {
        throw refuse(LOAD_FAILED);
      }
      const status = res.statusCode || 0;
      const location = status >= 300 && status < 400 ? res.headers.location : null;
      if (!location) break;
      res.resume();
      if (hop >= MAX_REDIRECTS) throw refuse('That page redirects too many times.');
      try {
        current = new URL(String(location), current).href;
      } catch {
        throw refuse(LOAD_FAILED);
      }
    }
    const status = res.statusCode || 0;
    if (status < 200 || status >= 300) {
      res.resume();
      throw refuse(LOAD_FAILED);
    }
    const type = headerOf(res, 'content-type');
    if (type && !type.includes('text/html') && !type.includes('text/plain') && !type.includes('application/xhtml')) {
      res.resume();
      throw refuse('That address is not a web page. Paste its text instead.');
    }
    const body = await readCapped(res);
    const { title, text } = type.includes('text/plain') ? { title: '', text: body.slice(0, MAX_SOURCE_CHARS) } : extractReadableText(body);
    if (countWords(text) < MIN_SOURCE_WORDS) {
      throw refuse('That page has too little text to learn from. Try an article or an About page.');
    }
    return { host: new URL(current).hostname.replace(/^www\./, ''), title, text };
  } catch (err) {
    // readCapped's refusals are made without knowing the stage.
    if (err instanceof DraftSourceError) err.fetched = requested;
    throw err;
  }
}

/** Pasted text, tidied and checked. */
function readPastedText(raw) {
  const text = String(raw || '').slice(0, MAX_TEXT_INPUT_CHARS).replace(/\r\n/g, '\n').trim();
  if (countWords(text) < MIN_SOURCE_WORDS) {
    throw new DraftSourceError(`Paste at least ${MIN_SOURCE_WORDS} words of the client's writing.`);
  }
  return text.slice(0, MAX_SOURCE_CHARS);
}

/**
 * The model's task: the tone, as JSON only. Round 4 (M10): the perspective,
 * the sentence style, the habits and the repeated terms are measured from
 * the text (analyzeSample), not asked of the model.
 */
function buildDraftPrompt() {
  return `You analyse the writing style of a text and describe its tone as brand voice settings.
Return ONLY one JSON object, with no text before or after it, in this shape:
{"formality":0-100,"warmth":0-100,"humor":0-100,"technicality":0-100,"useWords":[],"summary":""}

How to judge:
- formality: 0 is chatty and casual, 100 is formal and corporate. Judge the register, not the polish: clean, well-edited marketing copy that talks to "you", uses contractions and short, direct sentences is casual (20 to 40). Only academic, legal or corporate language ("utilize", "pursuant", "stakeholders", no contractions) is above 60.
- warmth: 0 is neutral and factual, 100 is warm and encouraging.
- humor: 0 is serious, 100 is playful and witty.
- technicality: 0 is plain language for anyone, 100 is expert jargon.
- useWords: up to ${MAX_DRAFT_WORDS} words or short phrases the text repeats (used two or more times) and that carry its voice. Copy them exactly from the text. No brand names, product names, people or numbers.
- summary: one short sentence about the tone. Do not say who it speaks to or as. No facts about the company.`;
}

/* ── Round 4 (M10): what the sample shows, measured ───────────────────── */

// The perspective comes from the sample's own pronouns (decision M10).
const READER_WORDS = ['you', 'your', 'yours', 'yourself', 'yourselves', "you're", "you've", "you'll", "you'd"];
const BRAND_WORDS = ['we', 'our', 'ours', 'us', 'ourselves', "we're", "we've", "we'll", "we'd"];

function pronounRegex(forms) {
  const alts = [...forms].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|');
  // Not inside a word, and not before an apostrophe that goes on as a word
  // ("you're" is one form, never "you").
  return new RegExp(`(?<![\\p{L}\\p{N}])(?<!\\p{L}')(?:${alts})(?![\\p{L}\\p{N}])(?!'\\p{L})`, 'giu');
}
const READER_RE = pronounRegex(READER_WORDS);
const BRAND_RE = pronounRegex(BRAND_WORDS);

// Tracer fix (M10): stock calls to action ("Contact us", "About us") are
// page furniture, not the voice: a third-person page with two of them read
// as "we". Their "us" is not counted.
const STOCK_US_RE = new RegExp(String.raw`\b(?:(?:contact|call|email|e-mail|talk\s+to|join|about|write\s+to|write|reach|message|follow|visit|find|drop`
  + String.raw`|get\s+in\s+touch\s+with|chat\s+with|book\s+a\s+(?:demo|call)\s+with|work\s+with|partner\s+with|speak\s+with|sign\s+up\s+with)\s+us`
  + String.raw`|let\s+us\s+know)\b`, 'giu');

/** How often the text speaks to the reader and as the brand. "US" in capitals is not "us"; stock calls to action are not counted. */
function pronounCounts(text) {
  const t = String(text || '').replace(/[‘’ʼ]/g, "'").replace(STOCK_US_RE, ' ');
  return {
    reader: (t.match(READER_RE) || []).length,
    brand: (t.match(BRAND_RE) || []).filter((m) => m !== 'US').length,
  };
}

/**
 * The perspective the sample is written in. No pronoun of either family is
 * "they". Otherwise a family with 2 or more uses and at least twice the
 * other's wins. Anything else gives perspective null: `mixed` when both
 * families are used, else too few pronouns to tell (the page keeps the
 * form's perspective either way).
 */
function detectPerspective(text) {
  const { reader, brand } = pronounCounts(text);
  if (reader === 0 && brand === 0) return { perspective: 'they', reader, brand, mixed: false };
  if (reader >= 2 && reader >= 2 * brand) return { perspective: 'you', reader, brand, mixed: false };
  if (brand >= 2 && brand >= 2 * reader) return { perspective: 'we', reader, brand, mixed: false };
  return { perspective: null, reader, brand, mixed: reader > 0 && brand > 0 };
}

const LIST_LINE_RE = /^\s*(?:[-*+•]|\d{1,2}[.)])\s+/;

/** A short line in title case ("How to Measure CRM ROI"): a heading without a mark. */
function isTitleLine(line) {
  const words = line.trim().split(/\s+/).filter(Boolean);
  if (!words.length || words.length > 10) return false;
  const capital = words.filter((w) => /^[\p{Lu}\d]/u.test(w)).length;
  return capital / words.length >= 0.6;
}

/**
 * Tracer fix (M10): pasted text and some pages wrap lines every few words.
 * A single line break that does not end a sentence joins the two lines with
 * a space. Blank lines (paragraphs), list lines, Markdown headings, title
 * lines and lines that end a sentence keep their break.
 */
function unwrapLines(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  for (const line of lines) {
    const prev = out.length ? out[out.length - 1] : null;
    const joinable = prev !== null && prev.trim() !== '' && line.trim() !== ''
      && !/[.!?:;]["'”’)\]]*\s*$/.test(prev)
      && !LIST_LINE_RE.test(line) && !/^\s*#{1,6}\s/.test(line)
      && !/^\s*#{1,6}\s/.test(prev)
      // Verifier fix: "Nimbus CRM consolidates" wrapped before "customer
      // records" is not a title: the next line goes on in lower case.
      && !(isTitleLine(prev) && !/^\s*\p{Ll}/u.test(line));
    if (joinable) out[out.length - 1] = `${prev.replace(/\s+$/, '')} ${line.trim()}`;
    else out.push(line);
  }
  return out.join('\n');
}

/** The sentence style the sample's average sentence length shows (BrandVoice enum values). */
function detectSentenceStyle(text) {
  // Verifier fix: list items and headings are not prose sentences; a page
  // with a 10-item list keeps its prose sentence length.
  const prose = unwrapLines(text).split('\n')
    .filter((l) => !LIST_LINE_RE.test(l) && !/^\s*#{1,6}\s/.test(l))
    .join('\n');
  const stats = sentenceStats(prose);
  let style = 'mixed';
  if (stats.sentences > 0 && stats.avgWords <= 12) style = 'short';
  else if (stats.avgWords >= 20) style = 'detailed';
  return { sentenceStyle: style, averageWords: stats.avgWords, sentences: stats.sentences };
}

const NUMBERED_LINE_RE = /^\s*\d{1,2}[.)]\s+\S/;
const BULLET_LINE_RE = /^\s*(?:[-*+•]|\d{1,2}[.)])\s+/;
const BOLD_OPENER_RE = /^\s*(?:(?:[-*+•]|\d{1,2}[.)])\s+)?(?:\*\*|__)[^*_\n]+(?:\*\*|__)/;

/** A short line that stands as a heading: a Markdown heading, or no closing full stop. */
function isHeadingLine(line) {
  const t = line.trim();
  if (/^#{1,6}\s/.test(t)) return true;
  return countWords(t) <= 12 && !/[.!:;,]["'”’)]*$/.test(t);
}

/**
 * The formatting habits the sample shows. Only these four can be seen in a
 * sample: numbered list lines (2 or more), question headings (a Markdown
 * heading that asks, or 2 or more short question lines followed by text),
 * bold openers (2 or more paragraphs or items that open in bold), short
 * paragraphs (3 or more paragraphs, none over 3 sentences).
 */
function detectHabits(text) {
  const raw = unwrapLines(text);
  const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
  const habits = [];
  if (lines.filter((l) => NUMBERED_LINE_RE.test(l)).length >= 2) habits.push('numbered-lists');
  // Tracer fix: a rhetorical question on its own line ("Sound familiar?")
  // is not a heading. A question heading has heading markup, or is a block of
  // its own followed by a paragraph (2 or more sentences, or 12 or more words).
  const blocksFor = /\n\s*\n/.test(raw) ? raw.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean) : lines;
  const isQuestionLine = (l) => {
    const plain = l.replace(/^#{1,6}\s+/, '').replace(/[*_]/g, '').trim();
    return /\?["'”’)]*$/.test(plain) && countWords(plain) <= 12 && !/[.!?]\s+\S/.test(plain.replace(/\?["'”’)]*$/, ''));
  };
  const markedQuestions = lines.filter((l) => /^#{1,6}\s/.test(l) && isQuestionLine(l)).length;
  let questionBlocks = 0;
  blocksFor.forEach((b, i) => {
    if (b.includes('\n') || /^#{1,6}\s/.test(b) || !isQuestionLine(b)) return;
    const next = blocksFor[i + 1];
    if (!next || isQuestionLine(next.split('\n')[0]) || BULLET_LINE_RE.test(next)) return;
    const stats = sentenceStats(next);
    if (stats.sentences >= 2 || stats.words >= 12) questionBlocks += 1;
  });
  if (markedQuestions >= 1 || questionBlocks >= 2) habits.push('questions-as-headings');
  if (lines.filter((l) => BOLD_OPENER_RE.test(l)).length >= 2) habits.push('bold-openers');
  // Paragraphs: blank-line blocks only (verifier fix: wrapped lines are not
  // paragraphs). Text with no blank line is one block.
  const blocks = raw.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  const prose = blocks.filter((b) => !BULLET_LINE_RE.test(b) && !(b.split('\n').length === 1 && isHeadingLine(b)));
  if (prose.length >= 3 && prose.every((b) => sentenceStats(b).sentences <= 3)) habits.push('short-paragraphs');
  return habits;
}

// Words that carry no content: a repeated phrase can't start or end with one.
const STOPWORDS = new Set(`a an the and or but nor so yet for of to in on at by with from into onto over under about above below
after before between through during without within across against among around as than then that this these those there here
it its it's is are was were be been being am do does did done have has had having can could will would shall should may might
must not no yes if when where why how what which who whom whose while because also just only very more most much many some any
all each every both either neither such own same other another one ones i me my mine myself you your yours yourself yourselves
you're you've you'll you'd we our ours ourselves us we're we've we'll we'd they their theirs them themselves they're they've
they'll they'd he him his she her hers let's get gets got make makes made really still even well too up down out off again
further once now new way ways thing things lot lots`.split(/\s+/).filter(Boolean));

const MAX_REPEATED_TERMS = 5;

/** A token as written, without the punctuation around it. */
function cleanToken(t) {
  return t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
}

/** One spelling for the singular and plural of a word (lower case). */
function stem(word) {
  let w = word.toLowerCase().replace(/[‘’ʼ]/g, "'").replace(/'s$/, '');
  if (w.length > 4 && /ies$/.test(w)) w = `${w.slice(0, -3)}y`;
  else if (w.length > 4 && /(?:sses|shes|ches|xes|zes)$/.test(w)) w = w.slice(0, -2);
  else if (w.length > 3 && /s$/.test(w) && !/(?:ss|us|is)$/.test(w)) w = w.slice(0, -1);
  return w;
}

const isAcronym = (t) => /^[A-Z]{2,6}s?$/.test(t) && t !== 'US' && !/^[IVXLCDM]+$/.test(t);

// Tracer fix (M10): a phrase that holds a pronoun ("grow your business")
// carries a perspective, not a term. "US" in capitals is the country.
const PRONOUN_FORMS = new Set([...READER_WORDS, ...BRAND_WORDS,
  'they', 'their', 'theirs', 'them', 'themselves', "they're", "they've", "they'll", "they'd",
  "let's", "y'all", 'i', 'me', 'my', 'mine', 'myself', 'he', 'him', 'his', 'she', 'her', 'hers', 'it', 'its']);
const isPronounToken = (t) => t !== 'US' && PRONOUN_FORMS.has(t.toLowerCase().replace(/[‘’ʼ]/g, "'"));
const isTitleWord = (t) => /^\p{Lu}\p{Ll}/u.test(t);

/** A word in title case right next to an acronym is a name ("Nimbus CRM"). */
function namesNextToAcronym(texts) {
  return texts.some((t, j) => isTitleWord(t)
    && ((j > 0 && isAcronym(texts[j - 1])) || (j + 1 < texts.length && isAcronym(texts[j + 1]))));
}

/**
 * The sample's clauses as token lists (a phrase never runs across a full
 * stop, a comma or a line), with each token's place in its sentence.
 */
function clauses(text) {
  const out = [];
  const sentences = unwrapLines(text).split(/(?<=[.!?])\s+|\n+/);
  for (const sentence of sentences) {
    let first = true;
    for (const part of sentence.split(/[,;:()[\]{}"“”—–]+|\s-\s/)) {
      const tokens = part.split(/\s+/).map(cleanToken).filter(Boolean)
        .map((t) => {
          const tok = { text: t, stem: stem(t), sentenceStart: first };
          first = false;
          return tok;
        });
      if (tokens.length) out.push(tokens);
    }
  }
  return out;
}

/** How often a term (one word or a phrase) appears: whole words, any case, singular or plural. */
function termCount(clauseList, term) {
  const want = String(term || '').split(/\s+/).map(cleanToken).filter(Boolean).map(stem);
  if (!want.length) return 0;
  let n = 0;
  for (const tokens of clauseList) {
    for (let i = 0; i + want.length <= tokens.length; i += 1) {
      if (want.every((w, j) => tokens[i + j].stem === w)) n += 1;
    }
  }
  return n;
}

/**
 * Always-use terms the client repeats (decision M10): the model's terms that
 * the sample uses at least twice, then the sample's own repeated content
 * phrases (2 or 3 words that neither start nor end with a stopword) and
 * acronyms (ROI), each used at least twice, up to 5 in all. A word that is a
 * proper name in the sample (capitalised in the middle of a sentence and
 * never written in lower case) is not used. [] when nothing repeats.
 */
function repeatedTerms(text, modelTerms = []) {
  const list = clauses(text);
  const lowerSeen = new Set();
  const capitalMid = new Set();
  for (const tokens of list) {
    for (const t of tokens) {
      if (/^\p{Ll}/u.test(t.text)) lowerSeen.add(t.stem);
      else if (/^\p{Lu}\p{Ll}/u.test(t.text) && !t.sentenceStart) capitalMid.add(t.stem);
    }
  }
  const properName = (t) => capitalMid.has(t.stem) && !lowerSeen.has(t.stem);
  const out = [];
  const keys = new Set();
  const add = (term) => {
    const key = term.split(/\s+/).map(stem).join(' ');
    if (keys.has(key) || out.length >= MAX_REPEATED_TERMS) return;
    keys.add(key);
    out.push(term);
  };

  // Verifier fix: where a term appears in the sample, as written there (a
  // mid-sentence spelling first), so the term keeps the sample's spelling.
  const sampleSpelling = (term) => {
    const want = term.split(/\s+/).map(cleanToken).filter(Boolean).map(stem);
    let atStart = null;
    for (const tokens of list) {
      for (let i = 0; i + want.length <= tokens.length; i += 1) {
        if (!want.every((w, j) => tokens[i + j].stem === w)) continue;
        const gram = tokens.slice(i, i + want.length);
        if (!gram[0].sentenceStart) return { gram, atStart: false };
        if (!atStart) atStart = { gram, atStart: true };
      }
    }
    return atStart;
  };

  // 1. The model's terms the sample repeats.
  for (const term of Array.isArray(modelTerms) ? modelTerms : []) {
    if (typeof term !== 'string') continue;
    const words = term.split(/\s+/).map(cleanToken).filter(Boolean);
    if (!words.length || words.every((w) => STOPWORDS.has(w.toLowerCase()))) continue;
    if (words.some(isPronounToken) || namesNextToAcronym(words)) continue;
    if (termCount(list, term) < 2) continue;
    const found = sampleSpelling(term);
    // Verifier fix: a proper name in the sample ("Nimbus") is not a term.
    if (!found || found.gram.some(properName)) continue;
    // The model's words in the sample's casing ("Sales Pipeline" -> "sales
    // pipeline" when the sample writes it so). A capital only seen opening a
    // sentence is the sentence's.
    const cased = words.map((w, j) => {
      const t = found.gram[j] ? found.gram[j].text : w;
      if (j === 0 && found.atStart && isTitleWord(t) && !isAcronym(t)) return w.toLowerCase();
      if (t === t.toLowerCase()) return w.toLowerCase();
      if (t === t.toUpperCase()) return w.toUpperCase();
      return `${w[0].toUpperCase()}${w.slice(1).toLowerCase()}`;
    });
    add(cased.join(' '));
  }

  // 2. The sample's own repeated phrases and acronyms.
  const counts = new Map();
  let order = 0;
  // `shown`: the spelling as written. One written mid-sentence wins over one
  // that opens a sentence (whose first capital is only the sentence's).
  const bump = (key, shown, size, atStart = false) => {
    const entry = counts.get(key);
    if (entry) {
      entry.count += 1;
      if (entry.atStart && !atStart) { entry.shown = shown; entry.atStart = false; }
    } else {
      counts.set(key, { shown, size, count: 1, first: order, atStart });
    }
    order += 1;
  };
  for (const tokens of list) {
    tokens.forEach((t, i) => {
      if (isAcronym(t.text)) bump(stem(t.text), t.text.replace(/s$/, ''), 1);
      for (const size of [2, 3]) {
        const gram = tokens.slice(i, i + size);
        if (gram.length < size) continue;
        const edgeWords = [gram[0], gram[gram.length - 1]];
        if (edgeWords.some((g) => STOPWORDS.has(g.text.toLowerCase()))) continue;
        if (gram.some((g) => /\d/.test(g.text) || g.text.length < 2 || properName(g) || isPronounToken(g.text))) continue;
        if (namesNextToAcronym(gram.map((g) => g.text))) continue;
        bump(gram.map((g) => g.stem).join(' '), gram.map((g) => g.text).join(' '), size, gram[0].sentenceStart);
      }
    });
  }
  const repeated = [...counts.entries()].filter(([, v]) => v.count >= 2);
  const threes = repeated.filter(([, v]) => v.size === 3);
  // A shorter phrase or an acronym that only ever appears inside a repeated
  // longer phrase is that phrase ("small business" in "small business owners").
  const inside = (key, v) => threes.some(([k3, v3]) => k3 !== key && ` ${k3} `.includes(` ${key} `) && v3.count >= v.count)
    || (v.size === 1 && repeated.some(([k2, v2]) => v2.size === 2 && ` ${k2} `.includes(` ${key} `) && v2.count >= v.count));
  repeated
    .filter(([key, v]) => !inside(key, v))
    .sort((a, b) => b[1].count - a[1].count || b[1].size - a[1].size || a[1].first - b[1].first)
    .forEach(([, v]) => {
      // Only ever seen opening a sentence: its first capital is the sentence's.
      const first = v.shown.split(' ')[0];
      const shown = v.atStart && isTitleWord(first) && !isAcronym(first)
        ? `${first[0].toLowerCase()}${v.shown.slice(1)}`
        : v.shown;
      add(shown);
    });
  return out;
}

/**
 * Everything the draft measures in the sample (round 4, M10).
 * @returns {{ perspective: { perspective: string|null, reader: number, brand: number, mixed: boolean },
 *   sentenceStyle: string, averageWords: number, sentences: number, habits: string[] }}
 */
function analyzeSample(text) {
  const style = detectSentenceStyle(text);
  return {
    perspective: detectPerspective(text),
    sentenceStyle: style.sentenceStyle,
    averageWords: style.averageWords,
    sentences: style.sentences,
    habits: detectHabits(text),
  };
}

/* ── ce10 (agency report, Dec 10): formality from the text, measured ─────
 * Draft from URL set Formality 70 ("leaning formal") for a site whose copy is
 * casual and direct. The model judged polish as formality. The sample's own
 * casual signs now cap the model's number: contractions, talking to "you",
 * short sentences, exclamations or questions. Three or more signs cap it at
 * 40 ("Leaning casual"), two at 50 ("Balanced"). */
const CONTRACTION_RE = /\b[A-Za-z]+'(?:s|re|ve|ll|d|t|m)\b/gi;

function casualSigns(text) {
  const t = String(text || '').replace(/[‘’ʼ]/g, "'");
  const words = Math.max(1, countWords(t));
  const per100 = (n) => (n * 100) / words;
  const contractions = (t.match(CONTRACTION_RE) || []).filter((m) => !/'s$/i.test(m)).length;
  const { reader } = pronounCounts(t);
  const style = detectSentenceStyle(t);
  // ce10 review: questions in prose only. A heading-like line ("What is
  // probate?" over its answer) is how a formal FAQ is laid out.
  const proseLines = unwrapLines(t).split('\n').filter((l) => l.trim() && !isHeadingLine(l)).join('\n');
  const punch = (proseLines.match(/[!?](?=\s|$)/g) || []).length;
  const signs = [];
  if (per100(contractions) >= 0.8) signs.push('contractions');
  if (per100(reader) >= 1.5) signs.push('you');
  if (style.sentences >= 3 && style.averageWords > 0 && style.averageWords <= 15) signs.push('short sentences');
  if (per100(punch) >= 0.5) signs.push('exclamations or questions');
  return signs;
}

/** The formality cap the sample's casual signs allow, or null. */
function formalityCap(text) {
  const signs = casualSigns(text);
  // ce10 review: casual English copy writes contractions. Without them,
  // "you", short sentences and questions are also how a law firm's or a
  // bank's formal page reads, so the model's number stands.
  if (!signs.includes('contractions')) return null;
  const n = signs.length;
  if (n >= 3) return 40;
  if (n === 2) return 50;
  return null;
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
 * sliders are whole numbers from 0 to 100 (a missing one keeps `base`).
 *
 * Round 4 (M10): the rest is measured from the source text, never taken from
 * the model (a formal third-person sample came back as "you"):
 *  - perspective from the sample's pronouns (detectPerspective). When it
 *    can't tell (both families mixed, or too few), settings.perspective is
 *    `base`'s and detected.perspective is null: the page keeps its own.
 *  - sentenceStyle from the average sentence length: 12 words or fewer is
 *    'short', 20 or more 'detailed', else 'mixed'.
 *  - formattingHabits: only what the sample shows (detectHabits). The page
 *    adds them to the form's habits and never removes one.
 *  - useWords: only terms the sample repeats (repeatedTerms), at most 5, 40
 *    characters each, no digits. [] when nothing repeats.
 * Never-use words are never drafted: a page can show how a brand writes, not
 * what it bans.
 * @returns {{ settings: object, summary: string, detected: object }|null}
 *   null when the answer has no usable JSON (no tone slider)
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
  if (used === 0) return null;
  const source = String(sourceText || '');
  const analysis = analyzeSample(source);
  // ce10: the model's formality is capped by the sample's casual signs.
  const cap = obj.formality !== undefined ? formalityCap(source) : null;
  const formalityCapped = cap !== null && typeof out.formality === 'number' && out.formality > cap;
  if (formalityCapped) out.formality = cap;
  const fallbackPerspective = PERSPECTIVES.includes(base?.perspective) ? base.perspective : 'you';
  out.perspective = analysis.perspective.perspective || fallbackPerspective;
  out.sentenceStyle = STYLES.includes(analysis.sentenceStyle) ? analysis.sentenceStyle : 'mixed';
  out.formattingHabits = analysis.habits.filter((h) => HABIT_KEYS.includes(h));
  const modelTerms = Array.isArray(obj.useWords) ? normalizeWordList(obj.useWords.filter((w) => typeof w === 'string')) : [];
  out.useWords = normalizeWordList(repeatedTerms(source, modelTerms.slice(0, MAX_DRAFT_WORDS)))
    .filter((w) => [...w].length <= 40 && !/\d/.test(w));
  out.avoidWords = Array.isArray(base?.avoidWords) ? [...base.avoidWords] : [];
  const summary = typeof obj.summary === 'string' ? cleanSummary(obj.summary) : '';
  return {
    settings: out,
    summary,
    detected: {
      perspective: analysis.perspective.perspective,
      perspectiveMixed: analysis.perspective.mixed,
      readerWords: analysis.perspective.reader,
      brandWords: analysis.perspective.brand,
      averageWords: analysis.averageWords,
      sentences: analysis.sentences,
      habits: out.formattingHabits,
      casualSigns: casualSigns(source),
      formalityCapped,
    },
  };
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
  analyzeSample,
  casualSigns,
  formalityCap,
  detectPerspective,
  detectSentenceStyle,
  detectHabits,
  repeatedTerms,
  pronounCounts,
  unwrapLines,
  MIN_SOURCE_WORDS,
  MAX_TITLE_CHARS,
  LOAD_FAILED,
};
