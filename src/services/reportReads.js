'use strict';

/**
 * What a report shows, as the numbers its data must carry. Links get
 * forwarded, so a client link holds only what the pages print: the parts of
 * `data.deep` behind a visible full report widget or sentence, and Google
 * Analytics and typed numbers per metric (reportService._publicReportBody).
 *
 *   docReads(doc, note) -> { metrics, sources, deep, changes }
 *     metrics  Set of metric keys shown ('ga4.revenue', 'gsc.clicks', ...)
 *     sources  Set of 'ga4' | 'bing': the status and the last day of the
 *              source are needed, even without one of its metrics
 *     deep     Set of paths into data.deep (config/reportFindings.js)
 *     changes  true when a text names a change ({{clicks_change}})
 *   pickDeep(deep, paths, period) -> the block with these paths only, or
 *     undefined when the report reads none of it
 *   withoutEarlier(deep), changeNotes(deltas) -> the same parts of a
 *     report that hides its comparisons, without the values it hides
 *
 * A doc without full report widgets and sentences reads nothing of `deep`, and
 * its metric keys are those of its KPIs and scorecards, as before. Pure.
 */

const SPEC = require('../config/reportWidgetSpec.json');
const {
  FINDING_READS, METRIC_READS, DATASET_READS, TABLE_FIELDS, TABLE_METRICS, SOURCE_LIST_READS, ACTION_READS,
} = require('../config/reportFindings');

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
/** The entry of a list of the config, [] for a name it does not have. */
const listed = (lists, k) => (own(lists, k) ? lists[k] : []);

// Per widget type, the props that hold metric keys: every prop whose spec says
// valuesFrom "metrics".
const METRIC_PROPS_BY_TYPE = (() => {
  const out = {};
  for (const [type, widget] of Object.entries(SPEC.widgets || {})) {
    for (const [prop, def] of Object.entries((widget && widget.props) || {})) {
      if (def && def.valuesFrom === 'metrics') (out[type] = out[type] || []).push(prop);
    }
  }
  return out;
})();

// The two old widgets draw a number from the older parts of the snapshot only.
const OLD_METRIC_WIDGETS = new Set(['kpi', 'scorecard']);

// The frontend's TOKEN_PATTERN (variables.ts); a key is the inside trimmed and lowercased.
const TOKEN_RE = /\{\{([^{}\n]{0,40})\}\}/g;
const FINDING_TOKEN_RE = /^(?:headline|reading)_([a-z_]+)$/;

/** Topics of every {{headline_x}} and {{reading_x}} in the strings of a value, at any depth. */
function topicsIn(value, out) {
  if (typeof value === 'string') {
    if (value.indexOf('{{') === -1) return out;
    for (const m of value.matchAll(TOKEN_RE)) {
      const topic = FINDING_TOKEN_RE.exec(m[1].trim().toLowerCase())?.[1];
      if (topic && own(FINDING_READS, topic)) out.add(topic);
    }
  } else if (Array.isArray(value)) {
    for (const v of value) topicsIn(v, out);
  } else if (isObject(value)) {
    for (const v of Object.values(value)) topicsIn(v, out);
  }
  return out;
}

/** Whether a string of a value, at any depth, names a change: {{clicks_change}}. */
function namesChange(value) {
  if (typeof value === 'string') return value.includes('{{') && [...value.matchAll(TOKEN_RE)].some((m) => /_change$/.test(m[1].trim().toLowerCase()));
  return !!value && typeof value === 'object' && Object.values(value).some(namesChange);
}

/** The Analytics numbers a table shows: its columns, or its own ones when the agency picked none. */
const COLUMN_FIELD = { sessions: 'sessions', keyEvents: 'keyEvents', revenue: 'revenue', aiVisits: 'aiSessions' };
function tableFields(dataset, columns) {
  if (!own(TABLE_FIELDS, dataset)) return [];
  const def = TABLE_FIELDS[dataset];
  const picked = columns.map((c) => COLUMN_FIELD[c] || (c === 'clicks' && dataset === 'ga4.landingPages' ? c : null)).filter(Boolean);
  // Columns that this table cannot fill count as none: it then shows its own.
  const none = columns.length === 0 || (dataset.startsWith('ga4.') && !columns.some((c) => COLUMN_FIELD[c] || ['change', 'previous', 'share', 'clicks'].includes(c)));
  return [...new Set([...def.always, ...picked, ...(none ? def.own : [])])];
}

function docReads(doc, note) {
  const metrics = new Set();
  const sources = new Set();
  const deep = new Set();
  const topics = new Set();
  let changes = false;
  let goals = false;

  /** A path of the config: into the deep block, a shown metric, or the state of a source. */
  const read = (paths, fields = ['']) => {
    for (const raw of paths) {
      for (const path of raw.includes('<field>') ? fields.map((f) => raw.replace('<field>', f)) : [raw]) {
        const [head, ...rest] = path.split('.');
        if (head === 'deep') deep.add(path);
        else if (head === 'ga4' || head === 'bing') {
          const field = rest[0] === 'previous' ? rest[1] : rest[0];
          if (['status', 'dataThrough', 'currency'].includes(field)) sources.add(head);
          else metrics.add(`${head}.${field}`);
        } else if (head === 'manual' || head === 'manualPrevious') {
          for (const field of rest.length > 0 ? [rest[0]] : ['leads', 'revenue']) metrics.add(`manual.${field}`);
        }
      }
    }
  };
  /** A number of a full report widget. `drawn`: its months are drawn too. */
  const readMetric = (key, drawn) => {
    if (typeof key !== 'string' || key.indexOf('.') <= 0) return;
    metrics.add(key);
    read(listed(METRIC_READS, key).map((p) => (!drawn && p.startsWith('deep.ga4.months.') && !p.endsWith('.period') ? `${p}#near` : p)));
  };

  const pages = isObject(doc) && Array.isArray(doc.pages) ? doc.pages : [];
  let noteShown = !isObject(doc);
  for (const page of pages) {
    for (const b of page && Array.isArray(page.blocks) ? page.blocks : []) {
      if (!b || b.hidden === true) continue;
      if (b.type === 'commentary') noteShown = true;
      if (!isObject(b.props)) continue;
      const { type, props } = b;
      topicsIn(props, topics);
      changes = changes || namesChange(props);
      const value = (prop) => (own(props, prop) ? props[prop] : SPEC.widgets[type]?.props?.[prop]?.default);
      const list = (prop) => (Array.isArray(value(prop)) ? value(prop).filter((v) => typeof v === 'string') : []);

      if (OLD_METRIC_WIDGETS.has(type)) {
        // Editor schema 4: a typed KPI ("Big number") shows the agency's own number, not its metric prop.
        if (type === 'kpi' && props.source === 'typed') continue;
        for (const prop of METRIC_PROPS_BY_TYPE[type]) {
          for (const key of Array.isArray(props[prop]) ? props[prop] : [props[prop]]) {
            if (typeof key === 'string' && key.indexOf('.') > 0) metrics.add(key);
          }
        }
        continue;
      }
      switch (type) {
        case 'statStrip':
          for (const key of list('metrics')) readMetric(key, value('spark') === true);
          break;
        case 'trend':
          readMetric(value('metric'), true);
          // Also for a line of months: a client with one or two of them sees the days (frontend Trend.tsx isYoung).
          if (String(value('metric')).startsWith('gsc.')) read(['deep.gsc.daily']);
          if (value('markPublished') === true) read(['deep.work.published']);
          break;
        case 'goalTable':
          goals = true;
          break;
        case 'compareBars':
        case 'beforeAfter':
        case 'movers':
        case 'waterfall': {
          const metric = value('metric');
          const dataset = value('dataset');
          // A number the rows do not have falls back to visits (proRows.ts rowMetric).
          const has = metric === 'keyEvents' || (metric === 'revenue' && dataset !== 'ga4.assistants');
          // The main number of a step chart is the one the sentence about results starts with: key events or revenue, else visits (Waterfall.tsx).
          const main = type === 'waterfall' && metric === 'auto' && dataset === 'ga4.channels';
          read(listed(DATASET_READS, dataset), main ? ['revenue', 'keyEvents', 'sessions'] : [has ? metric : 'sessions']);
          break;
        }
        case 'detailTable': {
          const dataset = value('dataset');
          if (dataset === 'periods') {
            const picked = list('metrics');
            for (const key of picked.length > 0 ? picked : TABLE_METRICS) readMetric(key, false);
          } else read(listed(DATASET_READS, dataset), tableFields(dataset, list('columns')));
          break;
        }
        case 'actions': {
          const typed = Array.isArray(props.rows) && props.rows.some((r) => isObject(r) && typeof r.what === 'string' && r.what.trim() !== '');
          if (!typed || value('addData') === true) {
            read(listed(ACTION_READS, value('dataset')));
            if (value('form') === 'columns' && value('dataset') !== 'done') read(ACTION_READS.columns);
          }
          break;
        }
        case 'sources': {
          const wanted = list('include');
          for (const [group, paths] of Object.entries(SOURCE_LIST_READS)) if (wanted.length === 0 || wanted.includes(group)) read(paths);
          break;
        }
        default:
      }
    }
  }
  // The month's note is on the page only with a commentary block (or in the classic layout).
  if (noteShown) {
    topicsIn(note, topics);
    changes = changes || namesChange(note);
  }
  for (const topic of topics) read(FINDING_READS[topic]);

  const goalKeys = (Array.isArray(doc?.params?.goals) ? doc.params.goals : []).map((g) => g && g.metric);
  if (goals) for (const key of goalKeys) readMetric(key, false);
  // The goal sentence holds the number of the month, not the months before.
  else if (topics.has('goals')) for (const key of goalKeys) if (typeof key === 'string' && key.indexOf('.') > 0) metrics.add(key);
  return { metrics, sources, deep, changes };
}

/** { gsc: { months: true }, ga4: { channels: { sessions: true, revenue: 'near' } } } */
function treeOf(paths) {
  const tree = {};
  for (const path of paths) {
    const [clean, mark] = path.split('#');
    const parts = clean.split('.').slice(1);
    const leaf = parts.pop();
    let node = tree;
    for (const p of parts) {
      if (node[p] === true) { node = null; break; }
      node[p] = isObject(node[p]) ? node[p] : {};
      node = node[p];
    }
    // A whole part wins over some of its fields, every month over the near ones.
    if (node && node[leaf] !== true) node[leaf] = mark ? node[leaf] || mark : true;
  }
  return tree;
}

function monthsNear(period) {
  const [y, m] = String(period).split('-').map(Number);
  return new Set([0, 1, 12].map((n) => new Date(Date.UTC(y, m - 1 - n, 1)).toISOString().slice(0, 7)));
}

function pickDeep(deep, paths, period) {
  if (!isObject(deep) || !paths || paths.size === 0) return undefined;
  const near = monthsNear(period);
  const walk = (value, node) => {
    if (node === true) return value;
    if (Array.isArray(value)) return value.map((row) => walk(row, node)).filter((row) => isObject(row) && Object.keys(row).some((k) => k !== 'period'));
    if (!isObject(value)) return null;
    const out = {};
    for (const [key, next] of Object.entries(node)) {
      if (!own(value, key) || (next === 'near' && !near.has(value.period))) continue;
      out[key] = next === 'near' ? value[key] : walk(value[key], next);
    }
    return out;
  };
  const out = walk(deep, treeOf(paths));
  // The currency goes where money goes.
  const money = [...paths].some((p) => /\.(revenue|organicRevenue)(#near)?$/.test(p));
  if (money && isObject(out.ga4)) out.ga4.currency = deep.ga4.currency ?? null;
  return { v: deep.v ?? null, ...out };
}

// What only a comparison reads: the month before and the year before, how many
// rows grew or fell, and the state of an article before the work.
const EARLIER_KEYS = new Set(['previous', 'lastYear', 'compare', 'grew', 'fell', 'positionBefore', 'clicksBefore', 'totals']);

function dropKeys(value, drop) {
  if (Array.isArray(value)) return value.map((v) => dropKeys(v, drop));
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([k, v]) => !drop(k, v)).map(([k, v]) => [k, dropKeys(v, drop)]));
}

/** The block of a report that hides its comparisons. The months a chart or a table draws stay. */
function withoutEarlier(deep) {
  return dropKeys(deep, (k) => EARLIER_KEYS.has(k));
}

/** `deltas` of such a report: how the months were compared, in words, and no pair of numbers. */
function changeNotes(deltas) {
  if (!isObject(deltas)) return deltas;
  const isPair = (v) => isObject(v) && own(v, 'previous');
  const notes = ['gscComparison', 'trackerComparison'].filter((k) => own(deltas, k));
  return Object.fromEntries(notes.map((k) => [k, dropKeys(deltas[k], (_, v) => isPair(v))]));
}

module.exports = { docReads, pickDeep, withoutEarlier, changeNotes, METRIC_PROPS_BY_TYPE };
