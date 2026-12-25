'use strict';

/**
 * The related terms tool (/lsi-keyword-generator): which words and phrases do
 * the pages that rank for a search have in common?
 *
 * One live results call (the engine call the content brief uses), then our own
 * page fetcher and plain counting. No model.
 */
const { engineFetch } = require('../analysisEngine');
const { readPages } = require('../publicFetch');
const { splitWords, UNSPACED } = require('../publicFetch/parsePage');
const { clientError } = require('./errors');

const TOP_PAGES = 10;
const MAX_TERMS = 60;
const MIN_PAGE_WORDS = 80;
/** The page reaches us through a proxy that gives up after 30 s. */
const TOTAL_MS = 27_000;
const SEARCH_MS = 17_000;
const MIN_READ_MS = 8000;

const STOP_WORDS = new Set((
  "a about above after again against ago all almost along already also although always am among an and another any anyone anything are aren't around as at away back be because been before being below " +
  "best better between both but by can can't cannot come comes could couldn't did didn't do does doesn't doing don't done down during each either else enough etc even ever every everyone everything few find first for from " +
  "further get gets getting give go goes going good got great had has hasn't have haven't having he her here here's hers him his how however i i'd i'll i'm i've if in instead into is isn't it it'll it's its itself just keep kind know last least less let let's like likely " +
  "little look lot lots made make makes making many may maybe me might mine more most much must my need needs never new next no nor not nothing now of off often ok on once one ones only onto or other others our ours out over own part per perhaps please put " +
  "quite rather re read really right said same say says see seem seems several shall she should shouldn't since so some someone something sometimes soon start still such sure take takes than that that's the their theirs them then there there's these they they'll they're they've thing things think this those though " +
  "three through thus to together too try two under until up upon us use used uses using usually ve very via want wants was wasn't way ways we we'll we're we've well went were weren't what what's when where whether which while who whole whom whose why will with within without won't work works would wouldn't yes yet you you'd you'll you're you've your yours yourself " +
  // The same kind of words in Japanese, Chinese and Thai. isSmall() covers those of one letter.
  "です ます した する して いる ある ない こと もの これ それ この その よう ため など から まで より ので ました でき れる られ 我们 你们 他们 可以 这个 那个 一个 什么 没有 如果 因为 所以 就是 以及 或者 然后 " +
  "ที่ และ ใน ของ เป็น ได้ ให้ จะ มี ไม่ กับ การ ความ ว่า ก็ แต่ หรือ จาก โดย นี้ นั้น แล้ว คือ ซึ่ง"
).split(' '));

/** Site furniture that survives on pages without a <main>. */
const NOISE_WORDS = new Set((
  'cookie cookies newsletter copyright facebook twitter instagram pinterest linkedin whatsapp youtube tiktok reddit login logout signup subscribe unsubscribe javascript browser menu sidebar breadcrumb breadcrumbs navigation ' +
  'homepage loading captcha www http https com html png jpg svg px'
).split(' '));
/** Cut out of the text before counting, so "privacy" and "policy" do not come back one by one. */
const NOISE_PHRASES = /(?<![\p{L}\p{N}'-])(?:privacy policy|cookie (?:policy|settings|preferences|consent)|accept (?:all )?cookies|terms (?:of|and|&) (?:service|use|conditions)|(?:all )?rights reserved|read more|learn more|sign (?:in|up)|log in|table (?:of )?contents?|skip to content|main content|share (?:this|on)|min read|minutes? read|last updated|related (?:posts?|articles?)|leave (?:a )?(?:comment|reply)|email address|add to cart|view all|show more|see all|click here|contact us|about us|follow us|affiliate links?|(?:frequently )?asked questions)(?![\p{L}\p{N}'-])/giu;
/** True for one word alone, fine inside a phrase ("free shipping"). */
const WEAK_ALONE = new Set((
  'free time day days year years month months week weeks today people person example examples step steps tip tips guide article post page pages site website online list number question questions answer answers help long short small large big high low different important easy simple quick full easily quickly simply ' +
  'include includes including offer offers learn choose add create show shows check hours hour minutes minute author share email click search home blog content information details review reviews comment comments reply january february march april may june july august september october november december'
).split(' '));

/** The only small words a phrase may have in the middle: "ratio of coffee", not "follow a plan". */
const LINKERS = new Set(['of', 'for', 'to', 'in', 'and', 'with', 'per', 'on', 'by', 'vs']);

const tokenize = (s) => splitWords(s.toLowerCase().replace(/[\u2018\u2019]/g, "'"));

/**
 * Too little to be a term alone. In scripts without spaces one letter can only
 * be a small word ("of", "is"), and two letters are often a whole word.
 */
const isShort = (w) => w.length < (UNSPACED.test(w) ? 2 : 3);
const isSmall = (w) => STOP_WORDS.has(w) || (w.length === 1 && UNSPACED.test(w));
/** "cold brew", but no space between two Japanese, Chinese or Thai words. */
const written = (phrase) => phrase.split(' ').reduce((a, b) => (UNSPACED.test(a.slice(-1)) && UNSPACED.test(b[0]) ? a + b : `${a} ${b}`));

const singular = (w) => (w.length > 3 && /[^su]s$/.test(w) ? (/[^aeiou]ies$/.test(w) ? `${w.slice(0, -3)}y` : w.slice(0, -1)) : w);

/** One key for "coffee bean" and "coffee beans". */
const keyOf = (words) => words.map(singular).join(' ');

/** The searched phrase counts as one word, so "cold brew ratio" is found and "brew ratio" is not. */
function joinKeyword(words, keyword) {
  if (keyword.length < 2) return words;
  const want = keyOf(keyword);
  const out = [];
  for (let i = 0; i < words.length; i += 1) {
    const slice = words.slice(i, i + keyword.length);
    if (slice.length === keyword.length && slice[0] === keyword[0] && keyOf(slice) === want) {
      out.push(slice.join(' '));
      i += keyword.length - 1;
    } else {
      out.push(words[i]);
    }
  }
  return out;
}

/** Phrases of 1 to 3 words on one page: key -> { count, forms }. A phrase never crosses punctuation or a line. */
function phrasesOf(text, keyword = '') {
  const searched = tokenize(keyword);
  const about = String(keyword || '').search(NOISE_PHRASES) >= 0; // somebody researches "privacy policy"
  const readable = about ? String(text || '') : String(text || '').replace(NOISE_PHRASES, '\n');
  const out = new Map();
  for (const chunk of readable.split(/[\n.,;:!?()[\]{}"\u201C\u201D|/\\\u2022\u2013\u2014]+(?=\s|$)|[\u3001\u3002\u300a-\u3011\u30fb\uff01\uff08\uff09\uff0c\uff0e\uff1a\uff1b\uff1f]+|\n+|\s[-\u2013\u2014|/]\s/)) {
    const w = joinKeyword(tokenize(chunk || '').map((t) => t.replace(/'s$/, '')), searched);
    for (let i = 0; i < w.length; i += 1) {
      for (let n = 1; n <= 3 && i + n <= w.length; n += 1) {
        const words = w.slice(i, i + n);
        const last = words[n - 1];
        if (NOISE_WORDS.has(last)) break;
        if (isSmall(words[0])) break;
        if (isSmall(last) || /^[\d.,+#-]+$/.test(last) || /^[\d.,+#-]+$/.test(words[0])) continue;
        if (n === 1 && (isShort(last) || WEAK_ALONE.has(last))) continue;
        if (n > 1 && words.every((x) => WEAK_ALONE.has(x))) continue;
        if (n === 3 && STOP_WORDS.has(words[1]) && !LINKERS.has(words[1])) continue;
        const phrase = words.join(' ');
        if (new Set(words).size < n) continue;
        const key = keyOf(words);
        const e = out.get(key) || { count: 0, words: n, forms: new Map() };
        e.count += 1;
        e.forms.set(phrase, (e.forms.get(phrase) || 0) + 1);
        out.set(key, e);
      }
    }
  }
  return out;
}

/** "clear process beats" and "process beats talent": two cuts of one sentence. */
function overlaps(a, b) {
  const pairs = (s) => { const w = s.split(' '); return w.slice(1).map((x, i) => `${w[i]} ${x}`); };
  const mine = new Set(pairs(a));
  return pairs(b).some((p) => mine.has(p));
}

const inside = (small, big) => ` ${big} `.includes(` ${small} `);

/**
 * @param {string[]} texts readable text of the pages that opened
 * @param {string} keyword
 * @returns {{ term: string, pages: number, uses: number }[]} best first
 */
function commonTerms(texts, keyword) {
  const all = new Map();
  for (const text of texts) {
    for (const [key, p] of phrasesOf(text, keyword)) {
      const e = all.get(key) || { key, words: p.words, pages: 0, uses: 0, weight: 0, forms: new Map() };
      e.pages += 1;
      e.uses += p.count;
      e.weight += Math.min(p.count, 15); // one page that repeats itself must not win
      for (const [f, n] of p.forms) e.forms.set(f, (e.forms.get(f) || 0) + n);
      all.set(key, e);
    }
  }
  const needed = texts.length >= 5 ? 3 : 2;
  const keywordKey = keyOf(tokenize(keyword).length ? tokenize(keyword) : ['']);
  const score = (e) => (e.pages / texts.length) * Math.log2(1 + e.weight) * (1 + 0.35 * (e.words - 1));
  const shared = [...all.values()]
    .filter((e) => e.pages >= needed && !inside(e.key, keywordKey))
    .sort((a, b) => score(b) - score(a))
    .slice(0, 600);
  // "brewing" and "brewing time" on the same pages: the longer one says more.
  const whole = shared.filter((e) => !shared.some((o) => o.words > e.words && o.pages === e.pages && inside(e.key, o.key)));
  const kept = [];
  for (const e of whole) {
    if (kept.length >= MAX_TERMS) break;
    if (!kept.some((k) => k.pages === e.pages && k.uses === e.uses && overlaps(k.key, e.key))) kept.push(e);
  }
  return kept.map((e) => ({ term: written([...e.forms].sort((a, b) => b[1] - a[1])[0][0]), pages: e.pages, uses: e.uses }));
}

const text = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const uniqueTexts = (list, pick, max) => {
  const seen = new Map();
  for (const x of Array.isArray(list) ? list : []) {
    const t = text(typeof x === 'string' ? x : pick(x || {}), 200);
    if (t && !seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t);
  }
  return [...seen.values()].slice(0, max);
};

/**
 * @param {{ keyword: string }} input
 * @param {{ onSearchPaid?: () => void }} [hooks] onSearchPaid runs once the results call has been billed
 * @returns {Promise<{ result: object, complete: boolean }>} complete: enough pages opened to be worth caching
 */
async function relatedTerms({ keyword }, { onSearchPaid = () => {} } = {}) {
  const startedAt = Date.now();
  let discover;
  try {
    const res = await engineFetch('/api/discover', { body: { keywords: [keyword] }, timeoutMs: SEARCH_MS });
    if (!res.ok) throw new Error(`status ${res.status}`);
    onSearchPaid();
    discover = await res.json();
  } catch (err) {
    console.warn(`[public-tools] related-terms search failed: ${err.message}`);
    throw clientError(503, 'Live search results are unavailable right now. Try again in a minute.');
  }
  const candidates = (Array.isArray(discover.candidates) ? discover.candidates : []).filter((c) => c && typeof c.url === 'string' && c.url).slice(0, TOP_PAGES);
  const deadlineMs = Math.max(MIN_READ_MS, TOTAL_MS - (Date.now() - startedAt));
  const { results } = candidates.length
    ? await readPages(candidates.map((c) => c.url), { want: ['text'], obeyRobots: true, deadlineMs })
    : { results: [] };
  const usable = results.map((p) => !p.error && !p.blocked && p.status === 200 && p.wordCount >= MIN_PAGE_WORDS);
  const texts = results.filter((p, i) => usable[i]).map((p) => p.text);
  return {
    result: {
      keyword,
      pages: candidates.map((c, i) => ({ position: Number(c.position) || i + 1, title: text(c.title, 200), url: c.url, ok: usable[i] })),
      terms: texts.length >= 2 ? commonTerms(texts, keyword) : [],
      questions: uniqueTexts(discover.people_also_ask, (q) => q.question || q.query, 10),
      related: uniqueTexts(discover.related_searches, (r) => r.query, 10),
    },
    complete: texts.length >= 4,
    usable: texts.length >= 2,
  };
}

module.exports = { relatedTerms, commonTerms, phrasesOf, keyOf };
