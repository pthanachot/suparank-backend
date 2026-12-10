/**
 * Remove the logo image and the support line from an email template when a
 * custom brand has no logo or no support address (D6/D7/EML-11).
 *
 * R4-1: these used to be regexes like
 *   /<p\b[^>]*>(?:(?!<\/p>)[\s\S])*?\{\{supportEmail\}\}…<\/p>/gi
 * which retry from every '<p' (or '<img', '<td') and scan to the end of the
 * string each time. Tenant HTML can be 50,000 characters, so a draft of
 * '<p' x 16,600 blocked the event loop for about half a second per preview
 * or send. The scanners below give the SAME result in linear time: every
 * lookup ("next '>' at or after i") is a precomputed table.
 *
 * Matching rules (identical to the old regexes, ASCII case-insensitive):
 *   stripSupportLines: '<p' + a non-word character, the tag runs to the first
 *     '>', and the paragraph content up to the next '</p>' contains
 *     {{supportEmail}}. The whole '<p…>…</p>' is removed.
 *   stripLogoImage: first a '<td…>' cell that holds only (whitespace and) an
 *     '<img…>' whose tag contains {{logoUrl}}, then any remaining '<img…>'
 *     tag that contains {{logoUrl}}.
 */

const SUPPORT = '{{supportemail}}';
const LOGO = '{{logourl}}';

// ASCII-only lowercase keeps every index aligned with the original string
// (String#toLowerCase can change the length of some non-ASCII characters).
const asciiLower = (s) => s.replace(/[A-Z]+/g, (m) => m.toLowerCase());

const isWordChar = (c) =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;

/** next[i] = start of the first occurrence of needle at or after i, else -1. */
function nextTable(hay, needle) {
  const n = hay.length;
  const next = new Int32Array(n + 1).fill(-1);
  let at = hay.indexOf(needle, 0);
  for (let i = 0; i <= n; i++) {
    if (at !== -1 && at < i) at = hay.indexOf(needle, i);
    next[i] = at;
  }
  return next;
}

// The characters JavaScript's \s matches.
function isWs(c) {
  if (c <= 32) return c === 32 || (c >= 9 && c <= 13);
  if (c < 160) return false;
  return (
    c === 160 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 ||
    c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff
  );
}

/** nonWs[i] = first index at or after i that is not whitespace (\s), else n. */
function nonWsTable(hay) {
  const n = hay.length;
  const out = new Int32Array(n + 1);
  out[n] = n;
  for (let i = n - 1; i >= 0; i--) out[i] = isWs(hay.charCodeAt(i)) ? out[i + 1] : i;
  return out;
}

const at = (table, i) => (i < table.length ? table[i] : -1);

/** Start indexes of '<name' followed by a non-word character, in order. */
function tagStarts(lower, name) {
  const out = [];
  const open = `<${name}`;
  let i = lower.indexOf(open, 0);
  while (i !== -1) {
    const after = i + open.length;
    if (after < lower.length && !isWordChar(lower.charCodeAt(after))) out.push(i);
    i = lower.indexOf(open, i + 1);
  }
  return out;
}

/** Remove [start, end) ranges (sorted, non-overlapping) from s. */
function cut(s, ranges) {
  if (ranges.length === 0) return s;
  let out = '';
  let last = 0;
  for (const [start, end] of ranges) {
    out += s.slice(last, start);
    last = end;
  }
  return out + s.slice(last);
}

/** D6: no support address means no "contact support" line at all. */
function stripSupportLines(html) {
  const src = String(html);
  const lower = asciiLower(src);
  if (!lower.includes(SUPPORT)) return src;
  const gt = nextTable(lower, '>');
  const close = nextTable(lower, '</p>');
  const ph = nextTable(lower, SUPPORT);
  const ranges = [];
  let resume = 0;
  for (const open of tagStarts(lower, 'p')) {
    if (open < resume) continue;
    const end = at(gt, open + 2);
    if (end === -1) break;
    const c = at(close, end + 1);
    if (c === -1) break;
    const p = at(ph, end + 1);
    if (p !== -1 && p + SUPPORT.length <= c) {
      ranges.push([open, c + 4]);
      resume = c + 4;
    }
  }
  return cut(src, ranges);
}

function _stripLogoCells(src) {
  const lower = asciiLower(src);
  const gt = nextTable(lower, '>');
  const ph = nextTable(lower, LOGO);
  const ws = nonWsTable(lower);
  const ranges = [];
  let resume = 0;
  for (const open of tagStarts(lower, 'td')) {
    if (open < resume) continue;
    const tdEnd = at(gt, open + 3);
    if (tdEnd === -1) break;
    const img = ws[tdEnd + 1];
    if (!lower.startsWith('<img', img) || img + 4 >= lower.length || isWordChar(lower.charCodeAt(img + 4))) continue;
    const imgEnd = at(gt, img + 4);
    if (imgEnd === -1) continue;
    const p = at(ph, img + 4);
    if (p === -1 || p + LOGO.length > imgEnd) continue;
    const closeAt = ws[imgEnd + 1];
    if (!lower.startsWith('</td>', closeAt)) continue;
    ranges.push([open, closeAt + 5]);
    resume = closeAt + 5;
  }
  return cut(src, ranges);
}

function _stripLogoImgs(src) {
  const lower = asciiLower(src);
  const gt = nextTable(lower, '>');
  const ph = nextTable(lower, LOGO);
  const ranges = [];
  let resume = 0;
  for (const open of tagStarts(lower, 'img')) {
    if (open < resume) continue;
    const end = at(gt, open + 4);
    if (end === -1) break;
    const p = at(ph, open + 4);
    if (p !== -1 && p + LOGO.length <= end) {
      ranges.push([open, end + 1]);
      resume = end + 1;
    }
  }
  return cut(src, ranges);
}

/** Text header (D6/D7/EML-11): remove the logo image cell when there is no logo. */
function stripLogoImage(html) {
  const src = String(html);
  if (!asciiLower(src).includes(LOGO)) return src;
  return _stripLogoImgs(_stripLogoCells(src));
}

/**
 * The HTML without its comments, for "is this placeholder really in the
 * email" checks (R4-4): a {{acceptUrl}} inside <!-- --> is never rendered.
 * Linear. A comment ends at the first '-->' after '<!' plus two characters,
 * so '<!-->' and '<!--->' are empty comments, as in browsers. An unclosed
 * comment runs to the end. Outlook conditional comments count as comments
 * too: their content only renders in Outlook.
 */
function stripHtmlComments(html) {
  const src = String(html ?? '');
  let out = '';
  let last = 0;
  let i = src.indexOf('<!--', 0);
  while (i !== -1) {
    out += src.slice(last, i);
    const end = src.indexOf('-->', i + 2);
    if (end === -1) return out;
    last = end + 3;
    i = src.indexOf('<!--', last);
  }
  return out + src.slice(last);
}

module.exports = { stripSupportLines, stripLogoImage, stripHtmlComments };
