/**
 * AI Visits: the visitor tag that GET /api/public/ai-visits/t.js serves
 * (aiv/SPEC.md section 5).
 *
 * Built once, at module load, from the readable source assets/tag.js:
 *  1. the AIV_REF placeholder becomes one regex built from the AI assistant
 *     lists in services/aiReferrers.js (the list the GA4 integration uses),
 *     so the tag's client-side prefilter and the backend's assistantFor()
 *     cannot drift apart. Hosts match exactly with an optional "www.";
 *     domains match themselves and any subdomain;
 *  2. comments, indentation and line breaks after ; { } , are removed.
 *     assets/tag.js ends every statement with a semicolon, so no line break
 *     that is removed ever ended a statement;
 *  3. optional spaces are removed (squeeze), then the result is compiled
 *     once (never run) to prove it is still valid JavaScript.
 *
 * The result is about 1.5 KB (tests keep it under 1600 bytes). Tests run the
 * served string itself in a vm sandbox (tests/aiVisitsSnippets.test.js), not
 * the readable source.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { listAssistants } = require('../aiReferrers');

const SOURCE_PATH = path.join(__dirname, 'assets', 'tag.js');
const REF_MARK = '/AIV_REF/';
// Host names only: they are pasted into a regex literal.
const HOST_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/** Unique, lower-case, well-formed host names ("www." removed). */
function cleanHosts(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const host = String(raw || '').trim().toLowerCase().replace(/^www\./, '');
    if (HOST_RE.test(host) && !out.includes(host)) out.push(host);
  }
  return out;
}

/** { hosts, domains } of every AI assistant, from services/aiReferrers. */
function assistantLists(assistants = listAssistants()) {
  return {
    hosts: cleanHosts(assistants.flatMap((a) => a.hosts || [])),
    domains: cleanHosts(assistants.flatMap((a) => a.domains || [])),
  };
}

/** The referrer-host regex literal for the tag, e.g. /^(www\.)?(claude\.ai)$|(^|\.)(perplexity\.ai)$/ */
function refRegexLiteral(lists) {
  const esc = (h) => h.replace(/\./g, '\\.');
  const hosts = cleanHosts(lists && lists.hosts);
  const domains = cleanHosts(lists && lists.domains);
  const parts = [];
  if (hosts.length) parts.push(`^(www\\.)?(${hosts.map(esc).join('|')})$`);
  if (domains.length) parts.push(`(^|\\.)(${domains.map(esc).join('|')})$`);
  // (?!) never matches: with no lists only utm_source can count a visit.
  return `/${parts.length ? parts.join('|') : '(?!)'}/`;
}

/**
 * Removes block comments, whole-line // comments, indentation, blank lines,
 * and the line break after a line that ends with ; { } or , (the next line
 * then starts a new statement or continues a list either way).
 */
function compact(source) {
  const lines = String(source)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('//'));
  let out = '';
  for (const line of lines) {
    if (out && !/[;{},]$/.test(out)) out += '\n';
    out += line;
  }
  return out;
}

const isWord = (c) => /[A-Za-z0-9_$]/.test(c || '');

/**
 * Drops the optional spaces of compact() output: a space stays only between
 * two word characters (var x, return a) or where removing it would glue two
 * operators (a - -b, a / /re/). String and regex literals are copied as they
 * are. A regex literal can only start after one of ( , = : [ ! & | ? { } ;
 * which is how assets/tag.js writes them; template literals are refused.
 */
function squeeze(code) {
  if (code.includes('`')) throw new Error('aiVisits tag source: template literals are not supported');
  let out = '';
  const last = () => out.replace(/ +$/, '').slice(-1);
  let i = 0;
  while (i < code.length) {
    const c = code[i];
    let j = i + 1;
    if (c === '"' || c === "'") {
      while (j < code.length && code[j] !== c) j += code[j] === '\\' ? 2 : 1;
      j += 1;
    } else if (c === '/' && /^[(,=:[!&|?{};]?$/.test(last())) {
      let inClass = false;
      while (j < code.length && (inClass || code[j] !== '/')) {
        if (code[j] === '\\') j += 1;
        else if (code[j] === '[') inClass = true;
        else if (code[j] === ']') inClass = false;
        j += 1;
      }
      j += 1;
      while (/[a-z]/.test(code[j] || '')) j += 1;
    } else if (c === ' ') {
      while (code[j] === ' ') j += 1;
      const prev = out.slice(-1);
      const next = code[j];
      const glue = (prev === next && (prev === '+' || prev === '-')) || (prev === '/' && (next === '/' || next === '*'));
      if ((isWord(prev) && isWord(next)) || glue) out += ' ';
      i = j;
      continue;
    }
    out += code.slice(i, j);
    i = j;
  }
  return out;
}

/** The served tag (throws when the source is broken, so /t.js answers 503 instead of bad code). */
function buildTag(source = fs.readFileSync(SOURCE_PATH, 'utf8'), lists = assistantLists()) {
  if (!source.includes(REF_MARK)) throw new Error('aiVisits tag source: AIV_REF placeholder missing');
  const code = squeeze(compact(source.replace(REF_MARK, () => refRegexLiteral(lists))));
  new vm.Script(code, { filename: 'ai-visits-tag.js' }); // syntax check only, never run here
  return code;
}

const TAG_JS = buildTag();

module.exports = { TAG_JS, buildTag, assistantLists, refRegexLiteral, compact };
