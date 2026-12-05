'use strict';

/**
 * QA R10 C3: a table cell is stored as plain text, and that text is read as a
 * small markdown subset: **bold** / __bold__, *italic* / _italic_, `code` and
 * [text](url). Backslash escapes are honoured ("\*" is a star). Nothing else
 * is markup: "<b>x</b>" stays the text it is.
 *
 * Mirror of the frontend's suparank/components/editor/tableCellInline.ts. The
 * fixture tests/fixtures/tableCellInline/table-cell-inline.json is duplicated
 * at suparank/components/editor/__fixtures__/table-cell-inline.json (separate
 * repos): edit BOTH copies, or the parity silently stops being checked.
 *
 * This is NOT markdownToBlocks.js mdInlineToHtml: that one builds an href
 * without the scheme check. Every link here goes through safeHref.
 */

const { safeHref } = require('../utils/sanitizeBlockHtml');

const ESCAPABLE = new Set('\\`*_[]()<>~|!#'.split(''));
const isSpace = (c) => c === undefined || /\s/.test(c);
const isPunct = (c) => c !== undefined && /[\p{P}\p{S}]/u.test(c);
const MAX_PARSE = 5000;

// QA R11: "[Docs](example.com/page)" exported as a relative link, while the
// editor's link dialog adds https:// to the same text. A cell link that starts
// with a host now gets https:// the same way. A path ("/pricing",
// "docs/intro", "index.html"), an anchor, mailto: and tel: stay as typed, and
// safeHref still refuses javascript:, data: and the rest.

/** A host at the start of a link: "example.com/page", "www.x.co",
 *  "example.com:8080", "localhost:3000", an IPv4 address. */
const BARE_HOST = /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+(?:\p{L}{2,}|xn--[a-z0-9-]+))(?::\d{1,5})?(?:[/?#]|$)/iu;
/** A file name, not a host: "index.html", "guide.pdf". */
const FILE_NAME = /^[^/.?#]+\.(?:html?|php|aspx?|jsp|pdf|txt|md|json|xml|css|js|png|jpe?g|gif|svg|webp)(?:[?#]|$)/i;

/** The href for a cell link's url, or null when it is refused. Twin of the
 *  frontend's cellHref; the shared fixture pins both. */
function cellHref(raw) {
  let url = String(raw || '').replace(/[\x00-\x1F\x7F]/g, '').trim();
  // "https://https://x.com" (a pasted URL after a typed scheme) is one scheme.
  url = url.replace(/^(?:https?:\/\/)+(https?:\/\/)/i, '$1');
  if (/^\/\/[^/\\]/.test(url)) url = `https:${url}`;
  else if (BARE_HOST.test(url) && !FILE_NAME.test(url)) url = `https://${url}`;
  return safeHref(url);
}

function escapeText(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(s) {
  return escapeText(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** The editor's link rule (linkAttrsCore.ts) with no site known: a relative
 *  link, an anchor, mailto: and tel: are internal; any other host opens in a
 *  new tab. */
function isInternal(href) {
  return /^(#|\/(?!\/))/.test(href) || /^(mailto|tel):/i.test(href);
}

function readLink(src, i) {
  let depth = 0;
  let close = -1;
  for (let j = i; j < src.length; j++) {
    const c = src[j];
    if (c === '\\' && j + 1 < src.length) { j++; continue; }
    if (c === '[') depth++;
    else if (c === ']') { depth--; if (depth === 0) { close = j; break; } }
  }
  if (close < 0 || src[close + 1] !== '(') return null;
  let k = close + 2;
  while (src[k] === ' ') k++;
  let url = '';
  if (src[k] === '<') {
    const end = src.indexOf('>', k + 1);
    if (end < 0) return null;
    url = src.slice(k + 1, end);
    if (/[<\n]/.test(url)) return null;
    k = end + 1;
  } else {
    let paren = 0;
    for (; k < src.length; k++) {
      const c = src[k];
      if (c === '\\' && k + 1 < src.length && ESCAPABLE.has(src[k + 1])) { url += src[k + 1]; k++; continue; }
      if (/\s/.test(c)) break;
      if (c === '(') paren++;
      else if (c === ')') { if (paren === 0) break; paren--; }
      url += c;
    }
  }
  let m = k;
  while (src[m] === ' ') m++;
  if (m > k && (src[m] === '"' || src[m] === "'")) {
    const end = src.indexOf(src[m], m + 1);
    if (end < 0) return null;
    m = end + 1;
    while (src[m] === ' ') m++;
  }
  if (src[m] !== ')') return null;
  return { text: src.slice(i + 1, close), url, end: m + 1 };
}

function finalize(toks) {
  const out = [];
  for (const tk of toks) {
    const node = tk.t === 'delim' ? (tk.n > 0 ? { t: 'text', v: tk.ch.repeat(tk.n) } : null) : tk;
    if (!node) continue;
    const prev = out[out.length - 1];
    if (node.t === 'text' && prev && prev.t === 'text') out[out.length - 1] = { t: 'text', v: prev.v + node.v };
    else out.push(node);
  }
  return out;
}

function resolveEmphasis(toks) {
  let i = 0;
  while (i < toks.length) {
    const tk = toks[i];
    if (tk.t === 'delim' && tk.close && tk.n > 0) {
      let j = i - 1;
      for (; j >= 0; j--) {
        const o = toks[j];
        if (o.t === 'delim' && o.ch === tk.ch && o.open && o.n > 0) break;
      }
      if (j >= 0) {
        const o = toks[j];
        const use = o.n >= 2 && tk.n >= 2 ? 2 : 1;
        const node = { t: use === 2 ? 'strong' : 'em', c: finalize(toks.slice(j + 1, i)) };
        o.n -= use;
        tk.n -= use;
        toks.splice(j + 1, i - j - 1, node);
        i = j + 2;
        continue;
      }
    }
    i++;
  }
  return finalize(toks);
}

function parseInline(src, allowLinks) {
  const toks = [];
  let buf = '';
  const flush = () => { if (buf) { toks.push({ t: 'text', v: buf }); buf = ''; } };
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\' && i + 1 < src.length && ESCAPABLE.has(src[i + 1])) { buf += src[i + 1]; i += 2; continue; }
    if (c === '`') {
      let n = 1;
      while (src[i + n] === '`') n++;
      let k = i + n;
      let found = -1;
      while (k < src.length) {
        const at = src.indexOf('`', k);
        if (at < 0) break;
        let r = 1;
        while (src[at + r] === '`') r++;
        if (r === n) { found = at; break; }
        k = at + r;
      }
      if (found < 0) { buf += src.slice(i, i + n); i += n; continue; }
      let code = src.slice(i + n, found);
      if (code.length > 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim()) code = code.slice(1, -1);
      flush();
      toks.push({ t: 'code', v: code });
      i = found + n;
      continue;
    }
    if (c === '[' && allowLinks && src[i - 1] !== '!') {
      const link = readLink(src, i);
      if (link && link.text.trim()) {
        flush();
        const children = parseInline(link.text, false);
        const href = cellHref(link.url);
        if (href) toks.push({ t: 'link', href, c: children });
        else toks.push(...children);
        i = link.end;
        continue;
      }
    }
    if (c === '*' || c === '_') {
      let n = 1;
      while (src[i + n] === c) n++;
      const before = src[i - 1];
      const after = src[i + n];
      const left = !isSpace(after) && (!isPunct(after) || isSpace(before) || isPunct(before));
      const right = !isSpace(before) && (!isPunct(before) || isSpace(after) || isPunct(after));
      flush();
      toks.push({ t: 'delim', ch: c, n, open: left && (!right || isPunct(before)), close: right && (!left || isPunct(after)) });
      i += n;
      continue;
    }
    buf += c;
    i++;
  }
  flush();
  return resolveEmphasis(toks);
}

function parseCell(cell) {
  const s = String(cell == null ? '' : cell);
  if (!s) return [];
  if (s.length > MAX_PARSE || !/[\\`*_[]/.test(s)) return [{ t: 'text', v: s }];
  return parseInline(s, true);
}

function nodesHtml(nodes) {
  return nodes.map((n) => {
    switch (n.t) {
      case 'text': return escapeText(n.v);
      case 'code': return `<code>${escapeText(n.v)}</code>`;
      case 'strong': return `<strong>${nodesHtml(n.c)}</strong>`;
      case 'em': return `<em>${nodesHtml(n.c)}</em>`;
      case 'link': {
        const open = isInternal(n.href)
          ? `<a href="${escapeAttr(n.href)}">`
          : `<a href="${escapeAttr(n.href)}" target="_blank" rel="noopener noreferrer">`;
        return `${open}${nodesHtml(n.c)}</a>`;
      }
      default: return '';
    }
  }).join('');
}

/** A cell as safe inline HTML: every character is text except the subset. */
function cellInlineHtml(cell) {
  return nodesHtml(parseCell(cell));
}

function nodesPlain(nodes) {
  return nodes.map((n) => (n.t === 'text' || n.t === 'code' ? n.v : nodesPlain(n.c))).join('');
}

/** The words a reader sees: markup removed, a link is its text. */
function cellPlainText(cell) {
  return nodesPlain(parseCell(cell));
}

/** The safe link targets in a cell, in order. */
function cellLinks(cell) {
  const out = [];
  const walk = (nodes) => nodes.forEach((n) => {
    if (n.t === 'link') out.push(n.href);
    if (n.c) walk(n.c);
  });
  walk(parseCell(cell));
  return out;
}

module.exports = { parseCell, cellInlineHtml, cellPlainText, cellLinks, cellHref };
