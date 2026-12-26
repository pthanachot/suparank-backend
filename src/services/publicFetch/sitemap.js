'use strict';

/**
 * Sitemap checker (SitemapFacts in the frontend's lib/freeTools/types.ts).
 *
 * SitemapReader takes the file piece by piece, so a 50 MB sitemap never sits
 * in memory. A tag that stays open for more than MAX_PENDING characters ends
 * the read ("broken XML"). A comment or CDATA may be as long as it likes: it is
 * passed over, not kept. readSitemap runs the reader in a thread of its own
 * (sitemapThread), in blocks of at least 64 KB: a file built for it, or one
 * that arrives byte by byte, costs that thread time, never the app's.
 *
 * Reads XML sitemaps and indexes with any namespace prefix, plain text lists,
 * RSS and Atom feeds, all of them also as .gz.
 */
const { fetchUrl } = require('./fetcher');
const { openReader } = require('./sitemapThread');
const { PublicFetchError } = require('./errors');
const { detectBotProtection } = require('../botProtection');

const MAX_ENTRIES = 50_000; // the protocol's limit per file, and ours per answer
const MAX_FILE_BYTES = 50 * 1024 * 1024; // the protocol's limit, unzipped
const READ_CAP_BYTES = 55 * 1024 * 1024; // enough to see that a file is over it
const SITEMAP_TIMEOUT_MS = 20_000;
const MAX_LOC_CHARS = 2048;
const MAX_FIELD_CHARS = 8192;
const MAX_PENDING = 64 * 1024;
const MAX_DEPTH = 100;
const MAX_ALTERNATES = 200;
const MAX_PREFIXES = 200;
const SNIFF_BYTES = 300; // enough to read the encoding in the XML declaration
// Counted as JSON in UTF-8, so exactly what we send: a control character takes six bytes there.
const MAX_ANSWER_BYTES = 6 * 1024 * 1024; // 50,000 addresses of 85 characters with a date
const MAX_KEPT_BYTES = 96 * 1024 * 1024; // all sitemaps being read at the same time together
const DAY_MS = 24 * 3600 * 1000;

let keptNow = 0;

// XML knows these five names, in small letters only.
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decodeEntities = (s) => (s.includes('&') ? s.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos);/g, (m, e) => {
  if (e[0] !== '#') return ENTITIES[e];
  const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  try { return String.fromCodePoint(code); } catch { return m; }
}) : s);
const hasRawAmp = (s) => s.includes('&') && /&(?!(?:#x[0-9a-fA-F]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos);)/.test(s);
const hasText = (s) => /[^ \t\r\n]/.test(s);
const CONTROL_CHARACTER = /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/; // eslint-disable-line no-control-regex

/** Its own copy. A slice would keep the whole chunk it was cut from alive. */
const own = (s) => Buffer.from(s, 'utf8').toString('utf8');

const W3C_DATE = /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?)?)?$/;
/** Milliseconds, or null when it is not a W3C date (the only form a sitemap may use). */
function w3cDate(s) {
  const m = W3C_DATE.exec(s);
  if (!m) return null;
  const [, y, mo = '01', d = '01', h = '00', mi = '00', sec = '00'] = m;
  if (+mo < 1 || +mo > 12 || +d < 1 || +d > new Date(Date.UTC(+y, +mo, 0)).getUTCDate() || +h > 23 || +mi > 59 || +sec > 60) return null;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

const ATTRIBUTE = /\s+([^\s=<>"'/]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
const SITEMAP_NS = 'http://www.sitemaps.org/schemas/sitemap/0.9';

/** Why the XML is broken: the middle of one sentence. */
const BROKEN = {
  tags: 'A tag is not closed or not in its place',
  attribute: 'A value inside a tag has no quotes, or is there twice',
  control: 'It holds a control character, which XML does not allow',
  outside: 'There is text or another tag outside the main tag',
};

const RECORDS = { urlset: 'url', index: 'sitemap', rss: 'item', atom: 'entry' };

class SitemapReader {
  constructor({ url, contentType = '', now = Date.now() }) {
    this.url = url;
    this.contentType = contentType;
    this.now = now;
    try { const u = new URL(url); this.host = u.host.toLowerCase(); this.https = u.protocol === 'https:'; } catch { this.host = ''; this.https = false; }
    this.first = null; // the start of the file, until its encoding is known
    this.decoder = null;
    this.buf = '';
    this.before = false; // something stands before the place we read now
    this.skipping = null; // { marker, cdata }: inside a comment or CDATA, until this marker
    this.prefixes = new Set(['xml', 'xmlns']);
    this.mode = null; // 'xml' | 'text'
    this.format = null; // urlset | index | rss | atom | text
    this.stack = [];
    this.record = null;
    this.field = null; // { name, tag, raw, text }
    this.rootPrefix = '';
    this.rootClosed = false;
    this.stopped = null; // why we stopped reading early
    this.broken = false; // or a key of BROKEN
    this.ampSeen = false;
    this.entries = [];
    this.total = 0;
    this.refused = 0; // addresses we count but do not send
    this.keptBytes = 0;
    this.full = false;
    this.seen = new Set();
    this.lastmods = new Set();
    this.withLastmod = 0;
    this.counts = {};
    this.examples = {};
  }

  // ── input ──

  /** @returns {boolean} false: enough read, stop the download */
  write(bytes) {
    if (this.stopped) return false;
    if (this.decoder) this.feed(this.decode(bytes), false);
    else {
      this.first = this.first ? Buffer.concat([this.first, bytes]) : bytes;
      if (this.first.length >= SNIFF_BYTES) this.start();
    }
    return !this.stopped;
  }

  start() {
    this.decoder = this.pickDecoder(this.first);
    this.feed(this.decode(this.first), false);
    this.first = null;
  }

  /** The next piece as text. From the first byte that does not fit the encoding on, we read on leniently. */
  decode(bytes) {
    const stream = { stream: bytes !== undefined };
    try {
      return this.decoder.decode(bytes, stream);
    } catch {
      this.count('BAD_ENCODING');
      this.decoder = new TextDecoder(this.decoder.encoding);
      return this.decoder.decode(bytes, stream);
    }
  }

  breakXml(why) {
    if (!this.broken) this.broken = why;
  }

  end({ truncated = false } = {}) {
    if (this.first && !this.stopped) this.start();
    if (this.decoder && !this.stopped) this.feed(truncated ? '' : this.decode(), true);
    if (this.mode === 'xml' && this.format && !truncated && !this.rootClosed && !this.stopped) this.breakXml('tags');
    if (this.record) this.closeRecord(); // a file cut short still gives its last full address
  }

  pickDecoder(bytes) {
    const make = (label) => { try { return new TextDecoder(label, { fatal: true }); } catch { return null; } };
    if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) return make(bytes[0] === 0xff ? 'utf-16le' : 'utf-16be');
    const declared = /^(?:\xef\xbb\xbf)?\s*<\?xml[^>]{0,200}encoding\s*=\s*["']([A-Za-z0-9._-]+)["']/.exec(bytes.subarray(0, 300).toString('latin1'));
    const inHeader = /charset\s*=\s*["']?([^\s"';]+)/i.exec(this.contentType);
    const label = declared ? declared[1] : inHeader && inHeader[1];
    return (label && !/^utf-?16/i.test(label) && make(label)) || make('utf-8');
  }

  feed(text, last) {
    this.buf += text;
    if (!this.mode) {
      const start = this.buf.trimStart();
      if (start.length < this.buf.length) this.before = true;
      if (!start && !last) { this.buf = ''; return; }
      if (!start) { this.stopped = 'empty'; return; }
      this.buf = start;
      this.mode = start[0] === '<' ? 'xml' : 'text';
    }
    if (this.mode === 'xml') {
      if (CONTROL_CHARACTER.test(text)) this.breakXml('control');
      this.scanXml(last);
    } else this.scanLines(last);
    if (!this.stopped && this.buf.length > MAX_PENDING) { this.breakXml('tags'); this.stopped = 'broken'; }
    if (this.stopped) this.buf = '';
  }

  // ── plain text list ──

  scanLines(last) {
    const lines = this.buf.split(/\r\n|\r|\n/);
    this.buf = last ? '' : lines.pop();
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      if (!this.format) {
        if (!/^https?:\/\/\S+$/i.test(line)) { this.stopped = 'not-xml'; return; }
        this.format = 'text';
      }
      this.add({ loc: line, lastmod: null, alternates: [] });
    }
  }

  // ── XML ──

  scanXml(last) {
    const { buf } = this;
    let i = 0;
    const skipTo = (marker, from) => {
      const at = buf.indexOf(marker, from);
      return at < 0 ? -1 : at + marker.length;
    };
    while (!this.stopped) {
      if (this.skipping) {
        const { marker, cdata } = this.skipping;
        const at = buf.indexOf(marker, i);
        // The marker itself may be cut in two: leave its possible start for the next piece.
        const stop = at < 0 ? Math.max(i, buf.length - marker.length + 1) : at;
        if (cdata) this.addText(buf.slice(i, stop), true);
        i = stop;
        if (at < 0) break;
        i += marker.length;
        this.skipping = null;
        this.before = true;
        continue;
      }
      const lt = buf.indexOf('<', i);
      if (lt < 0) {
        // A piece can end inside "&amp;": leave that for the next one.
        const amp = last ? -1 : buf.lastIndexOf('&');
        const stop = amp >= i && buf.length - amp < 10 ? amp : buf.length;
        this.addText(buf.slice(i, stop), false);
        i = stop;
        break;
      }
      if (lt > i) this.addText(buf.slice(i, lt), false);
      i = lt;
      if (buf.length - lt < 9 && !last) break; // cannot tell yet what starts here
      let end;
      const comment = buf.startsWith('<!--', lt);
      if (this.rootClosed && !comment && buf[lt + 1] !== '?') { this.breakXml('outside'); this.stopped = 'done'; break; }
      if (comment) {
        this.skipping = { marker: '-->', cdata: false };
        end = lt + 4;
      } else if (buf.startsWith('<![CDATA[', lt)) {
        this.skipping = { marker: ']]>', cdata: true };
        end = lt + 9;
      } else if (buf[lt + 1] === '?') {
        end = skipTo('?>', lt + 2);
        if (end >= 0 && this.before && /^<\?xml\s/.test(buf.slice(lt, lt + 6))) this.count('LEADING_WHITESPACE');
      } else if (buf[lt + 1] === '!') {
        if (/^<!doctype\s+html/i.test(buf.slice(lt, lt + 20))) { if (this.format) this.breakXml('outside'); this.stopped = 'html'; break; }
        const open = buf.indexOf('[', lt);
        const gt = buf.indexOf('>', lt);
        end = open >= 0 && gt >= 0 && open < gt ? skipTo(']>', open) : gt < 0 ? -1 : gt + 1;
      } else {
        end = this.tagEnd(buf, lt + 1);
        if (end >= 0) this.tag(buf.slice(lt + 1, end - 1));
      }
      if (end < 0) break; // the rest is in the next piece
      i = end;
      this.before = true;
    }
    this.buf = buf.slice(i);
  }

  /** Just after the ">" of a tag; one inside quotes does not count. */
  tagEnd(buf, from) {
    const re = /["'>]/g;
    re.lastIndex = from;
    for (let m = re.exec(buf); m; m = re.exec(buf)) {
      if (m[0] === '>') return m.index + 1;
      const close = buf.indexOf(m[0], m.index + 1);
      if (close < 0) return -1;
      re.lastIndex = close + 1;
    }
    return -1;
  }

  addText(text, cdata) {
    const { field } = this;
    if (!text) return;
    if (!this.stack.length && hasText(text)) this.breakXml('outside');
    if (!field) {
      // An image address or a title breaks the file as well.
      if (!cdata && !this.ampSeen && hasRawAmp(text)) { this.count('UNESCAPED_AMP', text.trim()); this.ampSeen = true; }
      return;
    }
    if (cdata) {
      this.settleText();
      if (field.text.length < MAX_FIELD_CHARS) field.text += text;
    } else if (field.raw.length < MAX_FIELD_CHARS) field.raw += text;
  }

  settleText() {
    const { field } = this;
    if (!field.raw) return;
    if (hasRawAmp(field.raw)) this.count('UNESCAPED_AMP', field.raw.trim());
    if (field.text.length < MAX_FIELD_CHARS) field.text += decodeEntities(field.raw);
    field.raw = '';
  }

  tag(source) {
    if (source[0] === '/') { this.closeTag(source.slice(1).trim()); return; }
    const name = /^[^\s/]+/.exec(source)?.[0] || '';
    this.ampSeen = false;
    if (!/^[A-Za-z_][\w.:-]*$/.test(name)) { this.breakXml('tags'); return; }
    const attributes = this.attributesOf(source, name);
    const selfClosing = source.endsWith('/');
    const colon = name.indexOf(':');
    const prefix = colon < 0 ? '' : name.slice(0, colon);
    const local = name.slice(colon + 1);
    if (!this.format) {
      const root = local.toLowerCase();
      this.format = { urlset: 'urlset', sitemapindex: 'index', rss: 'rss', rdf: 'rss', feed: 'atom' }[root] || null;
      if (!this.format) { this.stopped = ['html', 'head', 'body', 'title', 'script', 'div', 'meta'].includes(root) ? 'html' : 'other-xml'; return; }
      this.rootPrefix = prefix;
      const namespace = attributes.get(prefix ? `xmlns:${prefix}` : 'xmlns') || '';
      if ((this.format === 'urlset' || this.format === 'index') && namespace !== SITEMAP_NS) this.count('BAD_NAMESPACE', namespace);
      if (selfClosing) { this.rootClosed = true; return; }
      this.stack.push(name);
      return;
    }
    if (!selfClosing) {
      if (this.stack.length >= MAX_DEPTH) { this.breakXml('tags'); this.stopped = 'broken'; return; }
      this.stack.push(name);
    }
    this.openElement({ name, prefix, local, attributes, selfClosing });
  }

  /** The attributes of a tag, checked. Prefixes count as declared from here to the end of the file. */
  attributesOf(source, name) {
    const out = new Map();
    let end = name.length;
    ATTRIBUTE.lastIndex = end;
    for (let m = ATTRIBUTE.exec(source); m; m = ATTRIBUTE.exec(source)) {
      end = ATTRIBUTE.lastIndex;
      const [, key, double, single] = m;
      const value = double ?? single;
      if (hasRawAmp(value)) this.count('UNESCAPED_AMP', value);
      if (out.has(key)) this.breakXml('attribute');
      out.set(key, decodeEntities(value).trim());
      if (key.startsWith('xmlns:') && this.prefixes.size < MAX_PREFIXES) this.prefixes.add(own(key.slice(6)));
    }
    if (!/^\s*\/?$/.test(source.slice(end))) this.breakXml('attribute');
    for (const n of [name, ...out.keys()]) {
      const prefix = n.includes(':') ? n.slice(0, n.indexOf(':')) : 'xml';
      if (!this.prefixes.has(prefix)) this.count('UNDECLARED_PREFIX', `<${name}>`);
    }
    return out;
  }

  openElement({ name, prefix, local, attributes, selfClosing }) {
    const ownName = prefix === this.rootPrefix || prefix === '';
    if (ownName && local === RECORDS[this.format]) {
      if (this.record) this.closeRecord();
      if (!selfClosing) this.record = { loc: null, lastmod: null, alternates: [] };
      return;
    }
    if (!this.record) return;
    if (this.format === 'urlset' && local === 'link') {
      const [rel, lang, href] = ['rel', 'hreflang', 'href'].map((k) => attributes.get(k));
      // A cut language link would be a wrong address, so a link that is too long is left out.
      if (/\balternate\b/i.test(rel || '') && lang && href && href.length <= MAX_LOC_CHARS && this.record.alternates.length < MAX_ALTERNATES) {
        this.record.alternates.push({ lang: own(lang.slice(0, 40)), href: own(href) });
      }
      return;
    }
    if (this.format === 'atom' && local === 'link') {
      const rel = attributes.get('rel');
      if (!this.record.loc && (!rel || rel === 'alternate')) this.record.loc = attributes.get('href') || null;
      return;
    }
    const fields = { urlset: { loc: 'loc', lastmod: 'lastmod' }, index: { loc: 'loc', lastmod: 'lastmod' }, rss: { link: 'loc', pubDate: 'lastmod' }, atom: { updated: 'lastmod' } }[this.format];
    const field = ownName ? fields[local] : null;
    if (field && !selfClosing) this.field = { name: field, tag: name, raw: '', text: '' };
  }

  closeTag(name) {
    this.ampSeen = false;
    const at = this.stack.lastIndexOf(name);
    if (at < 0) { this.breakXml('tags'); return; }
    if (at !== this.stack.length - 1) this.breakXml('tags');
    this.stack.length = at;
    if (this.field && this.field.tag === name) {
      this.settleText();
      const text = this.field.text.trim();
      if (this.record && this.record[this.field.name] === null) this.record[this.field.name] = text;
      else if (this.record && (this.format === 'urlset' || this.format === 'index')) this.count('DUPLICATE_TAG', text);
      this.field = null;
    }
    const local = name.slice(name.indexOf(':') + 1);
    if (this.record && local === RECORDS[this.format]) this.closeRecord();
    if (at === 0) this.rootClosed = true; // read on: text after the last tag breaks the file
  }

  closeRecord() {
    const { record } = this;
    this.record = null;
    this.field = null;
    if (!record.loc) { this.count('MISSING_LOC'); return; }
    this.add(record);
  }

  // ── one address ──

  count(code, example) {
    this.counts[code] = (this.counts[code] || 0) + 1;
    if (example && !this.examples[code]) this.examples[code] = own(example.length > 90 ? `${example.slice(0, 89)}…` : example);
  }

  add({ loc, lastmod, alternates }) {
    this.total += 1;
    if (this.entries.length >= MAX_ENTRIES || this.full) return;
    if (CONTROL_CHARACTER.test(loc)) {
      this.refused += 1;
      if (this.broken !== 'control') this.count('BAD_URL', loc.slice(0, MAX_LOC_CHARS).replace(/[\x00-\x1f\ufffe\uffff]/g, '')); // eslint-disable-line no-control-regex
      return;
    }
    const entry = { loc: own(loc.slice(0, MAX_LOC_CHARS)) };
    this.check(loc, lastmod, entry.loc);
    if (loc.length > MAX_LOC_CHARS) entry.cut = true; // not the real address any more
    if (lastmod) entry.lastmod = own(lastmod.slice(0, 60));
    if (alternates.length) entry.alternates = alternates;
    const bytes = Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (this.keptBytes + bytes > MAX_ANSWER_BYTES || keptNow + bytes > MAX_KEPT_BYTES) { this.full = true; return; }
    this.keptBytes += bytes;
    keptNow += bytes;
    this.entries.push(entry);
  }

  check(loc, lastmod, kept) {
    let u = null;
    if (/^https?:\/\//i.test(loc) && !/\s/.test(loc)) { try { u = new URL(loc); } catch { u = null; } }
    if (!u) this.count(/^https?:\/\//i.test(loc) ? 'BAD_URL' : 'RELATIVE_URL', loc);
    else {
      if (u.host.toLowerCase() !== this.host) this.count('OTHER_HOST', loc);
      else if (this.https && u.protocol === 'http:') this.count('HTTP_URL', loc);
      if (loc.length > MAX_LOC_CHARS) this.count('LONG_URL', loc);
      if (u.hash) this.count('HASH_URL', loc);
    }
    if (this.seen.has(loc)) this.count('DUPLICATE_URL', loc);
    else if (loc.length <= MAX_LOC_CHARS) this.seen.add(kept);
    if (!lastmod) return;
    this.withLastmod += 1;
    if (this.lastmods.size < 2) this.lastmods.add(own(lastmod.slice(0, 60)));
    if (this.format !== 'urlset' && this.format !== 'index') return; // feeds have their own date forms
    const t = w3cDate(lastmod);
    if (t === null) this.count('BAD_LASTMOD', lastmod);
    else if (t > this.now + DAY_MS) this.count('FUTURE_LASTMOD', lastmod);
  }

  release() {
    keptNow -= this.keptBytes;
    this.keptBytes = 0;
  }

  // ── result ──

  get kind() {
    return { urlset: 'urlset', index: 'index', rss: 'feed', atom: 'feed', text: 'text' }[this.format] || 'invalid';
  }

  /** Everything SitemapFacts says about the file itself. `truncated`: we did not get the whole body. */
  result({ bytes, truncated }) {
    // The reader stopped by itself, or it has the whole list: that is not a cut.
    const cut = truncated && this.stopped === null && !this.rootClosed;
    this.end({ truncated: cut });
    const { kind, total, entries } = this;
    return {
      kind,
      total,
      truncated: cut || entries.length + this.refused < total,
      problems: this.problems({ bytes, truncated: cut }),
      entries: kind === 'index' ? [] : entries,
      children: kind === 'index' ? entries : [],
    };
  }

  problems({ bytes, truncated }) {
    const out = [];
    const { counts, examples, total } = this;
    const add = (code, severity, message, count) => out.push({ code, severity, message, ...(count ? { count } : {}) });
    const n = (code) => counts[code] || 0;
    const some = (code, one, many) => {
      const c = n(code);
      const eg = examples[code] ? ` Example: ${examples[code]}` : '';
      return `${c === 1 ? one : many.replace('{n}', c.toLocaleString('en-US'))}${eg}`;
    };
    const what = this.kind === 'index' ? 'sitemaps' : 'addresses';

    if (this.kind === 'invalid') {
      if (this.stopped === 'html') add('HTML_ANSWER', 'error', 'This address shows a web page, not a sitemap file. Search engines cannot read it as a sitemap.');
      else if (this.stopped === 'empty' || bytes === 0) add('EMPTY', 'error', 'The file is empty.');
      else if (this.stopped === 'other-xml') add('NOT_SITEMAP', 'error', 'This is an XML file, but not a sitemap. A sitemap starts with <urlset> or <sitemapindex>.');
      else add('NOT_XML', 'error', 'This file is not XML, so search engines cannot read it as a sitemap.');
      return out;
    }
    if (n('LEADING_WHITESPACE')) add('LEADING_WHITESPACE', 'error', 'Something stands before <?xml, such as a blank line. Nothing may come before it, so search engines may drop the file.');
    if (this.broken) add('BROKEN_XML', 'error', `The XML is broken. ${BROKEN[this.broken]}, so search engines may drop the file.`);
    if (n('BAD_ENCODING')) add('BAD_ENCODING', 'error', 'Some letters are not saved in the encoding the file declares. Save the whole file as UTF-8.');
    if (n('BAD_NAMESPACE')) {
      const found = examples.BAD_NAMESPACE ? ` Found: ${examples.BAD_NAMESPACE}` : '';
      add('BAD_NAMESPACE', 'error', `The first tag needs xmlns${this.rootPrefix && `:${this.rootPrefix}`}="${SITEMAP_NS}". Without exactly this, search engines report a wrong namespace.${found}`);
    }
    if (n('UNDECLARED_PREFIX')) add('UNDECLARED_PREFIX', 'error', some('UNDECLARED_PREFIX', '1 tag uses a prefix that the file never declares. Add its xmlns to the first tag.', '{n} tags use a prefix that the file never declares. Add its xmlns to the first tag.'), n('UNDECLARED_PREFIX'));
    if (n('UNESCAPED_AMP')) add('UNESCAPED_AMP', 'error', some('UNESCAPED_AMP', '1 value has a bare & sign. Write it as &amp; in XML.', '{n} values have a bare & sign. Write it as &amp; in XML.'), n('UNESCAPED_AMP'));
    if (total === 0) add('EMPTY', 'error', `This sitemap lists no ${what}.`);
    if (total > MAX_ENTRIES) add('TOO_MANY_URLS', 'error', `This file lists ${truncated ? 'more than ' : ''}${(truncated ? MAX_ENTRIES : total).toLocaleString('en-US')} ${what}. The limit is 50,000 per file. Split it.`, total);
    if (bytes > MAX_FILE_BYTES) add('TOO_LARGE_FILE', 'error', 'This file is over 50 MB unzipped. Search engines do not read files that large. Split it.');
    if (n('MISSING_LOC')) add('MISSING_LOC', 'error', some('MISSING_LOC', '1 entry has no address in it.', '{n} entries have no address in them.'), n('MISSING_LOC'));
    if (n('RELATIVE_URL')) add('RELATIVE_URL', 'error', some('RELATIVE_URL', '1 address is not a full web address. It must start with https://.', '{n} addresses are not full web addresses. They must start with https://.'), n('RELATIVE_URL'));
    if (n('BAD_URL')) add('BAD_URL', 'error', some('BAD_URL', '1 address has a space or a broken part. Write a space as %20.', '{n} addresses have a space or a broken part. Write a space as %20.'), n('BAD_URL'));
    if (n('DUPLICATE_TAG')) add('DUPLICATE_TAG', 'error', some('DUPLICATE_TAG', '1 entry has the same tag twice. Only the first one counts.', '{n} tags are there twice in one entry. Only the first one counts.'), n('DUPLICATE_TAG'));
    if (n('LONG_URL')) add('LONG_URL', 'error', some('LONG_URL', '1 address is longer than 2,048 characters.', '{n} addresses are longer than 2,048 characters.'), n('LONG_URL'));
    if (n('OTHER_HOST')) add('OTHER_HOST', 'warning', some('OTHER_HOST', '1 address is on another host than the sitemap. Search engines may ignore it.', '{n} addresses are on another host than the sitemap. Search engines may ignore them.'), n('OTHER_HOST'));
    if (n('HTTP_URL')) add('HTTP_URL', 'warning', some('HTTP_URL', '1 address starts with http, but the sitemap uses https.', '{n} addresses start with http, but the sitemap uses https.'), n('HTTP_URL'));
    if (n('DUPLICATE_URL')) add('DUPLICATE_URL', 'warning', some('DUPLICATE_URL', '1 address is listed more than once.', '{n} addresses are listed more than once.'), n('DUPLICATE_URL'));
    if (n('BAD_LASTMOD')) add('BAD_LASTMOD', 'warning', some('BAD_LASTMOD', '1 last change date is in a form search engines cannot read. Use a date like 2026-12-25.', '{n} last change dates are in a form search engines cannot read. Use a date like 2026-12-25.'), n('BAD_LASTMOD'));
    if (n('FUTURE_LASTMOD')) add('FUTURE_LASTMOD', 'warning', some('FUTURE_LASTMOD', '1 last change date is in the future.', '{n} last change dates are in the future.'), n('FUTURE_LASTMOD'));
    if (this.format === 'urlset' && total >= 5 && this.withLastmod === Math.min(total, this.entries.length) && this.lastmods.size === 1) {
      add('SAME_LASTMOD', 'warning', 'Every address has the same last change date. Google ignores these dates when they do not match real changes.', total);
    }
    if (n('HASH_URL')) add('HASH_URL', 'info', some('HASH_URL', '1 address has a # part. Search engines drop it.', '{n} addresses have a # part. Search engines drop it.'), n('HASH_URL'));
    if (this.format === 'urlset' && total > 0 && this.withLastmod === 0) add('NO_LASTMOD', 'info', 'No address has a last change date. Google uses these dates when they are right.');
    return out;
  }
}

/**
 * @param {string} url
 * @param {{ signal?: AbortSignal, visitor?: string }} [o] the call's deadline, and who asked
 * @returns {Promise<{ facts: object, notStarted: boolean }>} SitemapFacts
 */
async function readSitemap(url, { signal = null, visitor = '', now = Date.now(), readCapBytes = READ_CAP_BYTES, workMs } = {}) {
  let reader = null;
  let failure = null; // the file was too much work for the reader
  let head = null; // the first bytes of an error page, to tell a block from a plain error
  const res = await fetchUrl(url, {
    accept: 'application/xml,text/xml,text/plain;q=0.9,*/*;q=0.8',
    maxBytes: readCapBytes,
    timeoutMs: SITEMAP_TIMEOUT_MS,
    signal,
    visitor,
    bodyOptions: ({ finalUrl, status, contentType }) => {
      const ok = status >= 200 && status < 300;
      if (ok) reader = openReader({ url: finalUrl, contentType, now, workMs });
      return {
        sniffGzip: ok,
        keepPartial: true,
        onChunk: (chunk) => {
          if (!head) head = Buffer.from(chunk.subarray(0, 30_000));
          return ok ? reader.write(chunk).catch((err) => { failure = err; return false; }) : false;
        },
      };
    },
  });
  const out = {
    url: res.requestedUrl, finalUrl: res.finalUrl, status: res.hops.some((h) => h.location === null) ? res.status : 0, error: res.error ? res.error.toJSON() : null, kind: 'invalid', gzipped: res.gzipped,
    bytes: res.bytes, total: 0, entries: [], children: [], problems: [], truncated: false,
  };
  const blocked = !res.error && detectBotProtection(res.status, { get: (k) => res.headers[k] }, head ? head.toString('utf8') : '');
  if (blocked) {
    out.problems.push({ code: 'BLOCKED', severity: 'error', message: 'The website blocks automated visitors, so we could not read this file.' });
  } else if (!res.error && !reader) {
    out.problems.push({ code: 'HTTP_STATUS', severity: 'error', message: `This address answers with status ${res.status}, so search engines cannot read a sitemap here.` });
  } else if (!res.error) {
    try {
      if (failure) throw failure;
      Object.assign(out, await reader.end({ bytes: res.bytes, truncated: res.truncated }));
    } catch (err) {
      out.error = (err instanceof PublicFetchError ? err : new PublicFetchError('NETWORK')).toJSON();
    }
  }
  if (reader) reader.close();
  return { facts: out, notStarted: !!(res.error && res.error.notStarted) };
}

/** Does the start of this file look like a sitemap? (the quick check of /site) */
function looksLikeSitemap(bytes) {
  const reader = new SitemapReader({ url: 'https://example.com/' });
  if (bytes.length) reader.write(bytes);
  if (!reader.format && !reader.stopped) reader.end({ truncated: true });
  const { kind } = reader;
  reader.release();
  return kind !== 'invalid';
}

module.exports = { SitemapReader, readSitemap, looksLikeSitemap, w3cDate, MAX_ENTRIES, READ_CAP_BYTES, _kept: () => keptNow };
