'use strict';

/**
 * AI Tracker bug report v3 (M1, and M2's escaped source titles): what the
 * ChatGPT and Gemini APPS (DataForSEO LLM Scraper, result.source 'app') add
 * around an answer that is not the answer.
 *
 * The vendor documents only answer items for these apps (chat_gpt_text /
 * _table / _navigation_list / _images / _local_businesses / _products / _ad,
 * gemini_text / _table / _images; docs read 2026-12-19). The app's buttons,
 * forms and follow-up suggestions are not documented item types: they arrive
 * inside the result-level `markdown` (which is what the tracker stores), so
 * they are removed from the TEXT here, at parse time (llmScraper,
 * buildScraperAnswer) and at read time (aiTrackerAnswerRepair) for stored
 * scans. Every helper is pure and idempotent.
 *
 *  - stripSuggestionBlock: the trailing block of follow-up suggestion buttons
 *    ("Compare HubSpot vs. Pipedrive vs. Salesforce -> <the full prompt>").
 *  - stripQuestionnaires: ChatGPT's in-app form, ticked and unticked options
 *    ("[x] 5–15 sales reps"), the question line before an option group and
 *    the button line after the form ("Find the best CRM for my team").
 *  - isProductCardSource / filterCardSources: product-card links ("Website
 *    and plans" · hubspot.com) that the answer text does not link.
 *  - unescapeMarkdown: "https\://acequiz.ai" -> "https://acequiz.ai".
 *  - repairAppResult: a stored app result read clean, with the mentions that
 *    only the removed text made dropped (rank, place, score recomputed).
 */

// Lazy: the scan engine requires modules that require this one.
function engine() {
  return require('./aiTrackerScanEngine');
}

const APP_ENGINES = new Set(['chatgpt', 'gemini']);

/** True for a stored or new result that came from the ChatGPT / Gemini app. */
function isAppResult(pl) {
  return !!pl && typeof pl === 'object' && APP_ENGINES.has(pl.platformId) && pl.source === 'app';
}

// ─── Markdown escapes ──────────────────────────────────────────────────────

/** "https\://acequiz.ai" -> "https://acequiz.ai" (\: \. \- \_ \* \[ \] \( \) \# \! and \\). */
function unescapeMarkdown(s) {
  if (typeof s !== 'string' || !s.includes('\\')) return s;
  // Review (v3 lane B): a backslash before a letter is a path or a pattern
  // ("C:\Users\.config", "\d+\.\d+"), not markdown escaping: left as is.
  if (/\\[A-Za-z]/.test(s)) return s;
  return s.replace(/\\([:.\-_*[\]()#!\\])/g, '$1');
}

// ─── Trailing suggestion buttons ───────────────────────────────────────────

const ARROW = /(?:->|→|➜|➔)/;
// A list marker or an escaped one ("1\."), before a line's text.
const LIST_MARKER = /^\s*(?:[-*+•]|\\-|\d{1,2}\\?[.)])\s+/;
// A suggestion button asks for something: it starts with a request verb or a
// question word (English, and the Thai ones the Thai prompts show).
const REQUEST_START_EN = /^(?:compare|find|show|help|explore|create|build|make|get|see|tell|give|list|draft|write|plan|generate|summari[sz]e|explain|recommend|suggest|learn|try|check|discover|ask|search|look|research|review|rank|pick|choose|estimate|calculate|break|turn|set\s+up|map|outline|prepare|design|start|walk|dig|go|quiz|test|practice|study|what|how|which|why|who|when|where|is|are|can|should|do|does|would|could|will)\b/i;
// Thai has no word boundaries: only verbs that are not the start of a common
// longer word ("หา" would match "หาก", "if").
const REQUEST_START_TH = /^(?:เปรียบเทียบ|ค้นหา|แนะนำ|ช่วย|สร้าง|แสดง|บอก|อธิบาย|สรุป|วางแผน|เขียน|เลือก)/u;

// Review (v3 lane B): a button whose prompt goes on after the arrow starts
// with one of these verbs. Not "go", "start", "try", "pick", "choose" or a
// question word: real answer lines start with them ("Go to Settings →
// Billing", "Choose HubSpot → if you need marketing tools").
const BUTTON_VERB_EN = /^(?:compare|find|show|explore|create|build|make|generate|draft|write|summari[sz]e|explain|list|recommend|suggest|give|tell|help|plan|outline|research|review|rank|estimate|calculate|prepare|design|analy[sz]e)\b/i;
const ARROW_ALL = /(?:->|→|➜|➔)/g;
const firstWord = (s) => String(s || '').replace(/^[*_`"'“‘\s]+/, '').split(/\s+/)[0].replace(/[*_`"'”’?!.,:;]+$/, '').toLowerCase();

/**
 * One suggestion-button line: an optional list marker, a short request (at
 * most 120 chars, no sentence-final period, no link, not a table row), ONE
 * arrow (a path such as "Settings → Billing → Plan" has more), then either
 * nothing (or "..."), or the rest of the suggested prompt. A prompt that goes
 * on is a suggestion only when it reads like one (review, v3 lane B):
 *  - the head starts with a button verb ("Compare ...", "Find ...") and the
 *    prompt is a new request of 3+ words: not lower case ("→ if you need
 *    ..."), not a sentence ending with a period; or
 *  - the prompt repeats the head's first word ("Which CRM ...? → Which CRM
 *    ...", "เปรียบเทียบ ... → เปรียบเทียบ ...") after a request word.
 * So "- Budget → Zoho", "Best overall → HubSpot", "Choose HubSpot → if you
 * need marketing", "แนะนำ → Quizlet สำหรับนักเรียน" and "Bottom line: start
 * with Pipedrive -> upgrade" stay.
 */
function suggestionKind(line) {
  if (typeof line !== 'string' || !ARROW.test(line)) return 0;
  if (/\]\(https?:|https?:\/\/|\|/.test(line)) return 0;
  const body = line.replace(LIST_MARKER, '').trim();
  const at = body.search(ARROW);
  if (at < 0) return 0;
  const head = body.slice(0, at).replace(/^[*_`\s]+|[*_`\s]+$/g, '').trim();
  const tail = body.slice(at).replace(/^(?:->|→|➜|➔)/, '').replace(/^[*_`\s]+|[*_`\s]+$/g, '').trim();
  if (head.length < 2 || head.length > 120) return 0;
  if (/[.;:,]$/.test(head)) return 0;
  if ((body.match(ARROW_ALL) || []).length > 1) return 0;
  // 2: a bare button ("Compare ... →", "Compare ... → ..."); 1: one whose prompt goes on.
  if (!tail || /^(?:\.{2,}|…)$/.test(tail)) return 2;
  const ended = /\.$/.test(tail) && !/(?:\.{2,}|…)$/.test(tail);
  if (BUTTON_VERB_EN.test(head) && !/^\p{Ll}/u.test(tail) && !ended && tail.split(/\s+/).length >= 3) return 1;
  const fw = firstWord(head);
  return fw && fw === firstWord(tail) && (REQUEST_START_EN.test(head) || REQUEST_START_TH.test(head)) ? 1 : 0;
}

function isSuggestionLine(line) {
  return suggestionKind(line) > 0;
}

const isListLine = (l) => LIST_MARKER.test(l);
// "...text\n\n---" -> "...text" (a rule left at the end once the UI is gone).
const withoutTrailingRule = (s) => s.trimEnd().replace(/(?:\n\s*(?:-{3,}|\*{3,}|_{3,})\s*)+$/, '').trimEnd();

/**
 * The trailing block of suggestion lines an app answer ends with (blank lines
 * between them allowed), removed. An appended "Sources:" line is kept. An
 * arrow anywhere else (a real answer line in the middle) stays, a block that
 * continues a list the answer started stays, and the whole answer is never
 * removed.
 */
function stripSuggestionBlock(text) {
  if (typeof text !== 'string' || !ARROW.test(text)) return text;
  const lines = text.split('\n');
  let end = lines.length;
  while (end > 0 && !lines[end - 1].trim()) end--;
  let sources = null;
  if (end > 0 && /^Sources: /.test(lines[end - 1])) {
    sources = lines[end - 1];
    end--;
    while (end > 0 && !lines[end - 1].trim()) end--;
  }
  let cut = end;
  let removed = 0;
  let goesOn = false;
  for (let i = end - 1; i >= 0; i--) {
    const l = lines[i];
    if (!l.trim()) { cut = i; continue; }
    const kind = suggestionKind(l);
    if (!kind) break;
    if (kind === 1) goesOn = true;
    cut = i;
    removed++;
  }
  if (removed === 0) return text;
  // Lines the answer attaches to its own text right above (no blank line):
  // a list it started, an intro ending with ":" ("Next steps:") or a heading.
  // Answer text, kept ("Quick picks:\n- Budget → Zoho").
  const above = cut > 0 ? lines[cut - 1] : '';
  const attached = !!lines[cut] && !!lines[cut].trim() && !!above.trim();
  if (attached && (isListLine(above) || /:\s*(?:\*\*)?\s*$/.test(above) || /^\s*#{1,6}\s/.test(above))) return text;
  // Review (v3 lane B): an intro ("**Next steps:**") or a heading ("###
  // Next steps") one blank line above introduces the answer's own list
  // (lines whose text goes on after the arrow; bare buttons still go).
  let first = goesOn ? cut : end;
  while (first < end && !lines[first].trim()) first++;
  let near = first - 1;
  while (near >= 0 && !lines[near].trim()) near--;
  if (near >= 0 && near < first - 1 && first - near <= 3 && (/:\s*(?:\*\*|__)?\s*$/.test(lines[near]) || /^\s*#{1,6}\s/.test(lines[near]))) return text;
  // A horizontal rule the app put before its buttons goes with them.
  const body = withoutTrailingRule(lines.slice(0, cut).join('\n'));
  if (!/[\p{L}\p{N}]/u.test(body)) return text;
  return sources ? `${body}\n\n${sources}` : body;
}

// ─── ChatGPT questionnaire ─────────────────────────────────────────────────

// "[x] 5–15 sales reps", "- [ ] Google Workspace", "\[x\] Engineering".
// Not "[1] note" or "[x](url)". Emoji ticks ("✅ Visual pipeline") are how
// answers write pros lists, never a form: not matched.
const TASK_LINE = /^\s*(?:(?:[-*+•]|\\-)\s+)?\\?\[\s*([xX✓✔]?)\s*\\?\]\s+(\S.*)$/u;

function taskOf(line) {
  const m = typeof line === 'string' ? line.match(TASK_LINE) : null;
  if (!m) return null;
  const label = m[2].trim();
  if (label.length > 120 || /\]\(https?:|https?:\/\//.test(label)) return null;
  return { ticked: !!(m[1] && m[1].trim() !== '') };
}

const plainOf = (l) => String(l || '').replace(LIST_MARKER, '').replace(/^#{1,6}\s+/, '').replace(/^[*_`\s]+|[*_`\s]+$/g, '').trim();

/** A short question or label line before an option group ("How big is your sales team?"). */
function isLabelLine(line) {
  if (!line || !line.trim() || taskOf(line)) return false;
  if (/\]\(https?:|https?:\/\/|\|/.test(line)) return false;
  const t = plainOf(line);
  return t.length >= 2 && t.length <= 120 && /[\p{L}\p{N}]/u.test(t) && !/[.!;]$/.test(t);
}

// A form question ("How big is your sales team?", "**ธุรกิจของคุณเป็นแบบไหน?**").
const QUESTION_END = /\?\s*(?:\*\*|__)?\s*$/;
// A numbered quiz question ("Practice question 1: What is 2+2?", "Q2.") is the
// answer's own content; any other question over ticked options is a form's.
const isQuizQuestion = (l) => QUESTION_END.test(String(l || '')) && /\b(?:question|quiz|q)\s*#?\d+\b|^\s*(?:\*\*)?q\d+[.:)]/i.test(String(l || ''));
const isFormQuestion = (l) => QUESTION_END.test(String(l || '')) && !isQuizQuestion(l);
// A button the user presses speaks in their voice or is a form control.
const USER_VOICE = /(?:^|\s)(?:my|me|mine|our|us|I)(?:\s|$)|^(?:submit|continue|skip|done|next|send|confirm|apply|save|get\s+results|show\s+results)$/i;

/** A short button line after the form ("Find the best CRM for my team"). */
function isButtonLine(line) {
  if (!line || !line.trim() || taskOf(line)) return false;
  if (/\]\(https?:|https?:\/\/|\|/.test(line) || LIST_MARKER.test(line) || /^\s*#/.test(line)) return false;
  const t = plainOf(line);
  return t.length >= 2 && t.length <= 80 && /[\p{L}\p{N}]/u.test(t) && !/[.!?:;,]$/.test(t);
}

/**
 * ChatGPT's in-app questionnaire removed: every block of task-list lines with
 * at least one TICKED option (the app pre-selects answers; a real checklist
 * in an answer is unticked), the label lines between its option groups, the
 * one question line right before it and the one button line right after it
 * (when a blank line or the end follows the button). Never the whole answer.
 * A block the answer introduces (a line ending with ":", a heading, a
 * numbered quiz question) stays unless a question in it asks the user or a
 * button in the user's voice follows it.
 */
function stripQuestionnaires(text) {
  if (typeof text !== 'string' || !/\[\s*[xX✓✔]\s*\\?\]/u.test(text)) return text;
  const lines = text.split('\n');
  const blank = (i) => !lines[i].trim();
  const drop = new Set();
  let i = 0;
  while (i < lines.length) {
    if (!taskOf(lines[i])) { i++; continue; }
    let start = i;
    let end = i;
    let ticked = 0;
    let asks = false;
    let j = i;
    while (j < lines.length) {
      const t = taskOf(lines[j]);
      if (t) { if (t.ticked) ticked++; end = j; j++; continue; }
      if (blank(j)) { j++; continue; }
      if (isLabelLine(lines[j])) {
        let k = j + 1;
        while (k < lines.length && blank(k)) k++;
        if (k < lines.length && taskOf(lines[k])) { if (isFormQuestion(lines[j])) asks = true; j = k; continue; }
      }
      break;
    }
    if (ticked > 0) {
      let q = start - 1;
      while (q >= 0 && blank(q) && q >= start - 2) q--;
      const qLine = q >= 0 && q >= start - 2 ? lines[q] : '';
      let b = end + 1;
      while (b < lines.length && blank(b) && b <= end + 2) b++;
      const button = b < lines.length && b <= end + 2 && isButtonLine(lines[b]) && (b + 1 >= lines.length || blank(b + 1));
      // Review (v3 lane B): a checklist the answer introduces ("Migration
      // checklist:", "### Before you switch") is answer text, ticked or not,
      // unless a question sits in it or a button in the user's voice ("Find
      // the best CRM for my team") follows it.
      // A numbered quiz question ("Practice question 1: What is 2+2?")
      // introduces the answer's own content.
      const introduced = !!qLine.trim() && (/:\s*(?:\*\*|__)?\s*$/.test(qLine) || /^\s*#{1,6}\s/.test(qLine) || isQuizQuestion(qLine));
      if (isFormQuestion(qLine)) asks = true;
      if (introduced && !asks && !(button && USER_VOICE.test(plainOf(lines[b])))) {
        i = j > i ? j : i + 1;
        continue;
      }
      if (qLine && isLabelLine(qLine)) start = q;
      if (button) end = b;
      for (let k = start; k <= end; k++) drop.add(k);
    }
    i = end + 1 > j ? end + 1 : j;
  }
  if (drop.size === 0) return text;
  const out = withoutTrailingRule(lines.filter((_, k) => !drop.has(k)).join('\n').replace(/\n{3,}/g, '\n\n').trim());
  return /[\p{L}\p{N}]/u.test(out.replace(/(^|\n)Sources: [^\n]*/g, '')) ? out : text;
}

/** The app's text clean-up: questionnaire, then the trailing suggestion block. */
function cleanAppAnswerText(text) {
  if (typeof text !== 'string' || !text) return text;
  return stripSuggestionBlock(stripQuestionnaires(text));
}

// ─── Product-card sources ──────────────────────────────────────────────────

// A card's link label, not a page title: "Website and plans", "Official
// website", "Visit website", "Learn more". Review (v3 lane B): not a bare
// "Pricing", "Plans & pricing", "Home page" or "Get started": real pages
// carry those titles.
const CARD_TITLE = /^(?:(?:official\s+)?web\s*site(?:\s*(?:,|&|\+|and)\s*(?:plans?|pricing|prices?|reviews?|features?|apps?|downloads?|demo|support|sign[\s-]?up|log[\s-]?in))*|visit\s+(?:the\s+)?(?:official\s+)?(?:web\s*site|site|store)|learn\s+more|shop\s+now|buy\s+now|see\s+(?:plans|pricing|prices)|start\s+(?:a\s+|your\s+)?free\s+trial|try\s+(?:it\s+)?(?:for\s+)?free)$/i;

function isCardTitle(title) {
  const t = unescapeMarkdown(typeof title === 'string' ? title : '').replace(/\s+/g, ' ').trim();
  return !!t && t.length <= 40 && CARD_TITLE.test(t);
}

/**
 * Review (v3 lane B, contract 2): the user's own sites, from the arguments or
 * the monitor's brand profile in scope (aiTrackerBrandProfile). A card that
 * points there is never dropped: it never costs the user a citation.
 */
function ownSitesOf(domain = null, ownDomains = []) {
  const out = [domain, ...(Array.isArray(ownDomains) ? ownDomains : [])].filter((d) => typeof d === 'string' && d.trim());
  try {
    const p = require('./aiTrackerBrandProfile').activeProfile();
    if (p && p.mainDomain) out.push(p.mainDomain, ...(Array.isArray(p.ownDomains) ? p.ownDomains : []));
  } catch { /* no profile */ }
  return [...new Set(out.map((d) => d.trim().toLowerCase()))];
}

function onOwnSite(url, sites) {
  if (!Array.isArray(sites) || sites.length === 0 || typeof url !== 'string') return false;
  let host = '';
  try { host = new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return false; }
  return sites.some((d) => {
    const s = d.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '');
    return !!s && (host === s || host.endsWith(`.${s}`));
  });
}

function normalizeUrl(u) {
  const eng = engine();
  try { return eng.normalizeCitationUrl(String(u).trim()); } catch { return String(u || '').trim(); }
}

/**
 * The (normalised) URLs the answer text itself links: markdown links and bare
 * URLs, NOT the appended "Sources:" line (that line lists the sources).
 */
function linkedUrls(text) {
  const out = new Set();
  if (typeof text !== 'string' || !text) return out;
  const body = text.split('\n').filter((l) => !/^Sources: /.test(l)).join('\n');
  const re = /\]\((https?:\/\/[^)\s]+)\)|(?:^|[^(\w/])(https?:\/\/[^\s)\]]+)/g;
  let m;
  while ((m = re.exec(body)) !== null) {
    const u = (m[1] || m[2] || '').replace(/[.,;:!?]+$/, '');
    if (u) out.add(normalizeUrl(u));
  }
  return out;
}

/**
 * Is this source a product card (a link label such as "Website and plans")
 * whose URL the answer text does not link? A card the text links is a real
 * citation and stays.
 */
function isProductCardSource(source, linked, ownSites = null) {
  if (!source || typeof source !== 'object' || !isCardTitle(source.title)) return false;
  const url = typeof source.url === 'string' ? source.url : '';
  if (!url) return false;
  if (onOwnSite(url, Array.isArray(ownSites) ? ownSites : ownSitesOf())) return false;
  return !(linked instanceof Set && linked.has(normalizeUrl(url)));
}

/** Sources without the product cards (see isProductCardSource). Same array when none. */
function filterCardSources(sources, text, ownSites = null) {
  if (!Array.isArray(sources) || !sources.some((s) => s && isCardTitle(s.title))) return sources;
  const linked = linkedUrls(text);
  const sites = Array.isArray(ownSites) ? ownSites : ownSitesOf();
  const out = sources.filter((s) => !isProductCardSource(s, linked, sites));
  return out.length === sources.length ? sources : out;
}

// ─── Stored results (read time) ────────────────────────────────────────────

// The own brand is one entry whatever its spelling (rankByAnswerText may
// write it as the text does); a competitor is its stored name.
const entryKey = (b) => (b && b.isTargetBrand ? '\u0001target' : `\u0000${b && b.brandName}`);

/**
 * Mentions that only the removed app text made (a brand named only in a
 * suggestion button or a questionnaire option) dropped from a stored result:
 * an entry the stored text names (rankByAnswerText's rules) and the cleaned
 * text does not is removed. The own brand removed this way leaves the answer
 * "not mentioned" (no rank, no place, no score position, no sentiment); kept,
 * the list is put in the order the cleaned text names the brands, its place,
 * list length and score position are recomputed and its mention count loses
 * the mentions only the removed text made. `brandAliases` (contract 5) are
 * own-brand spellings. Stored entries are never mutated (copies). Returns
 * true when something changed.
 */
function dropMentionsOfRemovedText(pl, beforeText, afterText, { brandAliases = [] } = {}) {
  const list = pl && Array.isArray(pl.brandRanking) ? pl.brandRanking.filter((b) => b && typeof b.brandName === 'string') : null;
  if (!list || list.length === 0 || beforeText === afterText) return false;
  if (typeof beforeText !== 'string' || typeof afterText !== 'string') return false;
  const eng = engine();
  const target = list.find((b) => b.isTargetBrand);
  const targetName = target ? target.brandName : null;
  // Review (v3 lane B): the brand's other names (contract 5) are its
  // spellings too, so a brand named by an alias in the answer is not "gone".
  const aliases = (Array.isArray(brandAliases) ? brandAliases : [])
    .filter((a) => typeof a === 'string' && a.trim().length >= 3)
    .map((a) => ({ brandName: a.trim(), isTargetBrand: true, mentionCount: 1 }));
  const probe = target ? [...list, ...aliases] : list;
  let beforeRanked;
  let afterRanked;
  try {
    beforeRanked = eng.rankByAnswerText(probe, beforeText, targetName);
    afterRanked = eng.rankByAnswerText(probe, afterText, targetName);
  } catch {
    return false;
  }
  const before = new Set(beforeRanked.map(entryKey));
  const after = new Set(afterRanked.map(entryKey));
  const gone = (b) => before.has(entryKey(b)) && !after.has(entryKey(b));
  // Review (v3 lane B): the kept entries in the order the CLEANED text names
  // them (a questionnaire above the answer named some first), also when no
  // entry is gone; an entry neither text places stays right behind the one
  // it followed. Stored entries are never mutated (they can be shared):
  // changed ones are copies.
  const placeOf = new Map(afterRanked.map((e, i) => [entryKey(e), i]));
  let lastPlace = -1;
  const kept = list.filter((b) => !gone(b))
    .map((b, i) => {
      const p = placeOf.has(entryKey(b)) ? placeOf.get(entryKey(b)) : lastPlace;
      lastPlace = p;
      return { b, p, i };
    })
    .sort((x, y) => (x.p - y.p) || (x.i - y.i))
    .map((x) => x.b);
  const keptTarget = kept.find((b) => b.isTargetBrand);
  if (target && !keptTarget) {
    pl.brandRanking = kept;
    pl.mentioned = false;
    pl.rank = null;
    pl.rankTotal = null;
    pl.position = null;
    pl.sentiment = null;
    pl.sentimentScore = null;
    return true;
  }
  // The own brand's count loses the mentions only the removed text made
  // (stored count minus the difference the rule measures; at least 1).
  let recounted = false;
  const ownBefore = beforeRanked.find((e) => e && e.isTargetBrand);
  const ownAfter = afterRanked.find((e) => e && e.isTargetBrand);
  if (keptTarget && ownBefore && ownAfter && ownAfter.mentionCount < ownBefore.mentionCount) {
    const stored = Number.isFinite(keptTarget.mentionCount) ? keptTarget.mentionCount : ownBefore.mentionCount;
    const next = Math.max(1, stored - (ownBefore.mentionCount - ownAfter.mentionCount));
    if (next !== keptTarget.mentionCount) {
      kept[kept.indexOf(keptTarget)] = { ...keptTarget, mentionCount: next };
      recounted = true;
    }
  }
  const reordered = kept.length !== list.length || kept.some((b, i) => b !== list[i]);
  if (!reordered && !recounted) return false;
  pl.brandRanking = kept;
  const ownAt = kept.findIndex((b) => b.isTargetBrand);
  if (ownAt >= 0 && pl.mentioned && pl.rank != null) {
    pl.rank = ownAt + 1;
    pl.rankTotal = kept.length;
    if (typeof eng.computePosition === 'function') pl.position = eng.computePosition(pl.rank, pl.rankTotal);
  }
  return true;
}

/** The "Sources:" line of a text without the links to `drop` (normalised URLs). */
function withoutSourcesLinks(text, drop) {
  if (typeof text !== 'string' || !drop || drop.size === 0) return text;
  return text.replace(/(^|\n)Sources: ([^\n]*)/g, (m, pre, rest) => {
    const kept = rest.replace(/\[[^\]\n]*\]\((https?:\/\/[^)\s]+)\)\s*/g, (link, url) => (drop.has(normalizeUrl(url)) ? '' : link)).trim();
    return kept ? `${pre}Sources: ${kept}` : '';
  }).replace(/\n{3,}/g, '\n\n').trimEnd();
}

/**
 * Product-card sources of a stored app result dropped: from `sources`, from
 * the "Sources:" line of the text, and from `citedUrls` (unless the answer
 * text links the URL). With `domain` (and `ownDomains`, contract 2), `cited`
 * is recomputed. Returns true when something changed.
 */
function dropCardSources(pl, { domain = null, ownDomains = [] } = {}) {
  if (!pl || !Array.isArray(pl.sources)) return false;
  // Review (v3 lane B): a card on the user's own site stays (never a lost citation).
  const own = ownSitesOf(domain, ownDomains);
  const kept = filterCardSources(pl.sources, pl.aiResponse, own);
  if (kept === pl.sources) return false;
  const keptUrls = new Set(kept.map((s) => normalizeUrl(s.url)));
  const linked = linkedUrls(pl.aiResponse);
  const dropped = new Set(pl.sources.filter((s) => !kept.includes(s)).map((s) => normalizeUrl(s.url))
    .filter((u) => !keptUrls.has(u) && !linked.has(u)));
  pl.sources = kept;
  if (dropped.size === 0) return true;
  if (typeof pl.aiResponse === 'string') pl.aiResponse = withoutSourcesLinks(pl.aiResponse, dropped);
  if (Array.isArray(pl.citedUrls)) {
    const urls = pl.citedUrls.filter((u) => typeof u !== 'string' || !dropped.has(normalizeUrl(u)));
    if (urls.length !== pl.citedUrls.length) {
      pl.citedUrls = urls;
      pl.citationCount = urls.length;
      if (own.length > 0) {
        const eng = engine();
        pl.cited = urls.some((u) => own.some((d) => eng.urlMatchesDomain(u, d)));
      }
    }
  }
  return true;
}

// The text each stored result was last repaired from (one repair per text).
const repairedFrom = new WeakMap();

/**
 * A stored app result read clean (in place): the app's UI text removed, the
 * mentions only that text made dropped, product-card sources dropped.
 * Idempotent; other results are untouched. Returns true when something
 * changed.
 */
function repairAppResult(pl, { domain = null, ownDomains = [], brandAliases = [] } = {}) {
  if (!isAppResult(pl)) return false;
  let changed = false;
  if (typeof pl.aiResponse === 'string' && pl.aiResponse && repairedFrom.get(pl) !== pl.aiResponse) {
    const before = pl.aiResponse;
    const after = cleanAppAnswerText(before);
    if (after !== before) {
      dropMentionsOfRemovedText(pl, before, after, { brandAliases });
      pl.aiResponse = after;
      changed = true;
    }
    changed = dropCardSources(pl, { domain, ownDomains }) || changed;
    repairedFrom.set(pl, pl.aiResponse);
  }
  // M2: stored source titles without markdown escapes ("https\://acequiz.ai").
  if (Array.isArray(pl.sources) && pl.sources.some((s) => s && [s.title, s.snippet, s.sourceName].some((v) => typeof v === 'string' && v.includes('\\')))) {
    pl.sources = pl.sources.map((s) => (s && typeof s === 'object'
      ? { ...s, title: unescapeMarkdown(s.title), snippet: unescapeMarkdown(s.snippet), sourceName: unescapeMarkdown(s.sourceName) }
      : s));
    changed = true;
  }
  return changed;
}

module.exports = {
  APP_ENGINES,
  isAppResult,
  unescapeMarkdown,
  isSuggestionLine,
  stripSuggestionBlock,
  stripQuestionnaires,
  cleanAppAnswerText,
  isCardTitle,
  linkedUrls,
  isProductCardSource,
  filterCardSources,
  dropMentionsOfRemovedText,
  dropCardSources,
  repairAppResult,
};
