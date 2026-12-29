/**
 * The document of a client dashboard: clean it, read it, make the public form.
 * Pure: no database, no network. The shape is the TypeScript type DashDoc in
 * the frontend's components/dashboards/types.ts.
 *
 *  - cleanDoc(raw)   for writing. Refuses (400 DASH_INVALID, with the place in
 *                    `path`) what cannot be right: unknown tile types, unknown
 *                    metrics or dimensions, wrong grid values, unsafe links,
 *                    anything over a limit. Unknown properties are left out.
 *  - readDoc(raw)    for reading. Never throws: a tile or a metric that a
 *                    newer or older version does not know is left out, so one
 *                    old tile never closes a client's page.
 *  - publicDoc(doc)  what a client's browser gets.
 */

const catalog = require('../../config/dashboardCatalog.json');
const { limits: ASSET } = require('../../config/reportWidgetSpec.json');

const LIMITS = Object.freeze({
  tabs: 8,
  tilesPerTab: 40,
  tiles: 200,
  chars: 200000,
  marks: 100,
  metrics: catalog.limits.metricsPerQuery,
  rows: catalog.limits.rows,
  columns: 12,
  maxRow: 2000,
  maxHeight: 60,
  tabName: 60,
  title: 80,
  note: 600,
  heading: 200,
  text: 5000,
  markText: 200,
  link: 2048,
});

const DATA_TYPES = new Set(['kpi', 'trend', 'bars', 'stacked', 'donut', 'table', 'matrix', 'answers', 'changes', 'summary', 'goal', 'marks']);
const BASIC_TYPES = new Set(['heading', 'text', 'image', 'divider']);
const PRESETS = Object.freeze(Object.keys(catalog.presets));
const COMPARES = Object.freeze(Object.keys(catalog.compares));
const DEVICES = Object.freeze(['desktop', 'mobile', 'tablet']);

const LOOK_CHOICES = Object.freeze({
  form: ['line', 'area', 'column'],
  color: ['brand', 'gray', 'engine'],
  size: ['s', 'm', 'l'],
  align: ['left', 'center'],
});
const LOOK_FLAGS = ['compare', 'legend', 'spark', 'hideDelta'];

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/i;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const HEX_RE = /^#[0-9a-f]{6}$/i;
const ENGINE_RE = /^[a-z0-9_]{1,40}$/;
const COUNTRY_RE = /^[a-z]{3}$/;
const COLUMN_RE = /^[a-z][a-z0-9._-]{0,59}$/i;
const ASSET_RE = new RegExp(ASSET.assetIdPattern);
const TEXT_LINK_RE = /\[[^\]\n]{1,200}\]\(\s*([a-z][a-z0-9+.-]*):/gi;
const SAFE_SCHEMES = new Set(['https', 'http', 'mailto']);

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isMetric = (k) => typeof k === 'string' && has(catalog.metrics, k);
const isDimension = (k) => typeof k === 'string' && has(catalog.dimensions, k);
const isPreset = (k) => typeof k === 'string' && has(catalog.presets, k);
const isCompare = (k) => typeof k === 'string' && has(catalog.compares, k);

class DashDocError extends Error {
  constructor(path, message) {
    super(message);
    this.name = 'DashDocError';
    this.status = 400;
    this.code = 'DASH_INVALID';
    this.path = path;
  }
}

function refuse(path, message) {
  throw new DashDocError(path, message);
}

/** Text without control characters (tab and line break stay), at most `max` characters, never cut inside a pair. */
function cleanText(value, max, { lines = false } = {}) {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  let out = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B-\u001F\u007F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '');
  if (!lines) out = out.replace(/\s+/g, ' ').trim();
  if (out.length > max) {
    out = out.slice(0, max);
    if (/[\uD800-\uDBFF]$/.test(out)) out = out.slice(0, -1);
  }
  return out;
}

/** "YYYY-MM-DD" that exists in the calendar. */
function isDay(value) {
  if (typeof value !== 'string' || !DAY_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** The address as written when it is http(s) or mailto and holds no sign-in data, else null. */
function safeLink(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  // eslint-disable-next-line no-control-regex
  if (!raw || raw.length > LIMITS.link || /[\u0000-\u0020\u007F]/.test(raw)) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol === 'mailto:') return url.pathname.includes('@') ? raw : null;
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  return url.hostname && !url.username && !url.password ? raw : null;
}

/** The id of a report image: the id itself, or our own path to it. */
function assetId(value) {
  if (typeof value !== 'string') return null;
  const id = value.startsWith(ASSET.assetPathPrefix) ? value.slice(ASSET.assetPathPrefix.length) : value;
  return ASSET_RE.test(id) ? id : null;
}

function wholeNumber(value, min, max, path, what) {
  if (!Number.isInteger(value) || value < min || value > max) refuse(path, `${what} must be a whole number from ${min} to ${max}.`);
  return value;
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1e12;
}

function cleanFilters(raw, path) {
  if (raw === undefined || raw === null) return null;
  if (!isObject(raw)) refuse(path, 'The filter is not valid.');
  const out = {};
  if (raw.engine) {
    if (typeof raw.engine !== 'string' || !ENGINE_RE.test(raw.engine)) refuse(`${path}.engine`, 'This AI engine is not known.');
    out.engine = raw.engine;
  }
  if (raw.device) {
    if (!DEVICES.includes(raw.device)) refuse(`${path}.device`, 'Choose desktop, mobile or tablet.');
    out.device = raw.device;
  }
  if (raw.country) {
    const country = typeof raw.country === 'string' ? raw.country.toLowerCase() : '';
    if (!COUNTRY_RE.test(country)) refuse(`${path}.country`, 'The country must be a code of three letters.');
    out.country = country;
  }
  return Object.keys(out).length ? out : null;
}

function cleanLook(raw, path) {
  if (raw === undefined || raw === null) return null;
  if (!isObject(raw)) refuse(path, 'The look is not valid.');
  const out = {};
  for (const [key, choices] of Object.entries(LOOK_CHOICES)) {
    if (raw[key] === undefined || raw[key] === null) continue;
    if (!choices.includes(raw[key])) refuse(`${path}.${key}`, 'This choice is not known.');
    out[key] = raw[key];
  }
  for (const key of LOOK_FLAGS) if (typeof raw[key] === 'boolean') out[key] = raw[key];
  if (raw.columns !== undefined && raw.columns !== null) {
    if (!Array.isArray(raw.columns)) refuse(`${path}.columns`, 'The columns are not valid.');
    const columns = [...new Set(raw.columns.filter((c) => typeof c === 'string' && COLUMN_RE.test(c)))].slice(0, 12);
    if (columns.length) out.columns = columns;
  }
  return Object.keys(out).length ? out : null;
}

function cleanGoal(raw, path) {
  if (raw === undefined || raw === null) return null;
  if (!isObject(raw) || !finite(raw.value)) refuse(path, 'A goal needs a number.');
  const out = { value: raw.value };
  if (raw.by) {
    if (!isDay(raw.by)) refuse(`${path}.by`, 'The date of the goal is not valid.');
    out.by = raw.by;
  }
  if (raw.start !== undefined && raw.start !== null) {
    if (!finite(raw.start)) refuse(`${path}.start`, 'The start of the goal must be a number.');
    out.start = raw.start;
  }
  return out;
}

function cleanTileText(raw, max, path) {
  const text = cleanText(raw, max, { lines: true });
  for (const m of text.matchAll(TEXT_LINK_RE)) {
    if (!SAFE_SCHEMES.has(m[1].toLowerCase())) refuse(path, 'A link must start with https://, http:// or mailto:');
  }
  return text;
}

/**
 * One tile. `strict` false leaves out metrics and a dimension that the
 * catalog does not know instead of refusing the tile.
 */
function cleanTile(raw, path = 'tile', { strict = true } = {}) {
  if (!isObject(raw)) refuse(path, 'This tile is not valid.');
  const type = raw.type;
  const isData = DATA_TYPES.has(type);
  if (!isData && !BASIC_TYPES.has(type)) refuse(`${path}.type`, 'This kind of tile is not known.');
  if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) refuse(`${path}.id`, 'A tile needs a valid id.');

  const x = wholeNumber(raw.x, 0, LIMITS.columns - 1, `${path}.x`, 'The column');
  const y = wholeNumber(raw.y, 0, LIMITS.maxRow, `${path}.y`, 'The row');
  const w = wholeNumber(raw.w, 1, LIMITS.columns, `${path}.w`, 'The width');
  const h = wholeNumber(raw.h, 1, LIMITS.maxHeight, `${path}.h`, 'The height');
  if (x + w > LIMITS.columns) refuse(`${path}.w`, 'The tile is wider than the page.');

  const tile = { id: raw.id, type, x, y, w, h };
  const title = cleanText(raw.title, LIMITS.title);
  if (title) tile.title = title;
  const note = cleanText(raw.note, LIMITS.note, { lines: true }).trim();
  if (note) tile.note = note;

  if (isData) {
    if (raw.metrics !== undefined && raw.metrics !== null) {
      if (!Array.isArray(raw.metrics)) refuse(`${path}.metrics`, 'The numbers of this tile are not valid.');
      const unknown = raw.metrics.findIndex((k) => !isMetric(k));
      if (unknown >= 0 && strict) refuse(`${path}.metrics.${unknown}`, 'This number is not known.');
      const metrics = [...new Set(raw.metrics.filter(isMetric))];
      if (metrics.length > LIMITS.metrics) {
        if (strict) refuse(`${path}.metrics`, `A tile can show up to ${LIMITS.metrics} numbers.`);
        metrics.length = LIMITS.metrics;
      }
      if (metrics.length) tile.metrics = metrics;
    }
    if (raw.dimension !== undefined && raw.dimension !== null && raw.dimension !== '') {
      if (isDimension(raw.dimension)) tile.dimension = raw.dimension;
      else if (strict) refuse(`${path}.dimension`, 'This way to split the numbers is not known.');
    }
    if (raw.limit !== undefined && raw.limit !== null) {
      if (!Number.isFinite(raw.limit)) refuse(`${path}.limit`, 'The number of rows is not valid.');
      tile.limit = Math.min(LIMITS.rows, Math.max(1, Math.round(raw.limit)));
    }
    const filters = cleanFilters(raw.filters, `${path}.filters`);
    if (filters) tile.filters = filters;
    if (raw.range !== undefined && raw.range !== null) {
      if (!isPreset(raw.range)) refuse(`${path}.range`, 'These dates are not known.');
      tile.range = raw.range;
    }
    const goal = cleanGoal(raw.goal, `${path}.goal`);
    if (goal) tile.goal = goal;
  }
  const look = cleanLook(raw.look, `${path}.look`);
  if (look) tile.look = look;

  if (type === 'heading' || type === 'text') {
    tile.text = cleanTileText(raw.text, type === 'heading' ? LIMITS.heading : LIMITS.text, `${path}.text`);
  }
  if (type === 'image' && raw.assetId) {
    const id = assetId(raw.assetId);
    if (!id) refuse(`${path}.assetId`, 'Choose a picture from the image library.');
    tile.assetId = id;
  }
  return tile;
}

function cleanMark(raw, path) {
  if (!isObject(raw)) refuse(path, 'This note is not valid.');
  if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) refuse(`${path}.id`, 'A note needs a valid id.');
  if (!isDay(raw.date)) refuse(`${path}.date`, 'The date of the note is not valid.');
  const mark = { id: raw.id, date: raw.date, text: cleanText(raw.text, LIMITS.markText) };
  if (raw.link) {
    const link = safeLink(raw.link);
    if (!link) refuse(`${path}.link`, 'A link must start with https://, http:// or mailto:');
    mark.link = link;
  }
  return mark;
}

function cleanTheme(raw, path) {
  const v = isObject(raw) ? raw : {};
  if (v.accent && (typeof v.accent !== 'string' || !HEX_RE.test(v.accent))) refuse(`${path}.accent`, 'The color must look like #2B5BE8.');
  if (v.logo !== undefined && v.logo !== null && !['agency', 'client', 'both', 'none'].includes(v.logo)) refuse(`${path}.logo`, 'This logo choice is not known.');
  if (v.header !== undefined && v.header !== null && !['plain', 'brand'].includes(v.header)) refuse(`${path}.header`, 'This header is not known.');
  const theme = { accent: v.accent ? v.accent.toUpperCase() : null, logo: v.logo || 'agency', header: v.header || 'plain' };
  if (v.clientLogo) {
    const id = assetId(v.clientLogo);
    if (!id) refuse(`${path}.clientLogo`, 'Choose a logo from the image library.');
    theme.clientLogo = id;
  }
  return theme;
}

function cleanDefaults(raw, path) {
  const v = isObject(raw) ? raw : {};
  if (v.range !== undefined && v.range !== null && !isPreset(v.range)) refuse(`${path}.range`, 'These dates are not known.');
  if (v.compare !== undefined && v.compare !== null && !isCompare(v.compare)) refuse(`${path}.compare`, 'This comparison is not known.');
  return { range: v.range || '28d', compare: v.compare || 'previous' };
}

function flag(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function build(raw, { strict }) {
  /** Strict: the error goes up. Reading: the item is left out. */
  const keep = (fn) => {
    if (strict) return fn();
    try {
      return fn();
    } catch (err) {
      if (err instanceof DashDocError) return null;
      throw err;
    }
  };

  const rawTabs = Array.isArray(raw.tabs) ? raw.tabs : [];
  if (raw.tabs !== undefined && !Array.isArray(raw.tabs) && strict) refuse('tabs', 'The pages are not valid.');
  if (rawTabs.length > LIMITS.tabs && strict) refuse('tabs', `A dashboard can have up to ${LIMITS.tabs} pages.`);

  const ids = new Set();
  const takeId = (id, path) => {
    if (ids.has(id)) refuse(path, 'Two parts of this dashboard have the same id.');
    ids.add(id);
  };

  const tabs = [];
  let tileCount = 0;
  rawTabs.slice(0, LIMITS.tabs).forEach((rawTab, t) => {
    const path = `tabs.${t}`;
    const tab = keep(() => {
      if (!isObject(rawTab)) refuse(path, 'This page is not valid.');
      if (typeof rawTab.id !== 'string' || !ID_RE.test(rawTab.id)) refuse(`${path}.id`, 'A page needs a valid id.');
      takeId(rawTab.id, `${path}.id`);
      return { id: rawTab.id, name: cleanText(rawTab.name, LIMITS.tabName) || `Page ${t + 1}`, tiles: [] };
    });
    if (!tab) return;
    const rawTiles = Array.isArray(rawTab.tiles) ? rawTab.tiles : [];
    if (rawTab.tiles !== undefined && !Array.isArray(rawTab.tiles) && strict) refuse(`${path}.tiles`, 'The tiles are not valid.');
    if (rawTiles.length > LIMITS.tilesPerTab && strict) refuse(`${path}.tiles`, `A page can have up to ${LIMITS.tilesPerTab} tiles.`);
    rawTiles.slice(0, LIMITS.tilesPerTab).forEach((rawTile, i) => {
      const tilePath = `${path}.tiles.${i}`;
      if (tileCount >= LIMITS.tiles) {
        if (strict) refuse(tilePath, `A dashboard can have up to ${LIMITS.tiles} tiles.`);
        return;
      }
      const tile = keep(() => {
        const clean = cleanTile(rawTile, tilePath, { strict });
        takeId(clean.id, `${tilePath}.id`);
        return clean;
      });
      if (!tile) return;
      tab.tiles.push(tile);
      tileCount += 1;
    });
    tabs.push(tab);
  });
  if (tabs.length === 0) tabs.push({ id: 'overview', name: 'Overview', tiles: [] });

  const rawMarks = Array.isArray(raw.marks) ? raw.marks : [];
  if (rawMarks.length > LIMITS.marks && strict) refuse('marks', `A dashboard can have up to ${LIMITS.marks} notes.`);
  const markIds = new Set();
  const marks = [];
  rawMarks.slice(0, LIMITS.marks).forEach((rawMark, i) => {
    const mark = keep(() => {
      const clean = cleanMark(rawMark, `marks.${i}`);
      if (markIds.has(clean.id)) refuse(`marks.${i}.id`, 'Two notes have the same id.');
      markIds.add(clean.id);
      return clean;
    });
    if (mark) marks.push(mark);
  });

  const viewer = isObject(raw.viewer) ? raw.viewer : {};
  const autoMarks = isObject(raw.autoMarks) ? raw.autoMarks : {};
  return {
    v: 1,
    tabs,
    theme: keep(() => cleanTheme(raw.theme, 'theme')) || cleanTheme(null, 'theme'),
    defaults: keep(() => cleanDefaults(raw.defaults, 'defaults')) || cleanDefaults(null, 'defaults'),
    viewer: { dates: flag(viewer.dates, true), compare: flag(viewer.compare, true), filters: flag(viewer.filters, true) },
    marks,
    autoMarks: { published: flag(autoMarks.published, true) },
  };
}

/** The clean document, or a DashDocError (400 DASH_INVALID). */
function cleanDoc(raw) {
  if (!isObject(raw)) refuse('', 'The dashboard is not valid.');
  if (raw.v !== undefined && raw.v !== 1) refuse('v', 'This dashboard comes from a newer version. Reload the page.');
  const doc = build(raw, { strict: true });
  if (JSON.stringify(doc).length > LIMITS.chars) refuse('', 'This dashboard is too large. Remove some tiles or shorten some texts.');
  return doc;
}

/** The stored document as this version reads it. Never throws. */
function readDoc(raw) {
  return build(isObject(raw) ? raw : {}, { strict: false });
}

/** An empty dashboard with one page. */
function blankDoc() {
  return build({}, { strict: false });
}

/** Unsaved tiles of the editor or the gallery: the same rules as a page. */
function cleanTiles(raw) {
  if (!Array.isArray(raw)) refuse('tiles', 'The tiles are not valid.');
  return build({ tabs: [{ id: 'unsaved', tiles: raw }] }, { strict: true }).tabs[0].tiles;
}

function eachTile(doc, fn) {
  for (const tab of doc.tabs) for (const tile of tab.tiles) fn(tile, tab);
}

/** A tile with a time line: marks are drawn on it. */
function isTimeTile(tile) {
  return tile.type === 'trend' || ((tile.type === 'stacked' || tile.type === 'bars') && (!tile.dimension || tile.dimension === 'date'));
}

/** Image ids the document shows: image tiles and the client logo. */
function assetIds(doc) {
  const out = new Set();
  eachTile(doc, (tile) => { if (tile.assetId) out.add(tile.assetId); });
  if (doc.theme.clientLogo) out.add(doc.theme.clientLogo);
  return out;
}

/**
 * What a client's browser gets. Notes are written for the client. Marks cross
 * only when a tile shows them, and never an unfinished one.
 */
function publicDoc(raw) {
  const doc = readDoc(raw);
  let showsMarks = false;
  eachTile(doc, (tile) => { if (tile.type === 'marks' || isTimeTile(tile)) showsMarks = true; });
  return { ...doc, marks: showsMarks ? doc.marks.filter((m) => m.text) : [] };
}

/** The first page as a small picture: kinds and places only. */
function layoutPreview(doc) {
  const first = doc.tabs[0];
  return first ? first.tiles.map(({ id, type, x, y, w, h }) => ({ id, type, x, y, w, h })) : [];
}

/** True when both documents are the same. Clean documents always have the same key order. */
function sameDoc(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

module.exports = {
  LIMITS,
  PRESETS,
  COMPARES,
  DEVICES,
  DATA_TYPES,
  ENGINE_RE,
  COUNTRY_RE,
  DashDocError,
  cleanDoc,
  readDoc,
  blankDoc,
  cleanTile,
  cleanTiles,
  publicDoc,
  layoutPreview,
  assetIds,
  isTimeTile,
  sameDoc,
  cleanText,
  safeLink,
  isDay,
  isMetric,
  isDimension,
  isPreset,
  isCompare,
};
