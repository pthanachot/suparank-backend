'use strict';

/**
 * AI Audits: an engine's markdown answer as readable plain text
 * (aud/SPEC.md section 5, ask.js).
 *
 * The report shows whole answers as proof, the scorer reads names in them and
 * the highlights index into them, so there is ONE stored version of a text:
 * the one this file makes. Links lose their address but keep their words;
 * link chips that only name a source ("[yelp.com](https://...)") go, because
 * the sources are listed on their own. Pure.
 */

const MAX_ANSWER_CHARS = 12000;
const MAX_LINKS = 200;

// Kept link labels are wrapped in private use characters while the text is
// cleaned, so their final place is known at the end. Input never has them.
const OPEN = '\uE000';
const CLOSE = '\uE001';
const FIRST_ID = 0xE100;
const MARK_RE = /\uE000([\uE100-\uE1FF])|\uE001/g;

const DASH = '\u2010-\u2015\u2212';

/** One markdown link at s[i] === '[': { label, url, end } or null. Brackets and parentheses may nest. */
function readLink(s, i) {
  // Nothing closes it: no need to walk to the limit for every bracket of a hostile text.
  if (s.indexOf(']', i) < 0 || s.indexOf(')', i) < 0) return null;
  let depth = 1;
  let j = i + 1;
  for (; j < s.length; j += 1) {
    const ch = s[j];
    if (ch === '\n' || j - i > 1000) return null;
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  if (j >= s.length || s[j + 1] !== '(') return null;
  let k = j + 2;
  let parens = 1;
  for (; k < s.length; k += 1) {
    const ch = s[k];
    if (ch === '\n' || k - j > 9000) return null;
    if (ch === '(') parens += 1;
    else if (ch === ')') {
      parens -= 1;
      if (parens === 0) break;
    }
  }
  if (k >= s.length) return null;
  // [label](url "title"): the title is not part of the address.
  const url = s.slice(j + 2, k).trim().split(/\s/)[0] || '';
  return { label: s.slice(i + 1, j), url, end: k + 1 };
}

/** A label that names a source, not something in the sentence: "", "3", "[1]", a URL, a domain. */
function isSourceLabel(label) {
  const l = label.replace(/[*_`]/g, '').trim();
  return !l || /^\[?\d+\]?$/.test(l) || /^https?:\/\//i.test(l) || /^(?:www\.)?[\w-]+(?:\.[\w-]+)+(?:\/\S*)?$/.test(l);
}

// Words before a domain that make it part of the sentence ("Website: x.com",
// "according to x.com"): without it the sentence would break off.
const NEEDS_LABEL = /(?:^|[\s(*•])(?:website|web ?site|web|site|url|online|visit|see|book|more|at|on|from|via|by|in|to|with|per|and|or)\s*:?\s*[*_]*\s*$/i;

/**
 * "1. [smithplumbing.com](...): open 24/7": the address is how the answer names
 * the business. A bullet with nothing behind the link is a list of sources.
 */
function startsItem(before, s, end) {
  const tail = before.slice(-24);
  const at = tail.lastIndexOf('\n');
  if (at < 0 && before.length > 24) return false; // far into a line
  const line = tail.slice(at + 1);
  if (/^\s*\d{1,2}[.)]\s*[*_]*$/.test(line)) return true;
  return /^\s*[*+\u2022-]\s+[*_]*$/.test(line) && /^[*_]*\s*[:,(\u2010-\u2015-]?\s*[\p{L}\p{N}]/u.test(s.slice(end, end + 40).split('\n')[0]);
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '-', mdash: '-', rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', hellip: '...', bull: '\u2022', middot: '\u00b7' };
function decodeEntities(s) {
  return s.replace(/&(?:([a-z]{2,8})|#(\d{1,7})|#x([0-9a-f]{1,6}));/gi, (m, name, dec, hex) => {
    if (name) return ENTITIES[name.toLowerCase()] ?? m;
    const cp = dec ? parseInt(dec, 10) : parseInt(hex, 16);
    if (!(cp > 31 && cp <= 0x10ffff) || (cp >= 0xd800 && cp <= 0xdfff) || (cp >= 0xe000 && cp <= 0xf8ff)) return ' ';
    return String.fromCodePoint(cp);
  });
}

/** ChatGPT's own markers: citations go, an entity keeps its name (entity["type","Name","note"]). */
function dropAppMarkers(s) {
  return s
    .replace(/\uE200([^\uE201]{0,2000})\uE201/g, (m, inner) => {
      const list = /^entity[\s\uE202]*(\[[\s\S]*\])$/.exec(inner);
      if (!list) return '';
      try {
        const parsed = JSON.parse(list[1]);
        return typeof parsed[1] === 'string' ? parsed[1] : '';
      } catch { return ''; }
    })
    .replace(/[\uE000-\uF8FF]/g, '')
    .replace(/\u3010[^\u3011\n]{0,80}\u3011/g, '');
}

/** A bare address as people write it: no scheme, no www, no query. */
function shortUrl(raw) {
  const tail = /[).,;:!?'"\]]+$/.exec(raw);
  const url = tail ? raw.slice(0, -tail[0].length) : raw;
  try {
    const u = new URL(url);
    const path = u.pathname === '/' ? '' : u.pathname.replace(/\/$/, '');
    return u.hostname.replace(/^www\./, '') + (path.length <= 60 ? path : '') + (tail ? tail[0] : '');
  } catch {
    return raw;
  }
}

function tableRow(line) {
  return line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim()).filter(Boolean).join(' | ');
}

const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const RULE_LINE = /^\s*(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,}|={3,})\s*$/;
const SOURCES_LINE = /^[\s\u2022]*(?:sources?|references?|citations?|quellen|fuentes|fontes|bronnen|fonti)\s*:?[\s.,;|\u00b7\u2022]*$/i;

function cleanLine(raw) {
  if (RULE_LINE.test(raw) || (raw.includes('|') && TABLE_RULE.test(raw))) return null;
  let line = raw;
  if (/^\s*\|.*\|\s*$/.test(line)) line = tableRow(line);
  line = line
    .replace(/^\s*(?:>\s?)+/, '')
    .replace(/^\s{0,3}#{1,6}\s+/, '')
    .replace(/\s+#+\s*$/, '')
    .replace(/^(\s*)[*+-]\s+/, '$1\u2022 ')
    .replace(/^\s+/, (sp) => (sp.length >= 2 ? '  ' : ''));
  return line;
}

/**
 * Markdown to plain text.
 * @returns {{ text: string, links: { at: number, len: number, url: string }[] }}
 *   links: the words that were a link, by place in `text`.
 */
function toPlainText(markdown, { max = MAX_ANSWER_CHARS } = {}) {
  const s = dropAppMarkers(String(markdown || '').replace(/\r\n?/g, '\n'));
  const urls = [];
  let out = '';
  let i = 0;
  while (i < s.length) {
    const at = s.indexOf('[', i);
    if (at === -1) { out += s.slice(i); break; }
    const link = readLink(s, at);
    if (!link) { out += s.slice(i, at + 1); i = at + 1; continue; }
    const image = at > 0 && s[at - 1] === '!';
    out += s.slice(i, image ? at - 1 : at);
    i = link.end;
    if (image) continue;
    const source = isSourceLabel(link.label);
    if (source && !(/[a-z]/i.test(link.label) && (NEEDS_LABEL.test(out.slice(-40).split('\n').pop()) || startsItem(out, s, i)))) continue;
    const label = source ? shortUrl(/^https?:/i.test(link.label.trim()) ? link.label.trim() : `https://${link.label.trim()}`) : link.label;
    if (/^https?:\/\//i.test(link.url) && urls.length < MAX_LINKS) {
      out += OPEN + String.fromCharCode(FIRST_ID + urls.length) + label + CLOSE;
      urls.push(link.url);
    } else out += label;
  }

  out = decodeEntities(out
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?[a-z][^>\n]{0,500}>/gi, ''))
    .replace(/\[\^?\d+(?:\s*,\s*\d+)*\]/g, '')
    // An address alone in parentheses is a source; any other stays, shortened.
    .replace(/\(\s*https?:\/\/[^\s)]+\s*\)/gi, '')
    .replace(/https?:\/\/[^\s<>\uE000\uE001]+/gi, shortUrl);

  out = out.split('\n').map(cleanLine).filter((l) => l !== null).join('\n')
    .replace(/```[a-z]*\n?|`/gi, '')
    .replace(/\*\*|__|~~/g, '')
    .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?!\w)/gm, '$1$2')
    .replace(/(^|[^\w])_(?=\S)([^_\n]*?\S)_(?!\w)/gm, '$1$2')
    .replace(/\\([\\`*_{}[\]()#+\-.!|>~$&])/g, '$1')
    // House style (D17): no long dashes in anything we show.
    .replace(new RegExp(`(\\d)[ \\t]?[${DASH}][ \\t]?(?=\\d)`, 'g'), '$1-')
    .replace(new RegExp(`(\\S)[\\u2010\\u2011](?=\\S)`, 'g'), '$1-')
    .replace(new RegExp(`[ \\t]*[${DASH}]+[ \\t]*`, 'g'), ' - ')
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
    .replace(/[\t\u00a0]/g, ' ')
    .replace(/\(\s*[,;.\s]*\)/g, '')
    .replace(/(\S) {2,}/g, '$1 ')
    .replace(/ +([.,;)])(?!\w)/g, '$1')
    .replace(/[ \t]+$/gm, '');

  out = out.split('\n').filter((l) => !SOURCES_LINE.test(l) && !/^\s*[\u2022|]\s*$/.test(l)).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (out.length > max) {
    const cut = out.slice(0, max);
    const stop = Math.max(cut.lastIndexOf('\n'), cut.lastIndexOf('. ') + 1);
    out = cut.slice(0, stop > max * 0.7 ? stop : max).replace(/[\uD800-\uDBFF]$/, '').trim();
  }

  // The marks go, their places stay.
  const links = [];
  let text = '';
  let from = 0;
  let open = null;
  for (const m of out.matchAll(MARK_RE)) {
    text += out.slice(from, m.index);
    from = m.index + m[0].length;
    if (m[1]) open = { at: text.length, url: urls[m[1].charCodeAt(0) - FIRST_ID] };
    else if (open) {
      if (text.length > open.at) links.push({ at: open.at, len: text.length - open.at, url: open.url });
      open = null;
    }
  }
  text += out.slice(from);
  return { text, links };
}

/** One line of plain words from a stranger (title, name): tags, marks and long dashes gone, capped. */
function plainLine(value, max = 200) {
  if (typeof value !== 'string') return '';
  return decodeEntities(value.replace(/<\/?[a-z][^>]{0,500}>/gi, ' '))
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u2069\uE000-\uF8FF\uFEFF]/g, ' ')
    .replace(new RegExp(`(\\S)[${DASH}](?=\\S)`, 'g'), '$1-')
    .replace(new RegExp(`[${DASH}]`, 'g'), '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .replace(/[\uD800-\uDBFF]$/, '')
    .trim();
}

// Words that keep their capital inside a sentence.
const PROPER = /^(thai|chinese|japanese|korean|indian|italian|french|german|spanish|mexican|greek|turkish|vietnamese|swedish|english|american|asian|european|invisalign|botox|google|facebook|instagram|shopify|wordpress|tesla|bmw|audi|toyota|honda|ford|mercedes|porsche|volkswagen|apple|iphone|samsung|christian|catholic|jewish|muslim|montessori)\b/i;

// One capital and then small letters: not HVAC, YouTube or the E of E-commerce.
const PLAIN_WORD = /^\p{Lu}\p{Ll}[^\p{Lu}]*$/u;
// What follows can be a place or a name ("Roofer in New York"): left as typed.
const NAME_AHEAD = /^(?:in|near|at|by|of|for|from|with)$/i;

/**
 * A service as it reads inside a sentence: "Emergency plumber" and "Dental
 * Clinic" in small letters. "HVAC repair", "YouTube ads" and "Thai massage"
 * keep their capitals. When only some words have a capital, only the first
 * one changes: "Repair of Toyota cars" keeps its name.
 */
function inSentence(s) {
  const parts = s.split(/([\s/-]+)/); // words, with what is between them
  const stop = parts.findIndex((w, i) => i > 0 && NAME_AHEAD.test(w) && parts[i - 1].trim() === '');
  const head = stop === -1 ? parts : parts.slice(0, stop);
  const isTitle = head.every((w) => w === 'and' || w === 'or' || !/^\p{Ll}/u.test(w));
  return parts.map((w, i) => (i < head.length && (i === 0 || isTitle) && PLAIN_WORD.test(w) && !PROPER.test(w) ? w.toLowerCase() : w)).join('');
}

module.exports = { toPlainText, plainLine, inSentence, MAX_ANSWER_CHARS };
