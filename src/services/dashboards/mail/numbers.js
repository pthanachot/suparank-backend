/**
 * The main numbers of a published dashboard for one period: up to six, in the
 * order a person reads the page, and up to three sentences.
 *
 * The numbers come from the same call as the client link (audience client,
 * publicAnswer), so the e-mail never says more than the page. Only tiles of
 * the published pages are read. A tile with its own dates is left out: its
 * number on the page is one of another period.
 */

const service = require('../service');
const view = require('../publicView');
const docs = require('../doc');
const words = require('./words');
const { countryName } = require('../../dashboardData/countries');
const { platformName } = require('../../../config/aiTrackerEngines');

const MAX_NUMBERS = 6;
const MAX_SENTENCES = 3;
// So many tiles are read at once, and the next ones only while numbers are missing.
const TILES_AT_ONCE = 8;
const MAX_TILES = 40;
const DEVICES = { mobile: 'Phone', desktop: 'Computer', tablet: 'Tablet' };
// Their numbers may be there in a moment or in an hour. Not a missing connection.
const COMES_LATER = new Set(['busy', 'quota', 'unavailable', 'error']);

const readingOrder = (a, b) => a.y - b.y || a.x - b.x;

/** The numbers a tile shows as big numbers: metric keys. */
function keysOf(tile) {
  const keys = tile.metrics || [];
  const timed = keys.filter((k) => words.defOf(k).dimensions.includes('date'));
  if (tile.type === 'kpi') return keys.slice(0, 1);
  if (tile.type === 'goal') return tile.goal ? keys.slice(0, 1) : [];
  if (tile.type === 'trend') return timed;
  if (tile.type === 'stacked' && docs.isTimeTile(tile)) {
    const whole = words.wholeOf(timed);
    return whole ? [whole] : timed;
  }
  return [];
}

/** Tiles with numbers in reading order, and the tile "In short" if there is one. */
function tilesOf(doc) {
  const all = doc.tabs.flatMap((tab) => [...tab.tiles].sort(readingOrder)).filter((t) => !t.range);
  return { numbers: all.filter((t) => keysOf(t).length > 0), summary: all.find((t) => t.type === 'summary') || null };
}

function chipsOf(tile, result) {
  const f = tile.filters || {};
  if (result.notes && result.notes.includes('filter_not_used')) return [];
  return [
    ...(f.engine ? [platformName(f.engine)] : []),
    ...(f.device ? [DEVICES[f.device] || f.device] : []),
    ...(f.country ? [countryName(f.country)] : []),
  ];
}

/** The title of a tile with one number names it, as on the page. With more numbers it names the chart. */
function labelOf(tile, key) {
  const one = tile.type === 'kpi' || tile.type === 'goal' || (tile.type === 'trend' && tile.metrics.length === 1);
  if (tile.title && one) return tile.title;
  return tile.type === 'goal' ? `Goal: ${words.defOf(key).label}` : words.defOf(key).label;
}

/** The small line under a number when there is something to say besides the change. */
function noteOf(total, key, change, result, compare, common) {
  if (compare === 'none') return '';
  if (!words.hasChange(total, key)) return words.defOf(key).dimensions.length ? 'No earlier data to compare yet' : 'As of today';
  const versus = words.comparedWith(compare, result.range, result.previousRange);
  // Without a number before, the change is the one of the engines that were asked both times.
  const same = words.isNum(total.previous) ? '' : result.notes && result.notes.includes('tracker_shared_questions') ? 'Same questions as before' : 'Same engines as before';
  return [versus === common ? '' : `vs ${versus}`, same, change && change.hint].filter(Boolean).join('. ');
}

/** One number for the e-mail, or null when there is no answer. */
function numberOf(tile, key, result, { compare, common }) {
  const total = result && result.status === 'ok' ? result.totals && result.totals[key] : null;
  if (!total || !words.isNum(total.value)) return null;
  const { unit, better } = words.defOf(key);
  // Nothing now and nothing before is no news, only an empty line.
  if (total.value === 0 && !total.previous && words.isCount(unit) && better === 'up' && tile.type !== 'goal') return null;
  const out = {
    key,
    label: labelOf(tile, key),
    chips: chipsOf(tile, result),
    value: words.formatValue(total.value, unit, result.currency),
    of: unit === 'score' && tile.type !== 'goal' ? 'of 100' : '',
    change: null,
    note: '',
  };
  if (tile.type === 'goal') {
    out.of = words.goalOf(tile.goal, key, result.currency);
    out.goal = words.goalView(total.value, tile.goal, key, result.currency);
    if (tile.goal.by && !out.goal.reached) out.note = `Goal date: ${words.dayLabel(tile.goal.by)}, ${tile.goal.by.slice(0, 4)}`;
    return out;
  }
  const quiet = Boolean(tile.look && tile.look.hideDelta);
  if (!quiet && compare !== 'none') {
    out.change = words.calm(words.changeView(total, key, result.currency), key, result.notes);
    out.note = noteOf(total, key, out.change, result, compare, common);
  }
  return out;
}

/** 'the month before' as the page says it, when the owner lets the client compare. Else the owner's choice. */
const compareOf = (doc) => (doc.viewer.compare ? 'previous' : doc.defaults.compare);

/** What every number is compared with, as a tile says it and as the head of the e-mail says it. Empty: nothing. */
function commonWords(range, compare) {
  if (compare === 'none') return { short: '', long: '' };
  if (compare === 'year') return { short: 'last year', long: 'the same dates last year' };
  if (!range.month) return { short: 'previous 7 days', long: 'the 7 days before' };
  const [y, m] = range.month.split('-').map(Number);
  const day = new Date(Date.UTC(y, m - 2, 1)).toISOString();
  return { short: words.monthLabel(day).replace(/^(\w{3})\w*/, '$1'), long: words.monthLabel(day) };
}

/** The page the numbers are asked for: only the tiles we need, under a name of its own. */
const pageOf = (tiles) => ({ id: `mail:${tiles.map((t) => t.id).join(',')}`, tiles });

/**
 * { numbers, sentences, dates, comparedWith, compare, until, incomplete }
 *   dates         { start, end } of a week. `mixed`: the first and the last day of all numbers,
 *                 because the sources do not end on the same day
 *   comparedWith  'November 2026' | 'the 7 days before' | 'the same dates last year' | ''
 *   until         the last day of a month that is not complete yet, or null
 *   incomplete    a source had no answer now that it may have later
 */
async function mainNumbers({ workspace, dashboard, range, brandName }) {
  const doc = docs.publicDoc(dashboard.published);
  const compare = compareOf(doc);
  const { short: common, long: comparedWith } = commonWords(range, compare);
  const { numbers: tiles, summary } = tilesOf(doc);
  const found = [];
  const totals = {};
  const weeks = new Set();
  let currency = null;
  let until = null;
  let incomplete = false;
  let settling = false;

  const ask = async (list) => {
    const raw = await service.publishedData(workspace, dashboard, { tab: pageOf(list), range, compare, filters: {} });
    if (Object.values(raw.results).some((r) => COMES_LATER.has(r.status))) incomplete = true;
    if (Object.values(raw.results).some((r) => r.notes && r.notes.includes('ga4_settling'))) settling = true;
    return view.publicAnswer(raw, list).results;
  };

  const seen = new Set();
  for (let i = 0; i < Math.min(tiles.length, MAX_TILES) && found.filter((n) => n.first).length < MAX_NUMBERS; i += TILES_AT_ONCE) {
    const list = tiles.slice(i, i + TILES_AT_ONCE);
    const results = await ask(list); // eslint-disable-line no-await-in-loop
    for (const tile of list) {
      const result = results[tile.id];
      if (!result || result.status !== 'ok') continue;
      keysOf(tile).forEach((key, nth) => {
        const number = numberOf(tile, key, result, { compare, common });
        if (!number) return;
        const id = JSON.stringify([key, number.chips]);
        if (seen.has(id)) return;
        seen.add(id);
        found.push({ ...number, first: nth === 0 });
        if (!number.chips.length && tile.type !== 'goal') {
          totals[key] = result.totals[key];
          currency = currency || result.currency || null;
        }
        if (!result.range || !words.defOf(key).dimensions.includes('date')) return;
        if (!range.month) weeks.add(`${result.range.start} ${result.range.end}`);
        else if (isCut(result, range.month)) until = !until || result.range.end < until ? result.range.end : until;
      });
    }
  }

  // The first number of every tile, then the other numbers of charts, and all in reading order again.
  const keep = new Set([...found.filter((n) => n.first), ...found.filter((n) => !n.first)].slice(0, MAX_NUMBERS));
  const numbers = found.filter((n) => keep.has(n)).map(({ first, ...n }) => n);

  let lines = [];
  if (numbers.length) {
    const short = summary ? (await ask([summary]))[summary.id] : null;
    const base = short && short.status === 'ok' ? short : { totals, currency };
    lines = words.sentences(base, brandName, short ? summary.metrics || [] : [], MAX_SENTENCES)
      // The number above has no color then. Its sentence must not say more.
      .map((l) => (settling && l.key.startsWith('ga4.') ? { ...l, tone: 'none' } : l));
  }
  return { numbers, sentences: lines, dates: weekOf([...weeks]), comparedWith, compare, until, incomplete };
}

/** ['2026-12-19 2026-12-25', '2026-12-22 2026-12-28'] -> { start: '2026-12-19', end: '2026-12-28', mixed: true } */
function weekOf(weeks) {
  const days = weeks.map((w) => w.split(' '));
  if (!days.length || days.some(([start, end]) => !start || !end)) return null;
  return { start: days.map((d) => d[0]).sort()[0], end: days.map((d) => d[1]).sort().pop(), ...(days.length > 1 ? { mixed: true } : {}) };
}

/** Does this result end before the month does? */
function isCut(result, month) {
  if (!result.range.end) return false;
  const [y, m] = month.split('-').map(Number);
  return result.range.end < new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

module.exports = { MAX_NUMBERS, MAX_SENTENCES, tilesOf, keysOf, mainNumbers };
