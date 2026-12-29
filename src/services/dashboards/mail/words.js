/**
 * How the e-mail writes numbers, changes and sentences: the same words as the
 * page behind the link. Pure. The page's own rules are in the frontend:
 * components/dashboards/format.ts, tiles/registry.ts (tileTitle, wholeOf),
 * tiles/goal.ts and tiles/summary.ts. Change both.
 */

const { metrics: METRICS } = require('../../../config/dashboardCatalog.json');

const isNum = (n) => typeof n === 'number' && Number.isFinite(n);
const defOf = (key) => METRICS[key] || { label: key, unit: 'count', better: 'none', dimensions: [] };
const isCount = (unit) => unit === 'count' || unit === 'money';
const isRate = (unit) => unit === 'percent' || unit === 'score';

// ─── Numbers ────────────────────────────────────────────────────

const plain = (n, digits) => n.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: digits });

function money(n, currency, digits, compact = false) {
  const base = compact
    ? { notation: 'compact', minimumFractionDigits: 0, maximumFractionDigits: 1 }
    : { minimumFractionDigits: digits, maximumFractionDigits: digits };
  try {
    return new Intl.NumberFormat('en-US', currency ? { style: 'currency', currency, currencyDisplay: 'narrowSymbol', ...base } : base).format(n);
  } catch {
    return new Intl.NumberFormat('en-US', base).format(n); // an unknown currency: no wrong sign
  }
}

/** '12,345', '2.8%', '9.8', '$1,240', '62'. */
function formatValue(v, unit, currency = null) {
  if (!isNum(v)) return 'n/a';
  if (unit === 'money') return money(v, currency, v !== 0 && Math.abs(v) < 100 && !Number.isInteger(v) ? 2 : 0);
  if (unit === 'percent') return v > 0 && v < 0.1 ? '<0.1%' : `${plain(v, v >= 100 ? 0 : 1)}%`;
  if (unit === 'position') return v.toFixed(1);
  return plain(Math.round(v), 0);
}

function compact(n) {
  const abs = Math.abs(n);
  const units = [[1e3, 'K'], [1e6, 'M'], [1e9, 'B']];
  if (abs < 999500) return `${plain(n / 1e3, 0)}K`;
  if (abs < 99950000) return `${plain(n / 1e6, 1)}M`;
  const [size, sign] = abs < 999500000 ? units[1] : units[2];
  return `${plain(n / size, abs / size < 10 ? 1 : 0)}${sign}`;
}

/** The short form for two numbers in one line: '98,400 to 123K'. A count under 100,000 stays whole. */
function formatShort(v, unit, currency = null) {
  if (!isNum(v)) return 'n/a';
  if (unit === 'money') return Math.abs(v) < 1000 ? formatValue(v, unit, currency) : money(v, currency, 0, true);
  return unit !== 'count' || Math.abs(v) < 100000 ? formatValue(v, unit, currency) : compact(v);
}

// ─── Change ─────────────────────────────────────────────────────

/** Rates and scores can be compared without the older number: then `change` is the one of the engines asked both times. */
const hasChange = (t, key) => Boolean(t) && isNum(t.value) && (isNum(t.previous) || (isNum(t.change) && isRate(defOf(key).unit)));

/**
 * { dir: 'up'|'down'|'flat', tone: 'good'|'bad'|'none', text, hint } or null.
 * A place that went from 5 to 3 moved up.
 */
function changeView(t, key, currency = null) {
  if (!hasChange(t, key)) return null;
  const { unit, better } = defOf(key);
  const before = isNum(t.previous) ? t.previous : t.value - t.change;
  const diff = isNum(t.change) ? t.change : t.value - before;
  let text = null; // null: no change
  if (isCount(unit)) {
    if (diff !== 0 && isNum(t.changePct)) {
      const p = Math.abs(t.changePct);
      if (p >= 0.05) text = `${plain(p, p < 10 ? 1 : 0)}%`;
    } else if (diff !== 0) {
      // A percent of a very small number says nothing: both numbers.
      text = `${formatShort(before, unit, currency)} to ${formatShort(t.value, unit, currency)}`;
    }
  } else if (unit === 'position') {
    if (Math.abs(diff) >= 0.05) text = Math.abs(diff).toFixed(1);
  } else {
    const shown = Math.abs(Math.abs(diff) < 10 ? Math.round(diff * 10) / 10 : Math.round(diff));
    if (shown) text = `${plain(shown, 1)} ${shown === 1 ? 'point' : 'points'}`;
  }
  if (text === null) return { dir: 'flat', tone: 'none', text: 'No change' };
  const dir = diff > 0 !== (unit === 'position') ? 'up' : 'down';
  const unsure = t.verdict === 'chance' || t.verdict === 'few';
  const tone = unsure || better === 'none' ? 'none' : (diff > 0) === (better === 'up') ? 'good' : 'bad';
  return { dir, tone, text, ...(unsure ? { hint: t.verdict === 'few' ? 'Too few answers to be sure' : 'Can be chance' } : {}) };
}

/** Days that Analytics still counts can make a fall in a short range: the change stays, without a color. */
const stillCounted = (key, notes) => key.startsWith('ga4.') && Boolean(notes) && notes.includes('ga4_settling');
const calm = (change, key, notes) => (change && change.dir !== 'flat' && stillCounted(key, notes)
  ? { ...change, tone: 'none', hint: 'The last days are still being counted' }
  : change);

// ─── Dates ──────────────────────────────────────────────────────

const DAY = 86400000;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const ms = (day) => Date.parse(`${day}T00:00:00Z`);
const monthOf = (day) => MONTHS[Number(day.slice(5, 7)) - 1];
const monthLabel = (day) => `${monthOf(day)} ${day.slice(0, 4)}`;
const dayLabel = (day) => `${monthOf(day).slice(0, 3)} ${Number(day.slice(8))}`;
const nextDay = (day) => new Date(ms(day) + DAY).toISOString().slice(0, 10);

/**
 * What the numbers are compared with: 'Nov 2026', 'previous 7 days',
 * 'last year', or 'Nov 1 to Nov 28' while a month is not complete. '' = nothing.
 */
function comparedWith(compare, range, before) {
  if (compare === 'none' || !range || !range.start || !range.end) return '';
  if (compare === 'year') return 'last year';
  if (before && before.start.endsWith('-01') && range.start.endsWith('-01')) {
    const after = nextDay(before.end);
    if (after.endsWith('-01') && before.start.slice(0, 7) === before.end.slice(0, 7)) return `${monthOf(before.start).slice(0, 3)} ${before.start.slice(0, 4)}`;
    if (!after.endsWith('-01') && after !== range.start) return `${dayLabel(before.start)} to ${dayLabel(before.end)}`;
  }
  const days = Math.round((ms(range.end) - ms(range.start)) / DAY) + 1;
  return `previous ${days === 1 ? 'day' : `${days} days`}`;
}

// ─── Goals ──────────────────────────────────────────────────────

/** { part: 0 to 1, words } of a goal tile. */
function goalView(value, goal, key, currency = null) {
  const { unit, better } = defOf(key);
  const down = better === 'down';
  if (down ? value <= goal.value : value >= goal.value) return { part: 1, reached: true, words: 'Goal reached' };
  const start = isNum(goal.start) ? goal.start : down ? null : 0;
  const way = start === null ? null : goal.value - start;
  const raw = start === null ? (goal.value > 0 && value > 0 ? goal.value / value : 0) : way ? (value - start) / way : 0;
  const part = Math.max(0, Math.min(0.99, raw));
  const gap = Math.abs(goal.value - value);
  const togo = isRate(unit) ? `${formatValue(gap, 'score')} ${Math.round(gap) === 1 ? 'point' : 'points'}` : unit === 'position' ? `${formatValue(gap, unit, currency)} places` : formatValue(gap, unit, currency);
  // Without a start, a goal where lower is better has no honest percent.
  return { part, reached: false, words: start === null ? `${togo} to go` : `${Math.floor(part * 100)}% done, ${togo} to go` };
}

/** 'of 15,000', or 'goal: 3 or better' / 'goal: 5 or fewer' where lower is better. A round goal is said as the person typed it: '3', not '3.0'. */
function goalOf(goal, key, currency = null) {
  const { unit, better } = defOf(key);
  const said = formatValue(goal.value, unit, currency);
  const round = Number.isInteger(goal.value) ? said.replace(/\.0+(?!\d)/, '') : said;
  if (better !== 'down') return `of ${round}`;
  return `goal: ${round}${unit === 'position' ? ' or better' : goal.value > 0 ? ' or fewer' : ''}`;
}

/** The total among numbers of which the others are parts. */
const wholeOf = (keys) => keys.find((k) => keys.length > 1 && keys.every((o) => o === k || defOf(o).partOf === k)) || null;

// ─── "In short" ─────────────────────────────────────────────────

/** ', 12% more than before' with its tone. */
function moved(t, key, currency) {
  if (!isNum(t.value) || !isNum(t.previous)) return null;
  const { better } = defOf(key);
  const diff = t.value - t.previous;
  if (diff === 0) return { parts: ['the same as before'], tone: 'none' };
  const tone = better === 'none' ? 'none' : (diff > 0) === (better === 'up') ? 'good' : 'bad';
  if (!isNum(t.changePct)) return { parts: ['it was ', { b: formatValue(t.previous, defOf(key).unit, currency) }, ' before'], tone };
  const p = Math.abs(t.changePct);
  if (p < 1) return { parts: ['about the same as before'], tone: 'none' };
  return { parts: [{ b: `${p < 10 ? p.toFixed(1).replace(/\.0$/, '') : Math.round(p)}%` }, diff > 0 ? ' more than before' : ' less than before'], tone };
}

// Said only when the owner chose them.
const SAID = {
  'gsc.impressions': ['Google showed the website ', 'time', 'times'],
  'ga4.organicSessions': ['Search engines brought ', 'visit', 'visits'],
  'ga4.organicKeyEvents': ['Visits from search led to ', 'key event', 'key events'],
};

/**
 * True sentences by rules, no AI model: [{ key, tone, parts: [text | { b: number }] }].
 * `chosen`: the numbers of the summary tile. Empty: all there are. `name`: the client, or 'your brand'.
 */
function sentences({ totals = {}, currency = null, notes = [] }, name, chosen = [], max = 3) {
  const brand = name || 'your brand';
  const has = (key) => Boolean(totals[key]) && isNum(totals[key].value);
  const want = (key) => (!chosen.length || chosen.includes(key)) && has(key);
  const out = [];
  const said = new Set();
  const add = (key, tone, parts) => { said.add(key); out.push({ key, tone: stillCounted(key, notes) ? 'none' : tone, parts }); };
  const count = (key, before, one, many) => {
    if (!want(key)) return;
    const t = totals[key];
    const m = moved(t, key, currency);
    const noun = one ? ` ${t.value === 1 ? one : many}` : '';
    add(key, m ? m.tone : 'none', [before, { b: formatValue(t.value, defOf(key).unit, currency) }, noun, ...(m ? [', ', ...m.parts] : []), '.']);
  };

  count('gsc.clicks', 'Google brought ', 'click', 'clicks');
  if (want('gsc.aiClicks') && totals['gsc.aiClicks'].value > 0) {
    const t = totals['gsc.aiClicks'];
    const all = has('gsc.clicks') ? totals['gsc.clicks'].value : 0;
    const share = all > 0 ? (t.value / all) * 100 : 0;
    const m = moved(t, 'gsc.aiClicks', currency);
    add('gsc.aiClicks', m ? m.tone : 'none', [
      { b: formatValue(t.value, 'count') },
      all > 0 && want('gsc.clicks') ? ' of them came from Google AI answers' : ' clicks came from Google AI answers',
      ...(share >= 1 ? [', ', { b: `${Math.round(share)}%` }, ' of all clicks'] : []),
      ...(m && isNum(t.changePct) ? ['. That is ', ...m.parts] : []),
      '.',
    ]);
  }
  /** 'AI assistants named Fernway in 22 of 31 answers. That is 71%, before it was 39%.' */
  const inAnswers = (key, did) => {
    const t = totals[key];
    const share = Math.round(t.value);
    const was = isNum(t.previous) ? Math.round(t.previous) : null;
    const sure = t.verdict !== 'chance' && t.verdict !== 'few';
    const news = was !== null && was !== share;
    const counted = isNum(t.base);
    add(key, !news || !sure ? 'none' : share > was ? 'good' : 'bad', [
      `AI assistants ${did} in `,
      ...(counted
        ? [{ b: formatValue(isNum(t.count) ? t.count : (t.value * t.base) / 100, 'count') }, ' of ', { b: formatValue(t.base, 'count') }, ' answers']
        : [{ b: `${share}%` }, ' of the answers we checked']),
      ...(was === null ? [] : news ? [...(counted ? ['. That is ', { b: `${share}%` }] : []), ', before it was ', { b: `${was}%` }] : [', the same share as before']),
      news && !sure ? '. This can still be chance.' : '.',
    ]);
  };
  if (want('ai.mentionRate')) {
    inAnswers('ai.mentionRate', `named ${brand}`);
  } else if (want('ai.visibility')) {
    const t = totals['ai.visibility'];
    const m = isNum(t.previous) ? Math.round(t.value - t.previous) : 0;
    add('ai.visibility', m > 0 ? 'good' : m < 0 ? 'bad' : 'none', [
      `${brand === 'your brand' ? 'Your brand' : brand} has an AI visibility of `, { b: formatValue(t.value, 'score') }, ' out of 100',
      ...(!isNum(t.previous) ? [] : m === 0 ? [', the same as before'] : [`, ${m > 0 ? 'up' : 'down'} from `, { b: formatValue(t.previous, 'score') }]),
      '.',
    ]);
  }
  if (chosen.includes('ai.linkRate') && want('ai.linkRate')) inAnswers('ai.linkRate', 'linked to the website');
  if (chosen.includes('ai.shareOfVoice') && want('ai.shareOfVoice')) {
    const { value, previous } = totals['ai.shareOfVoice'];
    const was = isNum(previous) && previous !== value ? previous : null;
    add('ai.shareOfVoice', was === null ? 'none' : value > was ? 'good' : 'bad', [
      'Of all brands that AI names, ', { b: formatValue(value, 'percent') }, ` of the mentions are ${brand}`,
      ...(was === null ? [] : [', before it was ', { b: formatValue(was, 'percent') }]),
      '.',
    ]);
  }
  count('ga4.aiSessions', 'AI assistants sent ', 'visit', 'visits');
  if (!said.has('ga4.aiSessions')) count('aiv.referralVisits', 'AI assistants sent ', 'visitor', 'visitors');
  count('ga4.keyEvents', 'The website had ', 'key event', 'key events');
  count('ga4.revenue', 'The website earned ');
  if (out.length < 3) {
    count('ga4.sessions', 'The website had ', 'visit', 'visits');
    count('aiv.crawlerHits', 'AI bots read pages ', 'time', 'times');
    count('content.published', '', 'article went live', 'articles went live');
  }
  // Numbers that the owner chose and that have no sentence of their own.
  for (const key of chosen) {
    if (said.has(key) || !has(key) || (key === 'ai.visibility' && chosen.includes('ai.mentionRate'))) continue;
    if (SAID[key]) {
      count(key, ...SAID[key]);
      continue;
    }
    const t = totals[key];
    const { label, unit } = defOf(key);
    const was = isNum(t.previous) && t.previous !== t.value;
    add(key, 'none', [`${label}: `, { b: formatValue(t.value, unit, currency) }, ...(was ? [isCount(unit) ? ', before it was ' : ', before ', { b: formatValue(t.previous, unit, currency) }] : []), '.']);
  }
  return out.slice(0, max);
}

const sentenceText = (s) => s.parts.map((p) => (typeof p === 'string' ? p : p.b)).join('');

module.exports = {
  isNum,
  defOf,
  isCount,
  formatValue,
  formatShort,
  hasChange,
  changeView,
  calm,
  monthLabel,
  dayLabel,
  comparedWith,
  goalView,
  goalOf,
  wholeOf,
  sentences,
  sentenceText,
};
