'use strict';

/**
 * One HTML page -> the facts the free tools show (PageFacts in the frontend's
 * lib/freeTools/types.ts). Pure: no network, no database. It runs in a worker
 * (parserPool), because a hostile page can keep an HTML parser busy for long.
 */
const cheerio = require('cheerio');
const { adapter } = require('parse5-htmlparser2-tree-adapter'); // the one cheerio builds its tree with

const HTML_NS = 'http://www.w3.org/1999/xhtml';
const MAX = Object.freeze({
  TEXT: 60_000, LINKS: 3000, HEADINGS: 1000, IMAGES: 500, TAGS: 50, HREFLANG: 500, FIELD: 2000, SCHEMA_TYPES: 60, JSONLD_CHARS: 500_000,
  BASE: 2048, PARSE_WORK: 60_000_000,
});

/** A soft hyphen only says where a word may break. Nobody sees it, so it must not split a word or spoil a comparison. */
const noSoftHyphens = (s) => s.replace(/\u00ad/g, '');
const clean = (s, max = MAX.FIELD) => noSoftHyphens(String(s == null ? '' : s)).replace(/\s+/g, ' ').trim().slice(0, max);

// ─── Encoding ───────────────────────────────────────────────────────────────

function decoder(label, options) {
  try { return new TextDecoder(label, options); } catch { return null; }
}

const PRESCAN_BYTES = 64 * 1024;

/** The charsets a page names for itself: its first meta tag that has one, then its XML declaration. Comments, scripts and other texts do not count. */
function declaredCharsets(bytes) {
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.length, PRESCAN_BYTES)).toString('latin1')
    .replace(/<!--(?:-?>|[\s\S]*?(?:-->|$))|<script\b[\s\S]*?(?:<\/script|$)/gi, '').split(/<\/head\b/i)[0];
  const out = [];
  for (const [, tag] of head.matchAll(/<meta\s((?:[^<>"']|"[^"]*"|'[^']*')*)>/gi)) {
    const attrs = {};
    for (const [, name, a, b, c] of tag.matchAll(/([^\s"'=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+)))?/g)) attrs[name.toLowerCase()] ??= a ?? b ?? c ?? '';
    const inContent = /^content-type$/i.test((attrs['http-equiv'] || '').trim()) ? /charset\s*=\s*["']?\s*([^\s"';]+)/i.exec(attrs.content || '') : null;
    const label = (attrs.charset || (inContent && inContent[1]) || '').replace(/\/$/, ''); // <meta charset=utf-8/>
    // A meta tag that says UTF-16 cannot be true: we just read it as single bytes.
    if (label) { if (!/^\s*utf-?16/i.test(label)) out.push(label); break; }
  }
  const xml = /^\s*<\?xml\s[^>]{0,200}?encoding\s*=\s*["']([\w.:-]+)["']/.exec(head);
  if (xml && !/^utf-?16/i.test(xml[1])) out.push(xml[1]);
  return out;
}

/** BOM, then the HTTP header, then what the page says itself, then UTF-8, then Windows-1252. */
function decodeHtml(bytes, contentType = '') {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder('utf-8').decode(bytes);
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
    return new TextDecoder(bytes[0] === 0xff ? 'utf-16le' : 'utf-16be').decode(bytes);
  }
  const fromHeader = /charset\s*=\s*["']?([^\s"';,]+)/i.exec(contentType);
  for (const label of [...(fromHeader ? [fromHeader[1]] : []), ...declaredCharsets(bytes)]) {
    const d = decoder(label);
    if (d) return d.decode(bytes);
  }
  try {
    // stream: a body we cut in the middle of a character is still UTF-8.
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true });
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

function looksLikeHtml(bytes, contentType = '') {
  const type = String(contentType).split(';')[0].trim().toLowerCase();
  if (type === 'text/html' || type === 'application/xhtml+xml') return true;
  if (type && !/^(text\/plain|application\/octet-stream|application\/unknown|unknown\/unknown)$/.test(type)) return false;
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.length, 1024)).toString('latin1');
  return /^(?:\xef\xbb\xbf)?\s*(?:<!--[\s\S]*?-->\s*)*<(?:!doctype html|html|head|body|title)\b/i.test(head);
}

// ─── Addresses and headers ──────────────────────────────────────────────────

function absolute(href, base, { keepHash = false } = {}) {
  try {
    const u = new URL(String(href).trim(), base);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (!keepHash) u.hash = '';
    return u.href;
  } catch {
    return '';
  }
}

/** The address of a canonical or a language link. One too long to be an address is none: `raw` still shows how it starts. */
function linkAddress(href, base) {
  const url = absolute(href, base, { keepHash: true });
  return url.length > MAX.FIELD ? '' : url;
}

const bareHost = (url) => { try { return new URL(url).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; } };

/** `<https://x/>; rel="canonical", </de>; rel=alternate; hreflang="de"` -> entries. Linear, quotes respected. */
function parseLinkHeader(value) {
  const out = [];
  const s = String(value || '').slice(0, 32_000);
  let i = 0;
  while (out.length < 1000) {
    const open = s.indexOf('<', i);
    if (open < 0) break;
    const close = s.indexOf('>', open);
    if (close < 0) break;
    const target = s.slice(open + 1, close).trim();
    let end = close + 1;
    let quoted = false;
    while (end < s.length && (quoted || s[end] !== ',')) {
      if (s[end] === '\\' && quoted) end += 1;
      else if (s[end] === '"') quoted = !quoted;
      end += 1;
    }
    const params = {};
    for (const m of s.slice(close + 1, end).matchAll(/;\s*([a-z*]+)\s*=\s*(?:"([^"]*)"|([^\s;",]+))/gi)) {
      const k = m[1].toLowerCase();
      if (!(k in params)) params[k] = m[2] !== undefined ? m[2] : m[3];
    }
    if (target) out.push({ target, params });
    i = end + 1;
  }
  return out;
}

/** Canonicals and language links from the HTTP header (they work for PDFs too). */
function linkHeaderFacts(linkHeader, finalUrl) {
  const canonicals = [];
  const hreflang = [];
  for (const { target, params } of parseLinkHeader(linkHeader)) {
    const rel = String(params.rel || '').toLowerCase().split(/\s+/);
    if (rel.includes('canonical') && canonicals.length < MAX.TAGS) {
      canonicals.push({ href: linkAddress(target, finalUrl), raw: clean(target), from: 'header', inHead: true });
    }
    if (rel.includes('alternate') && params.hreflang && hreflang.length < MAX.HREFLANG) {
      hreflang.push({ lang: clean(params.hreflang, 40), href: linkAddress(target, finalUrl), from: 'header', inHead: true });
    }
  }
  return { canonicals, hreflang };
}

/** A list of directives, cut at its commas. The comma in "Fri, 25 Jun 2010" belongs to the date. */
const splitDirectives = (s) => s.toLowerCase().split(/(?<!\b(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?),/).map((d) => d.trim());

const VALUED_DIRECTIVES = new Set(['max-snippet', 'max-image-preview', 'max-video-preview', 'unavailable_after']);

/**
 * X-Robots-Tag lines as { agent, directive } ("" = every bot). A bot name
 * counts for the rest of its own header line: "googlebot: noindex, nofollow".
 */
function parseRobotsHeader(lines) {
  const out = [];
  for (const line of [].concat(lines || [])) {
    let agent = '';
    for (const part of splitDirectives(String(line).slice(0, 4000))) {
      let token = part;
      const m = /^([a-z][a-z0-9_-]*)\s*:\s*(.*)$/.exec(token);
      if (m && !VALUED_DIRECTIVES.has(m[1])) { agent = m[1]; token = m[2].trim(); }
      if (token) out.push({ agent, directive: token });
    }
  }
  return out;
}

/** noindex, or an unavailable_after date that has passed: Google does not show the page after it. */
function saysNoindex(d) {
  const until = /^unavailable_after\s*:\s*(\S.{7,})$/.exec(d);
  return d === 'noindex' || d === 'none' || (until !== null && Date.parse(until[1]) < Date.now());
}

/** noindex for Google Search: a rule for every bot, or one for googlebot. */
function noindexOf({ metaRobots = [], robotsHeader = [] }) {
  const inMeta = metaRobots.some((m) => (m.name === 'robots' || m.name === 'googlebot')
    && splitDirectives(m.content).some(saysNoindex));
  if (inMeta) return 'meta';
  const inHeader = parseRobotsHeader(robotsHeader).some((r) => (r.agent === '' || r.agent === 'googlebot') && saysNoindex(r.directive));
  return inHeader ? 'header' : null;
}

// ─── The DOM ────────────────────────────────────────────────────────────────

/**
 * HTML as a tree. For each tag the parser walks through the tags that are
 * still open, so its time is about the sum of those: 100,000 nested tags take
 * minutes. An honest page with 150,000 tags, all 200 deep, is at 30 million.
 * Past PARSE_WORK (about a second) this throws. It counts the parser's own
 * list of open tags, so a page that only forgets its closing tags is fine.
 */
function loadHtml(html) {
  let open = 0;
  let work = 0;
  adapter.onItemPush = () => {
    open += 1;
    work += open;
    if (work > MAX.PARSE_WORK) throw new Error('too much nesting');
  };
  adapter.onItemPop = () => { open -= 1; };
  try {
    // <noscript> stays plain text: it is not what the page shows (lazy images are in there twice).
    return cheerio.load(html, { scriptingEnabled: true });
  } finally {
    delete adapter.onItemPush;
    delete adapter.onItemPop;
  }
}

const attr = (el, name) => (el.attribs && el.attribs[name] !== undefined ? el.attribs[name] : null);
const isTag = (n) => n.type === 'tag' || n.type === 'script' || n.type === 'style';

function hiddenItself(el) {
  if (!el.attribs) return false;
  if ('hidden' in el.attribs || String(el.attribs['aria-hidden']).toLowerCase() === 'true') return true;
  const style = el.attribs.style;
  return !!style && /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(style);
}

/** hiddenItself for the element or anything around it, remembered per element. */
function hiddenTester() {
  const memo = new Map();
  return (el) => {
    const path = [];
    let n = el;
    let answer = false;
    while (n && isTag(n)) {
      if (memo.has(n)) { answer = memo.get(n); break; }
      path.push(n);
      if (hiddenItself(n)) { answer = true; break; }
      n = n.parent;
    }
    // Everything we walked past sits inside the element that gave the answer.
    for (const p of path) memo.set(p, answer);
    return answer;
  };
}

const LANDMARKS = { nav: 'nav', header: 'header', footer: 'footer', aside: 'aside', main: 'main', article: 'main' };
const ROLE_LANDMARKS = { navigation: 'nav', banner: 'header', contentinfo: 'footer', complementary: 'aside', main: 'main', article: 'main' };

/** nav, header, footer, aside or main. An article's own header and footer belong to the article. */
function areaTester() {
  const memo = new Map();
  const areaOf = (el) => {
    const chain = [];
    let n = el;
    let area = null;
    while (n && isTag(n)) {
      if (memo.has(n)) { area = memo.get(n); break; }
      chain.push(n);
      n = n.parent;
    }
    for (const node of chain.reverse()) {
      const own = ROLE_LANDMARKS[String(attr(node, 'role') || '').toLowerCase()] || LANDMARKS[node.name] || null;
      if (own && !(area === 'main' && (own === 'header' || own === 'footer'))) area = area === 'nav' && own === 'main' ? 'nav' : own;
      memo.set(node, area);
    }
    return area;
  };
  return (el) => areaOf(el) || 'main';
}

const SKIP_TEXT = new Set(['script', 'style', 'noscript', 'template', 'svg', 'math', 'iframe', 'object', 'canvas', 'select', 'datalist', 'textarea', 'head', 'audio', 'video']);
const INLINE = new Set([
  'a', 'abbr', 'acronym', 'b', 'bdi', 'bdo', 'big', 'cite', 'code', 'data', 'del', 'dfn', 'em', 'font', 'i', 'img', 'ins', 'kbd', 'label',
  'mark', 'q', 'ruby', 's', 'samp', 'small', 'span', 'strike', 'strong', 'sub', 'sup', 'time', 'tt', 'u', 'var', 'wbr', 'picture', 'source',
]);

/**
 * Text with every block on its own line. Walks with its own stack, so a page
 * nested 100,000 levels deep cannot overflow ours.
 */
function blockText(root, { skip = () => false } = {}) {
  const parts = [];
  const stack = [root];
  while (stack.length) {
    const n = stack.pop();
    if (typeof n === 'string') { parts.push(n); continue; }
    if (n.type === 'text') { parts.push(n.data.replace(/\s+/g, ' ')); continue; }
    if (n.type !== 'root' && !isTag(n)) continue;
    if (n !== root && isTag(n) && (SKIP_TEXT.has(n.name) || skip(n))) continue;
    if (n.name === 'br' || n.name === 'hr') { parts.push('\n'); continue; }
    const cell = n.name === 'td' || n.name === 'th';
    const block = isTag(n) && !INLINE.has(n.name) && !cell;
    if (block) parts.push('\n');
    if (block || cell) stack.push(cell ? '  ' : '\n');
    const kids = n.children || [];
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
  }
  return noSoftHyphens(parts.join('')).split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
}

/** A run of letters and digits. "3,000" and "1.5" are one word, and so is a Persian word with a joiner inside. */
const WORD = /[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}\u200c\u200d'’+#-]|\.(?=[\p{L}\p{N}])|(?<=\p{N}),(?=\p{N}))*/gu;
/** Scripts that put no space between words: there a run is a whole sentence. */
const UNSPACED = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}]/u;
const segmenter = new Intl.Segmenter('en', { granularity: 'word' }); // it finds the script by itself

function splitWords(text) {
  const runs = String(text).match(WORD) || [];
  return runs.flatMap((run) => (UNSPACED.test(run) ? [...segmenter.segment(run)].filter((s) => s.isWordLike).map((s) => s.segment) : run));
}
const countWords = (text) => splitWords(text).length;

/** Text of a heading or link. Without text: the alt texts inside, then a label, as a browser names it. */
function labelOf($, el, max) {
  const text = clean(blockText(el), max);
  if (text) return text;
  const alts = $(el).find('img[alt]').map((_, img) => attr(img, 'alt')).get().join(' ').trim();
  return clean(alts || attr(el, 'aria-label') || attr($(el).find('[aria-label]')[0] || {}, 'aria-label')
    || $(el).find('svg:not([aria-hidden="true"]) > title').first().text() || attr(el, 'title') || '', max);
}

// ─── Structured data ────────────────────────────────────────────────────────

const typeName = (t) => clean(String(t).replace(/^https?:\/\/(?:www\.)?schema\.org\//i, '').replace(/^schema:/i, ''), 80);

/** Every object in parsed JSON-LD, outer ones first. Bounded. */
function* walkJson(value) {
  const queue = [value];
  for (let i = 0; i < queue.length && i < 20_000; i += 1) {
    const v = queue[i];
    if (Array.isArray(v)) { for (const x of v) if (x && typeof x === 'object') queue.push(x); continue; }
    if (!v || typeof v !== 'object') continue;
    yield v;
    for (const x of Object.values(v)) if (x && typeof x === 'object') queue.push(x);
  }
}

function readJsonLd($) {
  const blocks = [];
  let errors = 0;
  $('script[type]').each((_, el) => {
    if (!/^\s*application\/ld\+json\b/i.test(attr(el, 'type') || '')) return;
    const raw = $(el).text().replace(/^\s*<!--/, '').replace(/-->\s*$/, '').replace(/^\s*(?:\/\*)?\/?\/?\s*<!\[CDATA\[(?:\s*\*\/)?/, '').replace(/(?:\/\*|\/\/)?\s*\]\]>\s*(?:\*\/)?\s*$/, '').trim();
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') errors += 1;
      else blocks.push(parsed);
    } catch {
      errors += 1;
    }
  });
  return { blocks, errors };
}

function schemaTypesOf($, blocks) {
  const types = new Set();
  for (const b of blocks) {
    for (const o of walkJson(b)) for (const t of [].concat(o['@type'] || [])) if (typeof t === 'string' && t) types.add(typeName(t));
  }
  $('[itemtype]').each((_, el) => { for (const t of attr(el, 'itemtype').split(/\s+/)) if (/schema\.org\//i.test(t)) types.add(typeName(t)); });
  $('[typeof]').each((_, el) => { // RDFa: "schema:Product", or "Product" inside a vocab
    const inVocab = /schema\.org/i.test(attr($(el).closest('[vocab]')[0] || {}, 'vocab') || '');
    for (const t of attr(el, 'typeof').split(/\s+/)) if (/^(?:schema:|https?:\/\/(?:www\.)?schema\.org\/)/i.test(t) || (inVocab && !t.includes(':'))) types.add(typeName(t));
  });
  types.delete('');
  return [...types].slice(0, MAX.SCHEMA_TYPES);
}

const nameOf = (v) => {
  const one = Array.isArray(v) ? v[0] : v;
  if (typeof one === 'string') return /^https?:\/\//i.test(one) ? null : clean(one, 120) || null;
  return one && typeof one === 'object' && one.name ? nameOf(one.name) : null;
};

const PAGE_TYPE = /(?:Article|BlogPosting|NewsArticle|Report|WebPage|HowTo|Recipe|Product|TechArticle|FAQPage|QAPage)$/;

/** Who wrote the page and when, as the page itself declares it. */
function bylineOf($, blocks, meta) {
  let author = null;
  let published = null;
  let modified = null;
  const objects = blocks.flatMap((b) => [...walkJson(b)]);
  const typed = (re) => objects.filter((o) => [].concat(o['@type'] || []).some((t) => re.test(String(t))));
  for (const o of [...typed(/(?:Article|BlogPosting|Report)$/), ...typed(PAGE_TYPE)]) {
    if (!author && o.author) {
      author = nameOf(o.author);
      const ref = !author && [].concat(o.author)[0] && [].concat(o.author)[0]['@id'];
      if (ref) author = nameOf(objects.find((x) => x['@id'] === ref && x.name));
    }
    if (!published && typeof o.datePublished === 'string') published = clean(o.datePublished, 60) || null;
    if (!modified && typeof o.dateModified === 'string') modified = clean(o.dateModified, 60) || null;
  }
  const value = (el) => (el ? attr(el, 'content') || attr(el, 'datetime') || $(el).text() : '');
  const firstOf = (...candidates) => candidates.map((c) => clean(typeof c === 'string' || c == null ? c : value(c), 120)).find((c) => c && !/^https?:\/\//i.test(c)) || null;
  author = author || firstOf(meta('author'), $('[itemprop~="author"] [itemprop~="name"]')[0], $('[itemprop~="author"]')[0], meta('article:author'), $('a[rel~="author"]')[0]);
  published = published || firstOf(meta('article:published_time'), $('[itemprop~="datePublished"]')[0], meta('date'), attr($('article time[datetime], main time[datetime]')[0] || {}, 'datetime'));
  modified = modified || firstOf(meta('article:modified_time'), meta('og:updated_time'), $('[itemprop~="dateModified"]')[0]);
  return { author, published, modified };
}

// ─── The page ───────────────────────────────────────────────────────────────

const ROBOTS_META = /^(?:robots|slurp|[a-z0-9-]*bot(?:-[a-z]+)?)$/;

/**
 * The readable text: <main> (or the only <article>) when the page has one,
 * else the body, without menus, page header, footer, side columns and hidden
 * parts. Falls back to the whole body when that leaves almost nothing.
 */
function readableText($, areaOf) {
  const body = $('body')[0];
  if (!body) return { text: '', words: 0, allWords: 0 };
  const isHidden = (el) => hiddenItself(el);
  const all = blockText(body, { skip: isHidden });
  const allWords = countWords(all);
  const mains = $('main, [role="main"]').get();
  const articles = $('article').get();
  const root = mains[0] || (articles.length === 1 ? articles[0] : body);
  const noise = (el) => isHidden(el) || el.name === 'nav' || el.name === 'dialog'
    || ((el.name === 'aside' || el.name === 'header' || el.name === 'footer' || attr(el, 'role')) && ['nav', 'aside', 'header', 'footer'].includes(areaOf(el)));
  const text = blockText(root, { skip: noise });
  const words = countWords(text);
  return words < 30 && allWords > words * 3 ? { text: all, words: allWords, allWords } : { text, words, allWords };
}

/** Would a reader that runs no JavaScript see close to nothing? */
function needsJavascript($, { html, words }) {
  if (words >= 25 || !html.length) return false;
  if ($('meta[http-equiv]').toArray().some((m) => /^refresh$/i.test(attr(m, 'http-equiv')))) return false;
  const scripts = $('script').toArray().filter((s) => !/json|template/i.test(attr(s, 'type') || ''));
  if (!scripts.length) return false;
  const emptyRoot = $('#root, #app, #__next, #__nuxt, #gatsby-focus-wrapper, #svelte, app-root, [data-reactroot], [ng-app]').toArray().some((el) => countWords(blockText(el)) < 10);
  const asksForIt = /(?:enable|requires?|activate|turn on|without|support)\b[^.<]{0,60}\bjavascript|javascript\b[^.<]{0,60}\b(?:enabled?|required|disabled|activated)/i.test($('noscript').text());
  const inline = scripts.reduce((n, s) => n + (attr(s, 'src') === null ? $(s).text().length : 0), 0);
  return emptyRoot || asksForIt || inline > 10_000 || scripts.filter((s) => attr(s, 'src') !== null).length >= 3;
}

/** The empty shape: a page that never arrived still has every field. */
function emptyFacts() {
  return {
    titles: [], descriptions: [], metaRobots: [], canonicals: [], hreflang: [], lang: '', viewport: '', og: {}, h1Count: 0, h1: [],
    schemaTypes: [], jsonLdErrors: 0, imageCount: 0, imagesMissingAlt: 0, wordCount: 0, linkCount: { internal: 0, external: 0, nofollow: 0 },
    byline: { author: null, published: null, modified: null }, needsJavascript: false,
  };
}

function emptyParts(want = []) {
  const out = {};
  for (const p of want) out[p] = p === 'text' ? '' : [];
  return out;
}

/**
 * @param {object} p
 * @param {Uint8Array} p.bytes the decoded (unzipped) body
 * @param {string} [p.contentType]
 * @param {string} p.finalUrl
 * @param {string} [p.linkHeader]
 * @param {string[]} [p.want] heavy parts to include
 * @param {boolean} [p.headOnly] only what UrlStatus needs
 */
function parsePage({ bytes, contentType = '', finalUrl, linkHeader = '', want = [], headOnly = false }) {
  const fromHeader = linkHeaderFacts(linkHeader, finalUrl);
  if (!looksLikeHtml(bytes, contentType)) {
    return { isHtml: false, ...emptyFacts(), ...fromHeader, ...(headOnly ? {} : emptyParts(want)) };
  }
  const html = decodeHtml(bytes, contentType);
  const $ = loadHtml(html);
  // Declarative shadow DOM is on the page without JavaScript, so its content stays. Inner ones first.
  for (const t of $('template[shadowrootmode]').get().reverse()) {
    if (/^(?:open|closed)$/i.test(attr(t, 'shadowrootmode'))) $(t).replaceWith($(t).contents().contents());
  }
  $('template').remove();
  const inHtml = (el) => el.namespace === undefined || el.namespace === HTML_NS;
  const inHead = (el) => { for (let n = el.parent; n; n = n.parent) if (n.name === 'head') return true; return false; };

  const metas = $('meta').toArray().filter(inHtml);
  const metaValues = (key) => metas
    .filter((m) => [attr(m, 'name'), attr(m, 'property')].some((k) => k !== null && k.trim().toLowerCase() === key))
    .map((m) => clean(attr(m, 'content')));
  const meta = (key) => metaValues(key).find(Boolean) || null;

  const baseHref = $('base[href]').toArray().filter(inHtml)[0];
  // Every relative address of the page starts with it, so a very long one would multiply the page.
  const base = (baseHref && attr(baseHref, 'href').length <= MAX.BASE && absolute(attr(baseHref, 'href'), finalUrl)) || finalUrl;

  const metaRobots = metas
    .map((m) => ({ name: clean(attr(m, 'name'), 60).toLowerCase(), content: clean(attr(m, 'content'), 300) }))
    .filter((m) => ROBOTS_META.test(m.name))
    .slice(0, MAX.TAGS);

  const links = $('link[rel]').toArray().filter(inHtml);
  const relOf = (el) => String(attr(el, 'rel')).toLowerCase().split(/\s+/);
  const canonicals = links
    .filter((l) => relOf(l).includes('canonical') && attr(l, 'href') !== null)
    .slice(0, MAX.TAGS)
    .map((l) => ({ href: attr(l, 'href').trim() ? linkAddress(attr(l, 'href'), base) : '', raw: clean(attr(l, 'href')), from: 'html', inHead: inHead(l) }))
    .concat(fromHeader.canonicals);

  if (headOnly) return { isHtml: true, metaRobots, canonicals };

  const hreflang = links
    .filter((l) => relOf(l).includes('alternate') && attr(l, 'hreflang') !== null)
    .slice(0, MAX.HREFLANG)
    .map((l) => ({ lang: clean(attr(l, 'hreflang'), 40), href: attr(l, 'href') ? linkAddress(attr(l, 'href'), base) : '', from: 'html', inHead: inHead(l) }))
    .concat(fromHeader.hreflang);

  const og = {};
  for (const m of metas) {
    const key = clean(attr(m, 'property') || attr(m, 'name'), 60).toLowerCase();
    if (/^(?:og|twitter|article|product|fb):[a-z0-9:_-]+$/.test(key) && !(key in og) && Object.keys(og).length < MAX.TAGS) og[key] = clean(attr(m, 'content'), 1000);
  }

  const isHidden = hiddenTester();
  const areaOf = areaTester();

  const headingEls = $('h1, h2, h3, h4, h5, h6').toArray().filter(inHtml);
  const h1Els = headingEls.filter((h) => h.name === 'h1');

  const images = $('img').toArray().filter(inHtml);
  const altMissing = images.filter((i) => attr(i, 'alt') === null).length;

  const pageHost = bareHost(finalUrl);
  const linkCount = { internal: 0, external: 0, nofollow: 0 };
  const linkRows = [];
  const wantLinks = want.includes('links');
  for (const a of $('a[href], area[href]').toArray().filter(inHtml)) {
    const raw = attr(a, 'href').trim();
    if (raw.startsWith('#')) continue; // a jump inside this page
    const href = absolute(raw, base);
    if (!href) continue; // mailto:, tel:, javascript:, or broken
    const internal = bareHost(href) === pageHost;
    const rel = clean(attr(a, 'rel'), 100).toLowerCase();
    linkCount[internal ? 'internal' : 'external'] += 1;
    if (rel.split(' ').includes('nofollow')) linkCount.nofollow += 1;
    if (wantLinks && linkRows.length < MAX.LINKS) linkRows.push({ href: href.slice(0, MAX.FIELD), text: labelOf($, a, 200), rel, internal, area: areaOf(a) });
  }

  const { blocks, errors } = readJsonLd($);
  const { text, words, allWords } = readableText($, areaOf);

  const out = {
    isHtml: true,
    titles: $('title').toArray().filter(inHtml).slice(0, MAX.TAGS).map((t) => clean($(t).text())),
    descriptions: metaValues('description').slice(0, MAX.TAGS),
    metaRobots,
    canonicals,
    hreflang,
    lang: clean(attr($('html')[0] || {}, 'lang') || attr($('html')[0] || {}, 'xml:lang'), 40),
    viewport: clean(meta('viewport'), 200),
    og,
    h1Count: h1Els.length,
    h1: h1Els.slice(0, MAX.TAGS).map((h) => labelOf($, h, 500)),
    schemaTypes: schemaTypesOf($, blocks),
    jsonLdErrors: errors,
    imageCount: images.length,
    imagesMissingAlt: altMissing,
    wordCount: words,
    linkCount,
    byline: bylineOf($, blocks, meta),
    needsJavascript: needsJavascript($, { html, words: allWords }),
  };
  if (want.includes('headings')) {
    out.headings = headingEls.slice(0, MAX.HEADINGS).map((h) => ({ level: Number(h.name[1]), text: labelOf($, h, 500), ...(isHidden(h) ? { hidden: true } : {}) }));
  }
  if (wantLinks) out.links = linkRows;
  if (want.includes('text')) out.text = text.slice(0, MAX.TEXT);
  if (want.includes('jsonld')) {
    let room = MAX.JSONLD_CHARS;
    out.jsonld = blocks.filter((b) => { room -= JSON.stringify(b).length; return room >= 0; });
  }
  if (want.includes('images')) {
    out.images = images.slice(0, MAX.IMAGES).map((i) => {
      const src = attr(i, 'src');
      const lazy = attr(i, 'data-src') || attr(i, 'data-lazy-src') || attr(i, 'data-original');
      const pick = (!src || /^data:/i.test(src)) && lazy ? lazy : src || '';
      return { src: /^data:/i.test(pick) ? 'data:' : absolute(pick, base).slice(0, MAX.FIELD), alt: attr(i, 'alt') === null ? null : clean(attr(i, 'alt'), 500), width: attr(i, 'width'), height: attr(i, 'height') };
    });
  }
  return out;
}

module.exports = { parsePage, emptyFacts, emptyParts, linkHeaderFacts, parseLinkHeader, parseRobotsHeader, noindexOf, decodeHtml, looksLikeHtml, blockText, splitWords, countWords, UNSPACED, MAX };
