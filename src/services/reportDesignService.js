/**
 * Report Builder designs (feat/report-builder): the sanitizer and the CRUD
 * helpers behind /api/workspace/:workspaceNumber/report-designs.
 *
 * sanitizeDoc is an EXACT port of the frontend normalizeDoc
 * (suparank/components/report-builder/spec.ts). Both are driven by the same
 * widget spec: src/config/reportWidgetSpec.json is a byte-identical copy of
 * the frontend's widgetSpec.json. Same input, same output, rule for rule, so
 * a doc the editor normalized is stored exactly as sent. The rules are
 * lenient on purpose: a bad prop falls back to its default, an unknown widget
 * is dropped, nothing rejects the whole doc. They are deterministic (no
 * random ids). tests/fixtures/reportDesignParity.json pins the parity: the
 * frontend tests assert normalizeDoc(input) deep-equals the expected output
 * this file produced. When the two ever disagree, spec.ts is the source of
 * truth.
 *
 * Designs are layouts only. Rendering a design reads the workspace's
 * ReportSnapshot, never an AI model or a paid API, so every route here is
 * free (no credit gate).
 *
 * Errors carry err.status (+ err.code) like reportService; the controller
 * maps them to JSON.
 */

const crypto = require('crypto');
const mongoose = require('mongoose');
const ReportDesign = require('../models/ReportDesign');
const ReportSnapshot = require('../models/ReportSnapshot');
const OrgReportTemplate = require('../models/OrgReportTemplate');
const SPEC = require('../config/reportWidgetSpec.json');

const FORMATS = SPEC.formats;
const DEFAULT_FORMAT = SPEC.defaultFormat;
const LIMITS = SPEC.limits;
const DEFAULT_FONT = SPEC.defaultFont;
const WIDGET_SPECS = SPEC.widgets;
/**
 * The doc features the current editor keeps, as a level (the frontend's
 * EDITOR_SCHEMA, from the same spec file). 2 = the canvas upgrade.
 */
const EDITOR_SCHEMA = SPEC.editorSchema;

const COLOR_RE = new RegExp(SPEC.colorPattern);
const ID_RE = new RegExp(SPEC.limits.idPattern);
const HEX_RE = /^#[0-9A-Fa-f]{6}$/;

/** Starters a design can be cloned from (frontend TemplateKey). */
const TEMPLATE_KEYS = ['seo-monthly', 'ai-visibility', 'executive-summary', 'blank'];

function _hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

// ─── Spec helpers (mirror spec.ts) ──────────────────────────────

function pageSize(format) {
  const f = _hasOwn(FORMATS, format) ? FORMATS[format] : FORMATS[DEFAULT_FORMAT];
  return { width: f.width, height: f.height };
}

function isWidgetType(t) {
  return typeof t === 'string' && _hasOwn(WIDGET_SPECS, t);
}

function isColorValue(v) {
  return typeof v === 'string' && COLOR_RE.test(v);
}

function isValidId(v) {
  return typeof v === 'string' && ID_RE.test(v);
}

function _enumValues(spec) {
  if (spec.valuesFrom === 'metrics') return SPEC.metrics;
  return spec.values || [];
}

// ─── Prop sanitizing ────────────────────────────────────────────

function _clampInt(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function sanitizeProp(spec, value) {
  switch (spec.kind) {
    case 'string':
    case 'text':
      return typeof value === 'string' ? value.slice(0, spec.max) : spec.default;
    case 'enum': {
      const values = _enumValues(spec);
      return typeof value === 'string' && values.includes(value) ? value : spec.default;
    }
    case 'bool':
      return typeof value === 'boolean' ? value : spec.default;
    case 'int':
      return typeof value === 'number' && Number.isFinite(value)
        ? _clampInt(Math.round(value), spec.min, spec.max)
        : spec.default;
    case 'color':
      return isColorValue(value) ? value : spec.default;
    case 'url': {
      if (typeof value !== 'string') return spec.default;
      const v = value.trim();
      if (v === '') return '';
      if (v.length > spec.max) return spec.default;
      return v.startsWith('https://') ? v : spec.default;
    }
    case 'enumArray': {
      if (!Array.isArray(value)) return [...spec.default];
      const values = _enumValues(spec);
      const seen = new Set();
      const out = [];
      for (const item of value) {
        if (typeof item === 'string' && values.includes(item) && !seen.has(item)) {
          seen.add(item);
          out.push(item);
        }
      }
      const capped = out.slice(0, spec.max);
      return capped.length < spec.min ? [...spec.default] : capped;
    }
    default:
      return undefined;
  }
}

function sanitizeProps(type, props) {
  const spec = WIDGET_SPECS[type];
  const src = props && typeof props === 'object' && !Array.isArray(props) ? props : {};
  const out = {};
  for (const [key, p] of Object.entries(spec.props)) {
    out[key] = sanitizeProp(p, src[key]);
  }
  return out;
}

// ─── Geometry ───────────────────────────────────────────────────

function _toInt(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : fallback;
}

/** Clamp a block's box inside the page, honoring the type's minimum size. */
function clampBox(type, box, format) {
  const { width: W, height: H } = pageSize(format);
  const s = WIDGET_SPECS[type];
  const minW = Math.min(s.minW, W);
  const minH = Math.min(s.minH, H);
  const w = _clampInt(_toInt(box.w, s.defaultW), minW, W);
  const h = _clampInt(_toInt(box.h, s.defaultH), minH, H);
  const x = _clampInt(_toInt(box.x, 0), 0, W - w);
  const y = _clampInt(_toInt(box.y, 0), 0, H - h);
  return { x, y, w, h };
}

// ─── Doc normalizer ─────────────────────────────────────────────

function emptyPage(id = 'p1') {
  return { id, name: '', background: 'white', blocks: [] };
}

function emptyDoc(format = DEFAULT_FORMAT) {
  return { schemaVersion: 1, format, theme: { accent: null, font: DEFAULT_FONT }, pages: [emptyPage()] };
}

function _uniqueId(candidate, fallback, used) {
  let id = isValidId(candidate) && !used.has(candidate) ? candidate : fallback;
  let n = 2;
  while (used.has(id)) {
    id = `${fallback}_${n}`;
    n += 1;
  }
  used.add(id);
  return id;
}

function _normalizeTheme(theme) {
  const t = theme && typeof theme === 'object' ? theme : {};
  const accent = typeof t.accent === 'string' && HEX_RE.test(t.accent) ? t.accent.toUpperCase() : null;
  const font = typeof t.font === 'string' && SPEC.fonts.includes(t.font) ? t.font : DEFAULT_FONT;
  return { accent, font };
}

/**
 * A block's layer name (frontend normalizeBlockName): a string sliced to
 * blockNameMax, or null (key omitted) when it is not a string or the slice
 * is ''. Not trimmed, so sanitizing a stored name is idempotent.
 */
function sanitizeBlockName(v) {
  if (typeof v !== 'string') return null;
  const name = v.slice(0, LIMITS.blockNameMax);
  return name === '' ? null : name;
}

/**
 * Page ruler guides (frontend normalizeGuides, rule 7): entries that are
 * objects with axis 'x'|'y' and a finite number pos; pos rounded and clamped
 * to the page ([0, width] for x, [0, height] for y); exact duplicates (same
 * axis and pos) dropped, first wins; the first maxGuidesPerPage kept. []
 * when none survive (sanitizeDoc then omits the key).
 */
function sanitizeGuides(input, format) {
  if (!Array.isArray(input)) return [];
  const { width: W, height: H } = pageSize(format);
  const out = [];
  const seen = new Set();
  for (const raw of input) {
    if (out.length >= LIMITS.maxGuidesPerPage) break;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const axis = raw.axis;
    if (axis !== 'x' && axis !== 'y') continue;
    if (typeof raw.pos !== 'number' || !Number.isFinite(raw.pos)) continue;
    const pos = _clampInt(Math.round(raw.pos), 0, axis === 'x' ? W : H);
    const key = `${axis}:${pos}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ axis, pos });
  }
  return out;
}

/**
 * Rule 6 (frontend dropLoneGroupIds): remove, in place, the groupId of every
 * block whose group has fewer than 2 members among `blocks` (one page).
 */
function _dropLoneGroupIds(blocks) {
  const counts = new Map();
  for (const b of blocks) {
    if (b.groupId !== undefined) counts.set(b.groupId, (counts.get(b.groupId) || 0) + 1);
  }
  for (const b of blocks) {
    if (b.groupId !== undefined && (counts.get(b.groupId) || 0) < 2) delete b.groupId;
  }
}

/**
 * Normalize any input into a valid ReportDoc. Rule for rule the frontend
 * normalizeDoc (spec.ts):
 *  1. non-object -> emptyDoc(); schemaVersion is always 1
 *  2. format must be a known key, else defaultFormat
 *  3. theme.accent: "#RRGGBB" (uppercased) or null; theme.font in fonts else defaultFont
 *  4. pages: first maxPages entries that are objects; page id valid and
 *     unique else "p<index+1>" (suffix _2, _3... on collision); name string
 *     sliced to pageNameMax else ""; background a color value else "white"
 *  5. blocks: objects with a known type, in order, until maxBlocksPerPage on
 *     the page or maxBlocksTotal overall; id valid and unique across the doc
 *     else "b<page+1>_<n>" where n = 1 + blocks already KEPT on this page
 *     (same suffix rule); box via clampBox (w, h, then x, y); locked only
 *     when === true (the key is omitted otherwise); props via sanitizeProps
 *     (unknown keys dropped, bad values -> defaults); hidden only when
 *     === true; name via sanitizeBlockName (omitted when ''); groupId only
 *     when isValidId. Key order: id, type, x, y, w, h, props, locked?,
 *     hidden?, name?, groupId?
 *  6. groups are page-scoped: once every block of the page is kept, a
 *     groupId held by fewer than 2 kept blocks of that page is removed
 *  7. page guides via sanitizeGuides, the key omitted when empty. Page key
 *     order: id, name, background, blocks, guides?
 *  8. zero pages -> one empty page "p1"
 */
function sanitizeDoc(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return emptyDoc();
  const src = input;
  const format =
    typeof src.format === 'string' && _hasOwn(FORMATS, src.format) ? src.format : DEFAULT_FORMAT;
  const theme = _normalizeTheme(src.theme);

  const rawPages = Array.isArray(src.pages) ? src.pages : [];
  const pageIds = new Set();
  const blockIds = new Set();
  let totalBlocks = 0;
  const pages = [];

  for (const rawPage of rawPages) {
    if (pages.length >= LIMITS.maxPages) break;
    if (!rawPage || typeof rawPage !== 'object' || Array.isArray(rawPage)) continue;
    const p = rawPage;
    const pageIndex = pages.length;
    const id = _uniqueId(p.id, `p${pageIndex + 1}`, pageIds);
    const name = typeof p.name === 'string' ? p.name.slice(0, LIMITS.pageNameMax) : '';
    const background = isColorValue(p.background) ? p.background : 'white';

    const blocks = [];
    const rawBlocks = Array.isArray(p.blocks) ? p.blocks : [];
    for (const rawBlock of rawBlocks) {
      if (blocks.length >= LIMITS.maxBlocksPerPage || totalBlocks >= LIMITS.maxBlocksTotal) break;
      if (!rawBlock || typeof rawBlock !== 'object' || Array.isArray(rawBlock)) continue;
      const b = rawBlock;
      if (!isWidgetType(b.type)) continue;
      const type = b.type;
      const bid = _uniqueId(b.id, `b${pageIndex + 1}_${blocks.length + 1}`, blockIds);
      const box = clampBox(type, { x: b.x, y: b.y, w: b.w, h: b.h }, format);
      const block = { id: bid, type, ...box, props: sanitizeProps(type, b.props) };
      if (b.locked === true) block.locked = true;
      if (b.hidden === true) block.hidden = true;
      const blockName = sanitizeBlockName(b.name);
      if (blockName !== null) block.name = blockName;
      if (isValidId(b.groupId)) block.groupId = b.groupId;
      blocks.push(block);
      totalBlocks += 1;
    }
    _dropLoneGroupIds(blocks);
    const page = { id, name, background, blocks };
    const guides = sanitizeGuides(p.guides, format);
    if (guides.length > 0) page.guides = guides;
    pages.push(page);
  }

  if (pages.length === 0) pages.push(emptyPage('p1'));
  return { schemaVersion: 1, format, theme, pages };
}

/**
 * The logged-out view of a sanitized doc (public link and PDF): hidden
 * blocks are dropped, and every editor-only label is removed: block `name`
 * and `groupId`, page `guides`, and page names (blanked to '', the default,
 * so rendering does not change). Pages are an allowlist (id, name,
 * background, blocks). Returns a new doc; `doc` is not mutated.
 */
function publicDoc(doc) {
  return {
    ...doc,
    pages: doc.pages.map((p) => ({
      id: p.id,
      name: '',
      background: p.background,
      blocks: p.blocks.filter((b) => b.hidden !== true).map(_publicBlock),
    })),
  };
}

function _publicBlock(b) {
  const out = { ...b };
  delete out.name;
  delete out.groupId;
  return out;
}

/** JSON size check on a sanitized doc (the frontend runs the same check). */
function docTooLarge(doc) {
  return JSON.stringify(doc).length > LIMITS.maxDocBytes;
}

/**
 * sha1 of the doc's JSON, as stored. Agency templates keep it as docSig (a
 * doc write bumps docVersion only when it changes), and a linked design keeps
 * the signature of the doc written at its last sync (orgTemplateDocSig): the
 * design has local edits when its stored doc no longer hashes to it. Stored
 * docs are sanitizeDoc output (fixed key order, JSON-only values) and Mongo
 * keeps key order, so the same doc always hashes the same.
 */
function docSignature(doc) {
  return crypto.createHash('sha1').update(JSON.stringify(doc === undefined ? null : doc)).digest('hex');
}

/**
 * sha1 of what a client is shown: publicDoc of the sanitized doc (no hidden
 * blocks, no layer names, group ids, guides or page names), without `locked`
 * either (an editor-only flag). Edits no client can see (a ruler guide, a
 * layer name, a group, a lock, a page rename) keep it; anything that changes
 * a client's pages changes it. Re-sanitizing first makes it the same for a
 * doc stored before a spec change and the same layout saved after it. The
 * monthly email's approval binds to it, so editor-only edits do not send an
 * approved email back to review.
 */
function publicSignature(doc) {
  const pub = publicDoc(sanitizeDoc(doc));
  // publicDoc made fresh block objects: deleting here touches nothing else.
  for (const p of pub.pages) for (const b of p.blocks) delete b.locked;
  return docSignature(pub);
}

// ─── Canvas upgrade: outdated editors and pre-upgrade signatures ──

/**
 * Props the canvas upgrade (editor schema 2) appended to existing widgets,
 * in spec order; their defaults come from the spec. An editor from before
 * the upgrade sends these widgets without them (its normalizer writes only
 * the props it knows); a schema 2 editor always sends all of them.
 */
const CANVAS_PROPS = {
  shape: ['kind', 'stroke', 'strokeWidth', 'shadow'],
  divider: ['lineStyle', 'arrow'],
  text: ['weight'],
  image: ['opacity'],
};

function _canvasPropIsDefault(type, key, value) {
  return value === WIDGET_SPECS[type].props[key].default;
}

/**
 * True when a SANITIZED doc uses anything an editor from before the canvas
 * upgrade drops on its next save: a page guide; a hidden, named or grouped
 * block; an icon; text in the "xl" size; an appended prop away from its
 * default (an ellipse, a border or its color, a shadow, a dashed line, an
 * arrow, a text weight, a faded image).
 */
function usesCanvasFeatures(doc) {
  for (const p of doc.pages) {
    if (Array.isArray(p.guides) && p.guides.length > 0) return true;
    for (const b of p.blocks) {
      if (b.hidden === true || b.name !== undefined || b.groupId !== undefined) return true;
      if (b.type === 'icon') return true;
      if (b.type === 'text' && b.props.size === 'xl') return true;
      for (const key of CANVAS_PROPS[b.type] || []) {
        if (!_canvasPropIsDefault(b.type, key, b.props[key])) return true;
      }
    }
  }
  return false;
}

/**
 * True when a write's RAW doc shows it came from a schema 2 editor: it holds
 * shapes, dividers, texts or images, and every one of them carries all the
 * props the upgrade appended. False for an older editor, and also when the
 * doc has none of those widgets (it tells nothing then).
 */
function _sentByCanvasEditor(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.pages)) return false;
  let seen = false;
  for (const p of raw.pages) {
    if (!p || typeof p !== 'object' || !Array.isArray(p.blocks)) continue;
    for (const b of p.blocks) {
      if (!b || typeof b !== 'object' || typeof b.type !== 'string' || !_hasOwn(CANVAS_PROPS, b.type)) continue;
      const props = b.props && typeof b.props === 'object' && !Array.isArray(b.props) ? b.props : null;
      if (!props || CANVAS_PROPS[b.type].some((k) => !_hasOwn(props, k))) return false;
      seen = true;
    }
  }
  return seen;
}

/**
 * True when the editor behind a doc write keeps the canvas features: the
 * body says `editorSchema` >= EDITOR_SCHEMA (the frontend sends it), or the
 * doc itself shows it (_sentByCanvasEditor). Such a write is never refused.
 */
function writerKeepsCanvas(rawDoc, editorSchema) {
  return (Number.isInteger(editorSchema) && editorSchema >= EDITOR_SCHEMA) || _sentByCanvasEditor(rawDoc);
}

/**
 * The guard against outdated editors (a tab opened before the canvas
 * upgrade deployed, or a rolled back frontend): true when the write must be
 * refused because it would drop canvas features the stored doc uses. Hidden
 * drafts would then reach the client's link and PDF, and icons, groups,
 * layer names, guides and new styles would be deleted, with no error.
 * Refused: a writer not known to keep them (writerKeepsCanvas) whose
 * sanitized doc uses no canvas feature while the stored doc uses one (an
 * older editor can produce none). A design or template without canvas
 * features stays writable by older editors.
 * `storedDoc` as read from the DB, `rawDoc` the body's doc, `cleanDoc` its
 * sanitizeDoc output.
 */
function isOutdatedEditorWrite(storedDoc, rawDoc, cleanDoc, editorSchema) {
  if (writerKeepsCanvas(rawDoc, editorSchema)) return false;
  return !usesCanvasFeatures(cleanDoc) && usesCanvasFeatures(sanitizeDoc(storedDoc));
}

/**
 * 409 for a refused outdated write, with the stored version like a
 * version_conflict. Editors from before the upgrade show their "changed in
 * another tab" banner with Reload for any 409, and Reload loads the current
 * editor. `noun`: "report" or "template".
 */
function editorOutdatedError(version, noun = 'report') {
  const err = _error(409, `This ${noun} was saved by a newer version of the editor. Reload the page to keep editing.`, 'editor_outdated');
  err.version = typeof version === 'number' ? version : 1;
  return err;
}

/**
 * A sanitized doc as the sanitizer wrote it before the canvas upgrade: the
 * props the upgrade appended are removed where they hold their defaults (a
 * new object; `doc` is not mutated). Everything else stays: a doc that uses
 * hidden blocks, names, groups, guides, icons or styled props can never
 * match a pre-upgrade signature, and should not.
 */
function preCanvasDoc(doc) {
  return {
    ...doc,
    pages: doc.pages.map((p) => ({
      ...p,
      blocks: p.blocks.map((b) => {
        const keys = CANVAS_PROPS[b.type];
        if (!keys) return b;
        const props = { ...b.props };
        for (const k of keys) if (_canvasPropIsDefault(b.type, k, props[k])) delete props[k];
        return { ...b, props };
      }),
    })),
  };
}

// ─── Serialization ──────────────────────────────────────────────

/**
 * Fields the Reports home needs; `doc.pages.id` is enough to count pages.
 * The agency-template link rides along (orgTemplateDocSig is only read when
 * listDesigns works out local edits for linked designs).
 */
const SUMMARY_PROJECTION =
  'name templateKey isDefault version createdAt updatedAt doc.format doc.pages.id orgTemplateId orgTemplateDocVersion ' +
  'noteSync published.period published.at published.version templateUndo.toVersion templateUndo.at';

// ─── Notes, publish state (crq C3/C4, H3) ───────────────────────

/** Max characters of a report note (same cap as the shared month note). */
const NOTE_MAX = 1500;
const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function isValidPeriod(period) {
  return typeof period === 'string' && PERIOD_RE.test(period);
}

/** 'YYYY-MM' of `now` (UTC), the month in progress. */
function _currentPeriod(now = new Date()) {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** True when the month has not started yet (UTC). */
function isFuturePeriod(period, now = new Date()) {
  return isValidPeriod(period) && period > _currentPeriod(now);
}

/** '2026-11' -> 'November 2026'. */
function periodLabel(period) {
  if (!isValidPeriod(period)) return String(period || '');
  const [y, m] = period.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/** A design's own notes as a clean { period: text } map (valid periods, non-empty strings). */
function _cleanNotes(notes) {
  const out = {};
  if (!notes || typeof notes !== 'object' || Array.isArray(notes)) return out;
  for (const [period, text] of Object.entries(notes)) {
    if (isValidPeriod(period) && typeof text === 'string' && text !== '') out[period] = text;
  }
  return out;
}

/** noteSync as it applies: absent (a design from before per-report notes) = true. */
function _noteSyncOf(design) {
  return !design || design.noteSync !== false;
}

/**
 * The note a design shows for `period` (sync, pure): the workspace's shared
 * month note (snapshot.data.commentary) while noteSync is on or absent, else
 * the design's own note for the month. '' when none. A null design (the
 * classic layout) shows the shared note.
 */
function effectiveNote(design, period, snapshot) {
  if (_noteSyncOf(design)) {
    const c = snapshot && snapshot.data ? snapshot.data.commentary : null;
    return typeof c === 'string' ? c : '';
  }
  const notes = design.notes && typeof design.notes === 'object' && !Array.isArray(design.notes) ? design.notes : {};
  const own = isValidPeriod(period) && _hasOwn(notes, period) ? notes[period] : null;
  return typeof own === 'string' ? own : '';
}

function _iso(d) {
  if (!d) return null;
  const t = new Date(d);
  return Number.isFinite(t.getTime()) ? t.toISOString() : null;
}

/**
 * The API `published` of a design, or null. `doc` (the design's sanitized
 * doc, full designs only) adds the published note and layoutChanged (the
 * client-visible pages differ from what was published).
 */
function _serializePublished(published, doc) {
  if (!published || typeof published !== 'object' || !isValidPeriod(published.period)) return null;
  const out = {
    period: published.period,
    at: _iso(published.at),
    version: typeof published.version === 'number' ? published.version : 1,
  };
  if (doc) {
    out.note = typeof published.note === 'string' ? published.note : '';
    out.layoutChanged = publicSignature(doc) !== publicSignature(published.doc);
  }
  return out;
}

/** The API `templateUndo`: { toVersion, at } while an undo is possible, else null. */
function _serializeTemplateUndo(d) {
  const u = d && d.templateUndo;
  if (!u || typeof u !== 'object' || !Number.isInteger(u.toVersion)) return null;
  const version = typeof d.version === 'number' ? d.version : 1;
  if (u.toVersion !== version) return null;
  return { toVersion: u.toVersion, at: _iso(u.at) };
}

/**
 * Format and page count of a stored doc WITHOUT sanitizing it (works on a
 * summary projection), with the same fallbacks sanitizeDoc applies.
 */
function docShape(rawDoc) {
  const raw = rawDoc && typeof rawDoc === 'object' && !Array.isArray(rawDoc) ? rawDoc : null;
  const format = raw && typeof raw.format === 'string' && _hasOwn(FORMATS, raw.format) ? raw.format : DEFAULT_FORMAT;
  const pages = raw && Array.isArray(raw.pages)
    ? raw.pages.filter((p) => p && typeof p === 'object' && !Array.isArray(p))
    : [];
  return { format, pageCount: Math.max(1, Math.min(pages.length, LIMITS.maxPages)) };
}

/**
 * True when a linked design's stored doc differs from the doc written at its
 * last template sync. A linked design without a signature counts as edited
 * (unknown), so "Update from template" always warns before replacing it.
 *
 * A design synced before the canvas upgrade keeps a signature of a doc
 * without the props the upgrade appended. Saved again (or duplicated) with
 * the same layout, its doc now holds those props at their defaults, so it is
 * also compared in its pre-upgrade form (preCanvasDoc): only a real edit
 * counts. A later spec change that appends props needs the same treatment.
 */
function hasLocalEdits(d) {
  if (!d || typeof d.orgTemplateDocSig !== 'string') return true;
  if (docSignature(d.doc) === d.orgTemplateDocSig) return false;
  return docSignature(preCanvasDoc(sanitizeDoc(d.doc))) !== d.orgTemplateDocSig;
}

/** The API `orgTemplate` link: { id, docVersion, localEdits? } or null. */
function _serializeLink(d, localEdits) {
  if (!d || !d.orgTemplateId) return null;
  const link = {
    id: String(d.orgTemplateId),
    docVersion: Number.isInteger(d.orgTemplateDocVersion) ? d.orgTemplateDocVersion : 1,
  };
  if (typeof localEdits === 'boolean') link.localEdits = localEdits;
  return link;
}

/**
 * API shape (frontend ReportDesignSummary / ReportDesign). The doc is
 * re-sanitized on the way out (idempotent), so a design saved under an older
 * widget spec still renders. Without the doc, format and pageCount come
 * from the summary projection with the same fallbacks sanitizeDoc applies.
 *
 * `orgTemplate` is the agency-template link or null. With the doc, its
 * localEdits is computed from the stored doc; a summary carries it only when
 * the caller passes `localEdits` (listDesigns does, for linked designs).
 *
 * crq: every design carries noteSync (absent = true), published
 * ({ period, at, version } | null; full designs add note and layoutChanged)
 * and templateUndo ({ toVersion, at } | null, only while an undo is
 * possible; summaries too since wave 2, so the Reports home card can offer
 * "Undo update"). Full designs add notes ({ period: text }). `share`
 * (summaries, from listDesigns) is the design link's { active, expiresAt,
 * hasPassword } | null.
 */
function serializeDesign(d, { withDoc = false, localEdits, share } = {}) {
  const raw = d && d.doc && typeof d.doc === 'object' && !Array.isArray(d.doc) ? d.doc : null;
  let doc = null;
  let format;
  let pageCount;
  if (withDoc) {
    doc = sanitizeDoc(raw);
    format = doc.format;
    pageCount = doc.pages.length;
  } else {
    ({ format, pageCount } = docShape(raw));
  }
  const out = {
    id: String(d._id),
    name: typeof d.name === 'string' ? d.name : '',
    templateKey: typeof d.templateKey === 'string' ? d.templateKey : null,
    isDefault: d.isDefault === true,
    format,
    pageCount,
    version: typeof d.version === 'number' ? d.version : 1,
    createdAt: d.createdAt || null,
    updatedAt: d.updatedAt || null,
    orgTemplate: _serializeLink(d, withDoc && d.orgTemplateId ? hasLocalEdits(d) : localEdits),
    noteSync: _noteSyncOf(d),
    published: _serializePublished(d.published, withDoc ? doc : null),
    templateUndo: _serializeTemplateUndo(d),
  };
  if (withDoc) {
    out.notes = _cleanNotes(d.notes);
    out.doc = doc;
  }
  if (share !== undefined) out.share = share;
  return out;
}

// ─── CRUD ───────────────────────────────────────────────────────

function _error(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function _isId(v) {
  return mongoose.isObjectIdOrHexString(v);
}

function _notFound() {
  return _error(404, 'Design not found');
}

/** Trimmed name of 1..nameMax characters, or null. */
function _cleanName(name) {
  if (typeof name !== 'string') return null;
  const n = name.trim();
  return n.length >= 1 && n.length <= LIMITS.nameMax ? n : null;
}

function _nameError() {
  return _error(400, `Name must be 1 to ${LIMITS.nameMax} characters`);
}

function _tooLargeError() {
  return _error(413, 'This design is too large to save', 'doc_too_large');
}

function _capError() {
  return _error(
    422,
    `You can keep up to ${LIMITS.maxDesignsPerWorkspace} designs per workspace. Delete one to add another.`,
    'design_limit'
  );
}

/** An agency template that is missing, deleted, or not in this org. */
function _templateGone() {
  return _error(404, 'This template was deleted.', 'template_gone');
}

/**
 * The agency template `templateId` of `organizationId` (lean, with its doc),
 * or 404 template_gone. The org is the LIVE Workspace.organizationId of the
 * request (never a design's denormalized organizationId), so a template of
 * another org is never reachable, and a personal workspace (no org) has none.
 */
async function loadOrgTemplate(organizationId, templateId) {
  if (!organizationId || !_isId(organizationId) || !_isId(templateId)) throw _templateGone();
  const t = await OrgReportTemplate.findOne({ _id: templateId, organizationId }).lean();
  if (!t) throw _templateGone();
  return t;
}

/** Every block id of a sanitized doc, in doc order. */
function _blockIds(doc) {
  const out = [];
  for (const p of doc && Array.isArray(doc.pages) ? doc.pages : []) {
    for (const b of Array.isArray(p.blocks) ? p.blocks : []) out.push(b.id);
  }
  return out;
}

/**
 * { blockId: sha1 } of a sanitized doc's blocks (crq wave 2): each block
 * hashed like docSignature hashes a doc, i.e. its JSON as sanitizeDoc writes
 * it (fixed key order: id, type, position, size, props, then the flags). The
 * page it sits on is not part of it. `onlyIds` (optional) keeps those ids
 * only. Built with Object.fromEntries so every valid id (even "__proto__")
 * is an own key; read it with _baseSig.
 */
function blockSignatures(doc, onlyIds = null) {
  const keep = Array.isArray(onlyIds) ? new Set(onlyIds) : null;
  const entries = [];
  for (const p of doc && Array.isArray(doc.pages) ? doc.pages : []) {
    for (const b of Array.isArray(p.blocks) ? p.blocks : []) {
      if (!keep || keep.has(b.id)) entries.push([b.id, docSignature(b)]);
    }
  }
  return Object.fromEntries(entries);
}

function _isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/** The stored sync signature of block `id`, or null (unknown). */
function _baseSig(sigs, id) {
  if (!_isPlainObject(sigs) || !_hasOwn(sigs, id)) return null;
  return typeof sigs[id] === 'string' ? sigs[id] : null;
}

/**
 * The link fields of a design synced to `template` with `doc` (the doc
 * written). `templateDoc` (default `doc`) is the template's sanitized doc
 * at this sync: its block ids are kept (orgTemplateBlockIds), so the next
 * keepLocal update can tell a block the agency added in the report from one
 * the template has since removed, and so are its block signatures
 * (orgTemplateBlockSigs), so it can tell who changed a template widget since.
 */
function _linkFields(template, doc, templateDoc = doc) {
  return {
    orgTemplateId: template._id,
    orgTemplateDocVersion: Number.isInteger(template.docVersion) ? template.docVersion : 1,
    orgTemplateDocSig: docSignature(doc),
    orgTemplateBlockIds: _blockIds(templateDoc),
    orgTemplateBlockSigs: blockSignatures(templateDoc),
  };
}

const UNLINKED = {
  orgTemplateId: null,
  orgTemplateDocVersion: null,
  orgTemplateDocSig: null,
  orgTemplateBlockIds: null,
  orgTemplateBlockSigs: null,
};

/**
 * Unlink every design from a template (template deleted). No version bump and
 * no updatedAt change: the layout did not change, and bumping would hand an
 * editor open on a linked design a false 409. Returns how many were unlinked.
 */
async function unlinkTemplate(templateId) {
  if (!_isId(templateId)) return 0;
  const res = await ReportDesign.updateMany(
    { orgTemplateId: templateId },
    { $set: { ...UNLINKED } },
    { timestamps: false }
  );
  return res?.modifiedCount || 0;
}

/**
 * Close the delete race: a design linked while its template was being deleted
 * (the delete's unlink ran first) is unlinked again, so no design points at a
 * template that is gone.
 */
async function _unlinkIfTemplateGone(templateId) {
  if (await OrgReportTemplate.exists({ _id: templateId })) return false;
  await unlinkTemplate(templateId);
  return true;
}

/** The cheap early check: a full workspace answers 422 before any write. */
async function _assertBelowCap(workspaceId) {
  const count = await ReportDesign.countDocuments({ workspaceId });
  if (count >= LIMITS.maxDesignsPerWorkspace) throw _capError();
}

/**
 * Insert a design and re-count once it has landed (review fix: the early
 * check and the insert are not atomic, so parallel creates all passed it).
 * Over the cap, the new design is deleted again and the request gets the
 * same 422. The workspace can never stay above the cap: the last insert to
 * re-count sees every design that survives. At worst two racing requests
 * both get 422. The controller audits only after this returns, so a
 * rolled-back insert leaves no audit entry.
 */
async function _createBelowCap(workspaceId, fields) {
  const created = await ReportDesign.create({ ...fields, workspaceId });
  const total = await ReportDesign.countDocuments({ workspaceId });
  if (total > LIMITS.maxDesignsPerWorkspace) {
    await ReportDesign.deleteOne({ _id: created._id, workspaceId });
    throw _capError();
  }
  return created;
}

/**
 * Summaries for the Reports home, most recently edited first (no docs).
 * Designs linked to an agency template also carry orgTemplate.localEdits
 * (the card's "Update from template" confirm warns about them): only those
 * docs are read, in a second query, so an unlinked workspace pays nothing.
 */
async function listDesigns(workspaceId) {
  if (!_isId(workspaceId)) return [];
  const rows = await ReportDesign.find({ workspaceId })
    .select(SUMMARY_PROJECTION)
    .sort({ updatedAt: -1, _id: -1 })
    .lean();
  const edits = new Map();
  if (rows.some((d) => d.orgTemplateId)) {
    const linked = await ReportDesign.find({ workspaceId, orgTemplateId: { $ne: null } })
      .select('doc orgTemplateDocSig')
      .lean();
    for (const l of linked) edits.set(String(l._id), hasLocalEdits(l));
  }
  const shares = rows.length > 0 ? await _designShareSummaries(workspaceId) : new Map();
  return rows.map((d) => {
    const id = String(d._id);
    const opts = { share: _shareSummary(shares.get(id)) };
    if (d.orgTemplateId) opts.localEdits = edits.get(id);
    return serializeDesign(d, opts);
  });
}

/**
 * The workspace's design links (A1: reportService.designShareSummaries ->
 * Map<designId, { active, expiresAt, hasPassword }>). Required lazily
 * (reportService requires this module). A failed lookup never fails the
 * list: the cards then show no link state (logged).
 */
async function _designShareSummaries(workspaceId) {
  try {
    const reportService = require('./reportService');
    if (typeof reportService.designShareSummaries !== 'function') return new Map();
    const map = await reportService.designShareSummaries(workspaceId);
    return map instanceof Map ? map : new Map();
  } catch (err) {
    console.error('[report-designs] design link summaries failed:', err && err.message);
    return new Map();
  }
}

function _shareSummary(s) {
  if (!s || typeof s !== 'object') return null;
  return { active: s.active === true, expiresAt: _iso(s.expiresAt), hasPassword: s.hasPassword === true };
}

async function getDesign(workspaceId, designId) {
  if (!_isId(workspaceId) || !_isId(designId)) throw _notFound();
  const d = await ReportDesign.findOne({ _id: designId, workspaceId }).lean();
  if (!d) throw _notFound();
  return serializeDesign(d, { withDoc: true });
}

/** True when the design exists in this workspace (share / PDF validation). */
async function designExists(workspaceId, designId) {
  if (!_isId(workspaceId) || !_isId(designId)) return false;
  return Boolean(await ReportDesign.exists({ _id: designId, workspaceId }));
}

/**
 * Create a design. With `orgTemplateId` (an agency template of the
 * workspace's org) the server copies the template's doc and its
 * baseTemplateKey, and links the design; any client doc and templateKey are
 * ignored. A template that is missing or in another org answers 404
 * template_gone.
 */
async function createDesign({
  workspaceId,
  organizationId = null,
  userId = null,
  name,
  templateKey = null,
  doc,
  orgTemplateId = null,
} = {}) {
  if (!_isId(workspaceId)) throw _error(400, 'Invalid workspace');
  const cleanName = _cleanName(name);
  if (!cleanName) throw _nameError();
  if (orgTemplateId !== null) {
    if (typeof orgTemplateId !== 'string' || !_isId(orgTemplateId)) throw _error(400, 'Unknown template');
    const template = await loadOrgTemplate(organizationId, orgTemplateId);
    return createDesignFromOrgTemplate({ workspaceId, organizationId, userId, name: cleanName, template });
  }
  const key = templateKey; // absent -> null (destructuring default)
  if (key !== null && !TEMPLATE_KEYS.includes(key)) throw _error(400, 'Unknown template');
  const clean = sanitizeDoc(doc);
  if (docTooLarge(clean)) throw _tooLargeError();
  await _assertBelowCap(workspaceId);

  const created = await _createBelowCap(workspaceId, {
    organizationId: organizationId || null,
    name: cleanName,
    templateKey: key,
    doc: clean,
    isDefault: false,
    version: 1,
    // crq C4: a new report keeps its own note per month.
    noteSync: false,
    notes: {},
    createdBy: userId || null,
    updatedBy: userId || null,
  });
  return serializeDesign(created.toObject(), { withDoc: true });
}

/**
 * A design linked to an already-loaded agency template (its doc copied and
 * re-sanitized, templateKey = the template's baseTemplateKey when it is a
 * known starter). The design cap applies (422 design_limit). `applyId` tags
 * a bulk apply: the { workspaceId, applyId } partial unique index turns a
 * second insert for the same apply into a duplicate-key error (code 11000),
 * which the bulk apply maps back to the design that already landed.
 */
async function createDesignFromOrgTemplate({
  workspaceId,
  organizationId = null,
  userId = null,
  name,
  template,
  applyId = null,
}) {
  if (!_isId(workspaceId)) throw _error(400, 'Invalid workspace');
  const cleanName = _cleanName(name);
  if (!cleanName) throw _nameError();
  if (!template || !template._id) throw _templateGone();
  const clean = sanitizeDoc(template.doc);
  if (docTooLarge(clean)) throw _tooLargeError();
  await _assertBelowCap(workspaceId);

  const key = TEMPLATE_KEYS.includes(template.baseTemplateKey) ? template.baseTemplateKey : null;
  const created = await _createBelowCap(workspaceId, {
    organizationId: organizationId || null,
    name: cleanName,
    templateKey: key,
    doc: clean,
    isDefault: false,
    version: 1,
    ..._linkFields(template, clean),
    // crq C4: own note per month (the bulk apply creates through here too).
    noteSync: false,
    notes: {},
    applyId: typeof applyId === 'string' ? applyId : null,
    createdBy: userId || null,
    updatedBy: userId || null,
  });
  const out = created.toObject();
  if (await _unlinkIfTemplateGone(template._id)) Object.assign(out, UNLINKED);
  return serializeDesign(out, { withDoc: true });
}

/**
 * "Update from template": replace a linked design's doc with its agency
 * template's current doc. Optimistic like updateDesign (`version` must be
 * the version the client loaded; a stale one answers 409 version_conflict
 * with the current version). Name, isDefault and share links are kept; the
 * link is reset to the template's current docVersion and the signature of
 * the doc written, so the design has no local edits afterwards.
 * 404 template_gone when the design is not linked, or its template was
 * deleted or is not in the workspace's live org (a moved workspace).
 */
async function updateFromTemplate(workspaceId, organizationId, designId, input = {}, userId = null) {
  const body = input && typeof input === 'object' ? input : {};
  const { version } = body;
  if (!Number.isInteger(version)) throw _error(400, 'version must be an integer');
  if (body.keepLocal !== undefined && typeof body.keepLocal !== 'boolean') {
    throw _error(400, 'keepLocal must be true or false');
  }
  if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') {
    throw _error(400, 'dryRun must be true or false');
  }
  if (body.resultSig !== undefined && typeof body.resultSig !== 'string') {
    throw _error(400, 'resultSig must be a string');
  }
  // crq C5: keep what the agency added in this report unless told not to.
  const keepLocal = body.keepLocal !== false;
  if (!_isId(workspaceId) || !_isId(designId)) throw _notFound();

  const current = await ReportDesign.findOne({ _id: designId, workspaceId })
    .select('orgTemplateId orgTemplateDocVersion orgTemplateDocSig orgTemplateBlockIds orgTemplateBlockSigs version doc')
    .lean();
  if (!current) throw _notFound();
  if (!current.orgTemplateId) throw _templateGone();
  const template = await loadOrgTemplate(organizationId, current.orgTemplateId);
  const templateDoc = sanitizeDoc(template.doc);
  const currentDoc = sanitizeDoc(current.doc);
  // The preview and the write run this same merge on the same inputs, and
  // the counts are taken on `clean`, the exact doc the write stores.
  const merged = mergeKeepLocal(templateDoc, currentDoc, current.orgTemplateBlockIds, current.orgTemplateBlockSigs, { keepLocal });
  const clean = sanitizeDoc(merged.doc);
  if (docTooLarge(clean)) throw _tooLargeError();
  const resultSig = docSignature(clean);

  if (body.dryRun === true) {
    // The preview compares against the version the client holds.
    if (current.version !== version) throw _versionConflict(current.version);
    return { preview: { ...templateUpdatePreview(currentDoc, clean, merged), resultSig } };
  }
  if (body.resultSig !== undefined) {
    // crq wave 2: the client sends back the preview's resultSig, so the
    // update writes exactly the doc it previewed. The design is pinned by
    // its version; a template edited (or a design re-linked) since the
    // preview answers 409 template_changed and nothing is written.
    if (current.version !== version) throw _versionConflict(current.version);
    if (body.resultSig !== resultSig) throw _templateChanged();
  }

  const updated = await ReportDesign.findOneAndUpdate(
    // The link is part of the filter: a design re-linked or unlinked since
    // it was read is not overwritten with the wrong template.
    { _id: designId, workspaceId, version, orgTemplateId: current.orgTemplateId },
    {
      $set: {
        doc: clean,
        ..._linkFields(template, clean, templateDoc),
        // The state before this update, for "Undo" (crq C5): the stored doc
        // as it was (so its old sync signature still matches) and the link.
        templateUndo: {
          doc: current.doc,
          linkFields: {
            orgTemplateId: current.orgTemplateId,
            orgTemplateDocVersion: Number.isInteger(current.orgTemplateDocVersion) ? current.orgTemplateDocVersion : null,
            orgTemplateDocSig: typeof current.orgTemplateDocSig === 'string' ? current.orgTemplateDocSig : null,
            orgTemplateBlockIds: Array.isArray(current.orgTemplateBlockIds) ? current.orgTemplateBlockIds : null,
            orgTemplateBlockSigs: _isPlainObject(current.orgTemplateBlockSigs) ? current.orgTemplateBlockSigs : null,
          },
          fromVersion: version,
          toVersion: version + 1,
          at: new Date(),
        },
        updatedBy: userId || null,
      },
      $inc: { version: 1 },
    },
    { new: true }
  ).lean();

  if (!updated) {
    const now = await ReportDesign.findOne({ _id: designId, workspaceId }).select('version orgTemplateId').lean();
    if (!now) throw _notFound();
    // Same version but no link: the template was deleted meanwhile.
    if (now.version === version && !now.orgTemplateId) throw _templateGone();
    throw _versionConflict(now.version);
  }
  if (await _unlinkIfTemplateGone(template._id)) Object.assign(updated, UNLINKED);
  return serializeDesign(updated, { withDoc: true });
}

function _versionConflict(version) {
  const err = _error(409, 'This design changed in another tab. Reload to see the latest version.', 'version_conflict');
  err.version = typeof version === 'number' ? version : 1;
  return err;
}

function _templateChanged() {
  return _error(409, 'The template changed since you reviewed this update. Review it again.', 'template_changed');
}

/**
 * "Update from template" (crq C5, wave 2). The result is the template doc
 * (its theme, format and pages win).
 *
 * A block of BOTH docs (a template widget) is compared with its signature
 * at the design's last sync (`baseSigs`, orgTemplateBlockSigs; see
 * blockSignatures): designChanged = the design's block differs from it,
 * templateChanged = the template's block differs from it.
 *   - design not changed                -> the template's version
 *   - design changed, keepLocal         -> the design's version, in the
 *     template block's place (localEditKept; a conflict as well when the
 *     template changed it too)
 *   - design changed, keepLocal false   -> the template's version
 *     (localEditReplaced)
 *   - no signature for it (a link made before wave 2) -> the template's
 *     version; an unknownEdit when the two differ (nobody can tell who
 *     changed it)
 *
 * With keepLocal, every block of the design that is LOCAL is then appended:
 * to the page with the same id when the template has it, else on a copy of
 * the design's page holding only its local blocks, appended at the end. A
 * block is local when its id is not anywhere in the template doc and, when
 * known (`baseBlockIds`: the template's block ids at the design's last
 * sync), was not a template block then either: a widget the template has
 * since removed is not kept. Without keepLocal the result is the template
 * doc as it is.
 *
 * Both docs are sanitized; the caller sanitizes the result again (caps, ids).
 * Returns { doc, localBlockIds, localPageIds, keptEditIds, replacedEditIds,
 * conflictIds, unknownEditIds } (block ids; the preview counts those that
 * survive in the written doc).
 */
function mergeKeepLocal(templateDoc, designDoc, baseBlockIds = null, baseSigs = null, { keepLocal = true } = {}) {
  const templateIds = new Set(_blockIds(templateDoc));
  const base = new Set(Array.isArray(baseBlockIds) ? baseBlockIds : []);
  const designBlocks = new Map();
  for (const p of designDoc.pages) for (const b of p.blocks) designBlocks.set(b.id, b);

  const keptEditIds = [];
  const replacedEditIds = [];
  const conflictIds = [];
  const unknownEditIds = [];
  const resolve = (tb) => {
    const db = designBlocks.get(tb.id);
    if (!db) return tb;
    const designSig = docSignature(db);
    const templateSig = docSignature(tb);
    const baseSig = _baseSig(baseSigs, tb.id);
    if (baseSig === null) {
      if (designSig !== templateSig) unknownEditIds.push(tb.id);
      return tb;
    }
    if (designSig === baseSig) return tb;
    if (!keepLocal) {
      replacedEditIds.push(tb.id);
      return tb;
    }
    keptEditIds.push(tb.id);
    if (templateSig !== baseSig) conflictIds.push(tb.id);
    return db;
  };
  const pages = templateDoc.pages.map((p) => ({ ...p, blocks: p.blocks.map(resolve) }));
  const edits = { keptEditIds, replacedEditIds, conflictIds, unknownEditIds };
  if (!keepLocal) return { doc: { ...templateDoc, pages }, localBlockIds: [], localPageIds: [], ...edits };

  const pageById = new Map(pages.map((p) => [p.id, p]));
  const localBlockIds = [];
  const localPageIds = [];
  for (const page of designDoc.pages) {
    const local = page.blocks.filter((b) => !templateIds.has(b.id) && !base.has(b.id));
    if (local.length === 0) continue;
    const target = pageById.get(page.id);
    if (target) {
      target.blocks.push(...local);
    } else {
      const copy = { ...page, blocks: local };
      pages.push(copy);
      pageById.set(page.id, copy);
      localPageIds.push(page.id);
    }
    for (const b of local) localBlockIds.push(b.id);
  }
  return { doc: { ...templateDoc, pages }, localBlockIds, localPageIds, ...edits };
}

/**
 * What an update would change, comparing the design's current doc with the
 * doc that would be written (both sanitized): pages and blocks by id
 * (blocksUpdated: same id, anything different, including a move), theme and
 * format. localBlocksKept / localPagesKept: the local blocks and pages the
 * merge kept that survive in the written doc (0 without keepLocal; the
 * removed counts then include them).
 * Wave 2, the agency's edits to template widgets (see mergeKeepLocal), each
 * counting blocks of the written doc: localEditsKept (the report's version
 * stays), localEditsReplaced (keepLocal false: the template's version
 * replaces it), conflicts (kept although the template changed it too; also
 * in localEditsKept) and unknownEdits (a link from before wave 2: the
 * template's version replaces a block that differs, nobody can tell who
 * changed it).
 */
function templateUpdatePreview(currentDoc, nextDoc, merged = {}) {
  const blocksOf = (doc) => {
    const m = new Map();
    for (const p of doc.pages) for (const b of p.blocks) m.set(b.id, { page: p.id, json: JSON.stringify(b) });
    return m;
  };
  const curPages = new Set(currentDoc.pages.map((p) => p.id));
  const nextPages = new Set(nextDoc.pages.map((p) => p.id));
  const cur = blocksOf(currentDoc);
  const next = blocksOf(nextDoc);
  let blocksUpdated = 0;
  let blocksAdded = 0;
  for (const [id, b] of next) {
    const was = cur.get(id);
    if (!was) blocksAdded += 1;
    else if (was.json !== b.json || was.page !== b.page) blocksUpdated += 1;
  }
  let blocksRemoved = 0;
  for (const id of cur.keys()) if (!next.has(id)) blocksRemoved += 1;
  const written = (ids) => (Array.isArray(ids) ? ids : []).filter((id) => next.has(id)).length;
  return {
    pagesAdded: [...nextPages].filter((id) => !curPages.has(id)).length,
    pagesRemoved: [...curPages].filter((id) => !nextPages.has(id)).length,
    blocksUpdated,
    blocksAdded,
    blocksRemoved,
    localBlocksKept: written(merged.localBlockIds),
    localPagesKept: (merged.localPageIds || []).filter((id) => nextPages.has(id)).length,
    themeChanged: JSON.stringify(currentDoc.theme) !== JSON.stringify(nextDoc.theme),
    formatChanged: currentDoc.format !== nextDoc.format,
    localEditsKept: written(merged.keptEditIds),
    localEditsReplaced: written(merged.replacedEditIds),
    conflicts: written(merged.conflictIds),
    unknownEdits: written(merged.unknownEditIds),
  };
}

function _undoUnavailable() {
  return _error(409, 'This update can no longer be undone.', 'undo_unavailable');
}

/**
 * Undo the last "Update from template" (crq C5): restores the doc and the
 * link fields stored in templateUndo, bumps the version and clears the
 * record. Allowed only while nothing else was saved since: the body's
 * `version`, templateUndo.toVersion and the stored version are all equal,
 * and the design is still linked to the same template (or was unlinked by
 * its deletion meanwhile; it is unlinked again after the write). Otherwise
 * 409 undo_unavailable.
 */
async function undoTemplateUpdate(workspaceId, designId, input = {}, userId = null) {
  const body = input && typeof input === 'object' ? input : {};
  const { version } = body;
  if (!Number.isInteger(version)) throw _error(400, 'version must be an integer');
  if (!_isId(workspaceId) || !_isId(designId)) throw _notFound();

  const d = await ReportDesign.findOne({ _id: designId, workspaceId }).select('version templateUndo orgTemplateId').lean();
  if (!d) throw _notFound();
  const u = d.templateUndo;
  const link = u && u.linkFields && typeof u.linkFields === 'object' ? u.linkFields : null;
  if (
    !u || !link || !Number.isInteger(u.toVersion) ||
    u.toVersion !== version || d.version !== version ||
    !u.doc || typeof u.doc !== 'object' || Array.isArray(u.doc)
  ) {
    throw _undoUnavailable();
  }
  const oldTemplateId = link.orgTemplateId || null;
  if (d.orgTemplateId && String(d.orgTemplateId) !== String(oldTemplateId)) throw _undoUnavailable();

  const restored = await ReportDesign.findOneAndUpdate(
    {
      _id: designId,
      workspaceId,
      version,
      'templateUndo.toVersion': version,
      orgTemplateId: { $in: [null, oldTemplateId] },
    },
    {
      $set: {
        doc: u.doc,
        orgTemplateId: oldTemplateId,
        orgTemplateDocVersion: Number.isInteger(link.orgTemplateDocVersion) ? link.orgTemplateDocVersion : null,
        orgTemplateDocSig: typeof link.orgTemplateDocSig === 'string' ? link.orgTemplateDocSig : null,
        orgTemplateBlockIds: Array.isArray(link.orgTemplateBlockIds) ? link.orgTemplateBlockIds : null,
        orgTemplateBlockSigs: _isPlainObject(link.orgTemplateBlockSigs) ? link.orgTemplateBlockSigs : null,
        templateUndo: null,
        updatedBy: userId || null,
      },
      $inc: { version: 1 },
    },
    { new: true }
  ).lean();
  if (!restored) {
    if (!(await ReportDesign.exists({ _id: designId, workspaceId }))) throw _notFound();
    throw _undoUnavailable();
  }
  if (oldTemplateId && (await _unlinkIfTemplateGone(oldTemplateId))) Object.assign(restored, UNLINKED);
  return serializeDesign(restored, { withDoc: true });
}

/**
 * The workspace's ONE "Use for monthly emails" design. Clears the others
 * first, then sets this one: of two racing calls the last set survives, so a
 * race leaves at most a second default (getDefaultDesignId picks the newest),
 * never none. No version bump and no updatedAt change on the others: the
 * flag is not a layout edit, and bumping would hand an open editor on another
 * design a false conflict.
 * crq wave 2: a report with its own notes then gets the shared note of each
 * month where its own note is empty (_fillEmptyNotesForEmail). Returns how
 * many months that filled.
 */
async function setDefault(workspaceId, designId) {
  await ReportDesign.updateMany(
    { workspaceId, _id: { $ne: designId }, isDefault: true },
    { $set: { isDefault: false } },
    { timestamps: false }
  );
  await ReportDesign.updateOne(
    { _id: designId, workspaceId },
    { $set: { isDefault: true } },
    { timestamps: false }
  );
  return _fillEmptyNotesForEmail(workspaceId, designId);
}

/**
 * A report with its own notes (noteSync false) that becomes the monthly
 * email design (crq wave 2): for every month that has a snapshot with a
 * shared note, an EMPTY own note is set to it, so the next email does not
 * silently go out without the note the classic layout would have sent. An
 * own note is never overwritten (each month is written only while it is
 * still empty, so a note saved meanwhile wins), and nothing happens once
 * sync is on (a synced report shows the shared note anyway). No version
 * bump, no updatedAt change. Best effort: the switch has landed, so a
 * failure is logged, never thrown. Returns how many months it filled.
 */
async function _fillEmptyNotesForEmail(workspaceId, designId) {
  try {
    const own = await ReportDesign.exists({ _id: designId, workspaceId, noteSync: false });
    if (!own) return 0;
    const snapshots = await ReportSnapshot.find({ workspaceId, 'data.commentary': { $nin: [null, ''] } })
      .select('period data.commentary')
      .lean();
    const ops = [];
    for (const s of snapshots) {
      const text = s && s.data && typeof s.data.commentary === 'string' ? s.data.commentary.slice(0, NOTE_MAX) : '';
      if (!isValidPeriod(s.period) || text === '') continue;
      const key = `notes.${s.period}`;
      ops.push({
        updateOne: {
          filter: { _id: designId, workspaceId, noteSync: false, $or: [{ [key]: { $exists: false } }, { [key]: null }, { [key]: '' }] },
          update: { $set: { [key]: text } },
          timestamps: false,
        },
      });
    }
    if (ops.length === 0) return 0;
    const res = await ReportDesign.bulkWrite(ops, { ordered: false });
    return res && typeof res.modifiedCount === 'number' ? res.modifiedCount : 0;
  } catch (err) {
    console.error(`[report-designs] filling the empty notes of monthly design ${String(designId)} failed:`, err && err.message);
    return 0;
  }
}

/**
 * Optimistic-concurrency update. `version` must be the version the client
 * loaded: the write matches { _id, workspaceId, version } and increments it.
 * A stale version answers 409 with the current version (err.version); the
 * editor shows a reload banner instead of silently overwriting another tab.
 *
 * A doc write from an editor that would drop the canvas features the stored
 * doc uses answers 409 editor_outdated (isOutdatedEditorWrite). The editor
 * sends `editorSchema`; without it the stored doc is read first.
 *
 * A PATCH whose only change is isDefault is not a layout edit (the editor's
 * autosave never sends it), so it skips the version check and the bump and
 * returns the current version (review fix): setting the monthly default
 * from the Reports home must not hand an editor open on this design a false
 * 409, just as setDefault never bumps the designs it clears. `version` is
 * still required in the body.
 */
async function updateDesign(workspaceId, designId, input = {}, userId = null) {
  const body = input && typeof input === 'object' ? input : {};
  const { version } = body;
  if (!Number.isInteger(version)) throw _error(400, 'version must be an integer');

  const $set = {};
  if (body.name !== undefined) {
    const cleanName = _cleanName(body.name);
    if (!cleanName) throw _nameError();
    $set.name = cleanName;
  }
  if (body.isDefault !== undefined && typeof body.isDefault !== 'boolean') {
    throw _error(400, 'isDefault must be true or false');
  }
  if (body.noteSync !== undefined && typeof body.noteSync !== 'boolean') {
    throw _error(400, 'noteSync must be true or false');
  }
  if (body.doc !== undefined) {
    // A PATCH replaces the stored layout, so a doc that is not an object
    // (null, a string) is refused rather than normalized into an empty
    // design: a client bug must never wipe a saved report. Create stays
    // lenient (anything becomes at worst a blank design).
    if (!body.doc || typeof body.doc !== 'object' || Array.isArray(body.doc)) {
      throw _error(400, 'Invalid doc');
    }
    const clean = sanitizeDoc(body.doc);
    if (docTooLarge(clean)) throw _tooLargeError();
    $set.doc = clean;
  }
  if ($set.name === undefined && $set.doc === undefined && body.isDefault === undefined && body.noteSync === undefined) {
    throw _error(400, 'Nothing to update');
  }
  if (!_isId(workspaceId) || !_isId(designId)) throw _notFound();
  if (body.isDefault !== undefined) $set.isDefault = body.isDefault;
  $set.updatedBy = userId || null;

  if ($set.name === undefined && $set.doc === undefined) {
    // Flag only (isDefault, noteSync): no version filter, no $inc. This
    // write is also the existence check, and it runs BEFORE setDefault:
    // setDefault clears the other defaults first, so an id that is not in
    // this workspace must never reach it.
    // A noteSync-only PATCH writes nothing else (no updatedAt change, so the
    // Reports home order stays); _setNoteSync is then the existence check.
    let flagged = null;
    if (body.isDefault !== undefined) {
      flagged = await ReportDesign.findOneAndUpdate(
        { _id: designId, workspaceId },
        { $set },
        { new: true }
      ).lean();
      if (!flagged) throw _notFound();
    }
    if (body.noteSync !== undefined) {
      if (!(await _setNoteSync(workspaceId, designId, body.noteSync))) throw _notFound();
      flagged = (await ReportDesign.findOne({ _id: designId, workspaceId }).lean()) || flagged;
    }
    if (!flagged) throw _notFound();
    if (body.isDefault === true) {
      // Re-read when own notes were filled for the monthly email (wave 2).
      if ((await setDefault(workspaceId, designId)) > 0) {
        flagged = (await ReportDesign.findOne({ _id: designId, workspaceId }).lean()) || flagged;
      }
      flagged.isDefault = true;
    }
    return serializeDesign(flagged, { withDoc: true });
  }
  // A layout write ends the "Undo" of a template update (it needs the
  // version the update wrote, so it is no longer possible anyway).
  $set.templateUndo = null;

  if ($set.doc !== undefined && !writerKeepsCanvas(body.doc, body.editorSchema)) {
    // Maybe an editor from before the canvas upgrade: refuse a save that
    // would strip what the stored doc uses (a race with another write is
    // still caught by the version filter below).
    const stored = await ReportDesign.findOne({ _id: designId, workspaceId }).select('version doc').lean();
    if (!stored) throw _notFound();
    if (isOutdatedEditorWrite(stored.doc, body.doc, $set.doc, body.editorSchema)) {
      throw editorOutdatedError(stored.version, 'report');
    }
  }

  const updated = await ReportDesign.findOneAndUpdate(
    { _id: designId, workspaceId, version },
    { $set, $inc: { version: 1 } },
    { new: true }
  ).lean();

  if (!updated) {
    const current = await ReportDesign.findOne({ _id: designId, workspaceId }).select('version').lean();
    if (!current) throw _notFound();
    const err = _error(
      409,
      'This design changed in another tab. Reload to see the latest version.',
      'version_conflict'
    );
    err.version = current.version;
    throw err;
  }

  let out = updated;
  if (body.noteSync !== undefined) {
    // Not a layout edit: applied after the versioned write, like the flag.
    await _setNoteSync(workspaceId, designId, body.noteSync);
    out = (await ReportDesign.findOne({ _id: designId, workspaceId }).lean()) || updated;
  }
  if (body.isDefault === true) {
    if ((await setDefault(workspaceId, designId)) > 0) {
      out = (await ReportDesign.findOne({ _id: designId, workspaceId }).lean()) || out;
    }
    out.isDefault = true;
  }
  return serializeDesign(out, { withDoc: true });
}

/**
 * Turn a design's note sync on or off (crq C4). No version bump and no
 * updatedAt change: it is not a layout edit. Turning it OFF from on (or
 * absent, a legacy design) makes the own notes what the report showed while
 * synced (_copySharedNotes), so nothing a client sees changes. Turning it ON
 * keeps the own notes (stored, not shown). Returns false when the design is
 * gone.
 */
async function _setNoteSync(workspaceId, designId, sync) {
  const prev = await ReportDesign.findOneAndUpdate(
    { _id: designId, workspaceId },
    { $set: { noteSync: sync } },
    { new: false, timestamps: false, projection: { noteSync: 1, notes: 1 } }
  ).lean();
  if (!prev) return false;
  if (sync === false && prev.noteSync !== false) await _copySharedNotes(workspaceId, designId, prev.notes);
  return true;
}

/**
 * Sync was just turned off (crq wave 2): for EVERY month that has a
 * snapshot, the own note becomes that month's shared note (the key is
 * removed when the shared note is empty), so the report shows exactly what
 * it showed while synced. An older own note typed before sync was turned on
 * never comes back. Months without a snapshot keep their own notes.
 * Race-safe: `prevNotes` are the own notes read by the switch's own write,
 * and each month is written only while its own note is still that value and
 * sync is still off, so an own note saved in another tab right after the
 * switch wins.
 */
async function _copySharedNotes(workspaceId, designId, prevNotes) {
  const before = _isPlainObject(prevNotes) ? prevNotes : {};
  const snapshots = await ReportSnapshot.find({ workspaceId }).select('period data.commentary').lean();
  const ops = [];
  for (const s of snapshots) {
    if (!s || !isValidPeriod(s.period)) continue;
    const text = s.data && typeof s.data.commentary === 'string' ? s.data.commentary.slice(0, NOTE_MAX) : '';
    const had = _hasOwn(before, s.period) && before[s.period] !== null && before[s.period] !== undefined;
    if (text === '' ? !had : had && before[s.period] === text) continue; // already what it showed
    const key = `notes.${s.period}`;
    ops.push({
      updateOne: {
        // null matches a missing key too.
        filter: { _id: designId, workspaceId, noteSync: false, [key]: had ? before[s.period] : null },
        update: text === '' ? { $unset: { [key]: '' } } : { $set: { [key]: text } },
        timestamps: false,
      },
    });
  }
  if (ops.length > 0) await ReportDesign.bulkWrite(ops, { ordered: false });
}

function _needsAdmin() {
  return _error(
    403,
    'Only owners and admins can delete a report that has a client link or sends the monthly email.',
    'needs_admin'
  );
}

/**
 * True when the design has a live client link (A1:
 * reportService.designShareSummaries, active). Required lazily
 * (reportService requires this module). A failing lookup throws: a delete
 * is never let through on a guess.
 */
async function _hasLiveDesignLink(workspaceId, designId) {
  const reportService = require('./reportService');
  if (typeof reportService.designShareSummaries !== 'function') return false;
  const map = await reportService.designShareSummaries(workspaceId);
  const s = map instanceof Map ? map.get(String(designId)) : null;
  return Boolean(s && s.active === true);
}

/**
 * Deletes the design; returns { id, name, isDefault } of what was removed.
 * crq wave 2: `canDeleteProtected` false (a caller without members:manage,
 * e.g. an editor) may delete only a design that has no live client link and
 * is not the monthly email design; otherwise 403 needs_admin. The delete
 * itself then also requires isDefault to still be off, so a design made the
 * monthly design meanwhile is not deleted (403 as well).
 */
async function deleteDesign(workspaceId, designId, { canDeleteProtected = true } = {}) {
  if (!_isId(workspaceId) || !_isId(designId)) throw _notFound();
  const filter = { _id: designId, workspaceId };
  if (canDeleteProtected !== true) {
    const d = await ReportDesign.findOne(filter).select('isDefault').lean();
    if (!d) throw _notFound();
    if (d.isDefault === true || (await _hasLiveDesignLink(workspaceId, designId))) throw _needsAdmin();
    filter.isDefault = { $ne: true };
  }
  const removed = await ReportDesign.findOneAndDelete(filter)
    .select('name isDefault')
    .lean();
  if (!removed) {
    if (canDeleteProtected !== true && (await ReportDesign.exists({ _id: designId, workspaceId }))) throw _needsAdmin();
    throw _notFound();
  }
  // crq H3: the design's client links stop working (soft revoke, A1). The
  // public page already answers "report deleted" for a gone design, so a
  // failure here is logged, never surfaced.
  try {
    const reportService = require('./reportService');
    if (typeof reportService.revokeDesignShares === 'function') await reportService.revokeDesignShares(removed._id);
  } catch (err) {
    console.error(`[report-designs] revoking the links of deleted design ${String(removed._id)} failed:`, err && err.message);
  }
  return { id: String(removed._id), name: removed.name, isDefault: removed.isDefault === true };
}

// ─── Per-report notes and publishing (crq C3/C4, H3) ────────────

/**
 * Save a report's note for `period` (PUT notes/:period). `text` is trimmed,
 * at most NOTE_MAX characters, '' clears. With the design's note sync on
 * (or absent), the workspace's shared month note is written through
 * reportService.updateCommentary (every synced report and the classic
 * layout show it); a month without a snapshot is generated with the note.
 * With sync off, only this design's notes[period] changes (no version bump,
 * no updatedAt change: a note is not a layout edit).
 * crq wave 2: `sync` (optional boolean) is the mode the note was typed in.
 * When given and the design's mode differs (another tab switched "Same note
 * in all reports"), nothing is written: 409 note_mode_changed with the
 * current mode (err.sync). The own-note write is conditional on the mode,
 * so a switch landing in between is caught too. The shared note lives on
 * the snapshot, so a switch to own notes that lands WHILE it is written
 * cannot be undone: it is re-checked after the write and answers the same
 * 409 (the shared note was written, this report now shows its own note).
 * Without `sync` the note follows the current mode (as before).
 * Returns { note: { period, text, sync }, snapshot?, name } (snapshot only
 * when the shared note was written).
 */
async function saveNote(workspaceId, designId, period, text, { now = new Date(), sync } = {}) {
  if (!isValidPeriod(period)) throw _error(400, 'Invalid period: expected YYYY-MM');
  if (isFuturePeriod(period, now)) throw _error(400, 'That month has not started yet.');
  if (typeof text !== 'string') throw _error(400, 'text must be a string');
  const clean = text.trim();
  if (clean.length > NOTE_MAX) throw _error(400, `The note must be at most ${NOTE_MAX} characters.`);
  if (sync !== undefined && typeof sync !== 'boolean') throw _error(400, 'sync must be true or false');
  if (!_isId(workspaceId) || !_isId(designId)) throw _notFound();

  // Two tries: the sync flag can flip between the read and the own-note write.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const d = await ReportDesign.findOne({ _id: designId, workspaceId }).select('name noteSync').lean();
    if (!d) throw _notFound();
    const mode = _noteSyncOf(d);
    if (sync !== undefined && sync !== mode) throw _noteModeChanged(mode);
    if (mode) {
      const reportService = require('./reportService');
      let snapshot = await reportService.updateCommentary(workspaceId, period, clean);
      if (!snapshot) snapshot = await reportService.generateSnapshot(workspaceId, period, { commentary: clean });
      if (sync === true) {
        const after = await ReportDesign.findOne({ _id: designId, workspaceId }).select('noteSync').lean();
        if (after && !_noteSyncOf(after)) throw _noteModeChanged(false);
      }
      return { note: { period, text: clean, sync: true }, snapshot, name: d.name };
    }
    const key = `notes.${period}`;
    const written = await ReportDesign.updateOne(
      { _id: designId, workspaceId, noteSync: false },
      clean === '' ? { $unset: { [key]: '' } } : { $set: { [key]: clean } },
      { timestamps: false }
    );
    if (written.matchedCount === 1) return { note: { period, text: clean, sync: false }, name: d.name };
  }
  throw _error(409, 'This report changed in another tab. Reload to see the latest version.', 'version_conflict');
}

/** 409 for a note typed in the other mode; err.sync = the design's mode now. */
function _noteModeChanged(sync) {
  const where = sync ? 'all reports' : 'this report only';
  const err = _error(409, `This note changed to ${where} in another tab. Reload to see it.`, 'note_mode_changed');
  err.sync = sync;
  return err;
}

function _notGenerated(period) {
  return _error(409, `Generate ${periodLabel(period)} before you publish it.`, 'not_generated');
}

/**
 * Publish a design (POST publish, crq H3): its client link then shows this
 * layout, `period`'s data and the design's effective note for that month,
 * until the next publish. `version` must be the stored version (the editor
 * flushes its autosave first): 409 version_conflict otherwise. The month
 * must have a snapshot (409 not_generated) and must have started (400).
 * No version bump and no updatedAt change. Returns the full design.
 */
async function publishDesign(workspaceId, designId, input = {}, userId = null, { now = new Date() } = {}) {
  const body = input && typeof input === 'object' ? input : {};
  const { version, period } = body;
  if (!Number.isInteger(version)) throw _error(400, 'version must be an integer');
  if (!isValidPeriod(period)) throw _error(400, 'Invalid period: expected YYYY-MM');
  if (isFuturePeriod(period, now)) throw _error(400, 'That month has not started yet.');
  if (!_isId(workspaceId) || !_isId(designId)) throw _notFound();

  const d = await ReportDesign.findOne({ _id: designId, workspaceId }).select('version doc noteSync notes').lean();
  if (!d) throw _notFound();
  if (d.version !== version) throw _versionConflict(d.version);
  const snapshot = await ReportSnapshot.findOne({ workspaceId, period }).select('_id data.commentary').lean();
  if (!snapshot) throw _notGenerated(period);

  const published = {
    doc: sanitizeDoc(d.doc),
    period,
    note: effectiveNote(d, period, snapshot),
    at: now,
    by: userId || null,
    version,
  };
  const updated = await ReportDesign.findOneAndUpdate(
    { _id: designId, workspaceId, version },
    { $set: { published } },
    { new: true, timestamps: false }
  ).lean();
  if (!updated) {
    const current = await ReportDesign.findOne({ _id: designId, workspaceId }).select('version').lean();
    if (!current) throw _notFound();
    throw _versionConflict(current.version);
  }
  return serializeDesign(updated, { withDoc: true });
}

/**
 * The note a period share bound to `designId` shows for `period` (A1, the
 * public link): the design's effective note, or null when the design is
 * gone (tenant check: it must live in `workspaceId`).
 */
async function noteForShare(designId, workspaceId, period, snapshot) {
  if (!_isId(designId) || !_isId(workspaceId)) return null;
  const d = await ReportDesign.findOne({ _id: designId, workspaceId }).select('noteSync notes').lean();
  if (!d) return null;
  return effectiveNote(d, period, snapshot);
}

/**
 * What a design link shows (A1): null when the design is gone (or in another
 * workspace), { published: null } when it was never published, else
 * { published: { doc, period, note, at } } with the doc made public like
 * getDesignForShare (hidden blocks and editor labels removed, page names
 * blanked).
 */
async function getPublishedForShare(designId, workspaceId) {
  if (!_isId(designId) || !_isId(workspaceId)) return null;
  const d = await ReportDesign.findOne({ _id: designId, workspaceId }).select('published').lean();
  if (!d) return null;
  const p = d.published;
  if (!p || typeof p !== 'object' || !isValidPeriod(p.period)) return { published: null };
  return {
    published: {
      doc: publicDoc(sanitizeDoc(p.doc)),
      period: p.period,
      note: typeof p.note === 'string' ? p.note : '',
      at: _iso(p.at),
    },
  };
}

/**
 * Copy of a design in the same workspace: "<name> copy" (cut to nameMax),
 * never the monthly default, version 1. The design cap applies. A copy of a
 * linked design stays linked to the same agency template (same docVersion
 * and sync signature, so the same local-edit state); it never inherits the
 * source's applyId (that tags the bulk apply's own design only).
 */
async function duplicateDesign(workspaceId, designId, { userId = null, organizationId } = {}) {
  if (!_isId(workspaceId) || !_isId(designId)) throw _notFound();
  const src = await ReportDesign.findOne({ _id: designId, workspaceId }).lean();
  if (!src) throw _notFound();
  await _assertBelowCap(workspaceId);

  const baseName = typeof src.name === 'string' && src.name.trim() ? src.name.trim() : 'Untitled report';
  const name = `${baseName} copy`.slice(0, LIMITS.nameMax).trim();
  const created = await _createBelowCap(workspaceId, {
    organizationId: (organizationId !== undefined ? organizationId : src.organizationId) || null,
    name,
    templateKey: typeof src.templateKey === 'string' ? src.templateKey : null,
    doc: sanitizeDoc(src.doc),
    isDefault: false,
    version: 1,
    ...(src.orgTemplateId && {
      orgTemplateId: src.orgTemplateId,
      orgTemplateDocVersion: Number.isInteger(src.orgTemplateDocVersion) ? src.orgTemplateDocVersion : null,
      orgTemplateDocSig: typeof src.orgTemplateDocSig === 'string' ? src.orgTemplateDocSig : null,
      ...(Array.isArray(src.orgTemplateBlockIds) && { orgTemplateBlockIds: src.orgTemplateBlockIds }),
      ...(_isPlainObject(src.orgTemplateBlockSigs) && { orgTemplateBlockSigs: src.orgTemplateBlockSigs }),
    }),
    // crq C4: the copy shows the same notes (noteSync absent stays absent:
    // a legacy source keeps showing the shared note in its copy too).
    ...(typeof src.noteSync === 'boolean' && { noteSync: src.noteSync }),
    notes: _cleanNotes(src.notes),
    createdBy: userId || null,
    updatedBy: userId || null,
  });
  return serializeDesign(created.toObject(), { withDoc: true });
}

/** The workspace's monthly-email design id, or null (classic layout). */
async function getDefaultDesignId(workspaceId) {
  if (!_isId(workspaceId)) return null;
  const d = await ReportDesign.findOne({ workspaceId, isDefault: true })
    .sort({ updatedAt: -1, _id: -1 })
    .select('_id')
    .lean();
  return d ? d._id : null;
}

/**
 * The PUBLIC view of a design for a share: an explicit allowlist ({ doc }
 * only: no design name, no ids, no authors), doc re-sanitized on the way
 * out, then stripped by publicDoc. Every page name is blanked: the design
 * name and the page names are editor labels the public page never renders,
 * so they stay with the agency (review fix). '' is the default page name on
 * both sides, so rendering does not change. Canvas upgrade: hidden blocks
 * never leave the server (they render nothing anyway), and block names,
 * group ids and page guides are editor labels too, so they are deleted.
 * Tenant check: the design must live in the share's workspace. null when
 * missing.
 */
async function getDesignForShare(designId, workspaceId) {
  if (!_isId(designId) || !_isId(workspaceId)) return null;
  const d = await ReportDesign.findOne({ _id: designId, workspaceId }).select('doc').lean();
  if (!d) return null;
  return { doc: publicDoc(sanitizeDoc(d.doc)) };
}

/**
 * Page format of a design for the PDF renderer (viewport + page size), or
 * null when the design is gone (the public page then renders the classic
 * layout, so the PDF prints the classic way too).
 */
async function getDesignFormat(designId, workspaceId) {
  if (!_isId(designId) || !_isId(workspaceId)) return null;
  const d = await ReportDesign.findOne({ _id: designId, workspaceId }).select('doc.format').lean();
  if (!d) return null;
  const f = d.doc && typeof d.doc === 'object' && !Array.isArray(d.doc) ? d.doc.format : undefined;
  return typeof f === 'string' && _hasOwn(FORMATS, f) ? f : DEFAULT_FORMAT;
}

module.exports = {
  SPEC,
  FORMATS,
  DEFAULT_FORMAT,
  LIMITS,
  TEMPLATE_KEYS,
  pageSize,
  isWidgetType,
  isColorValue,
  isValidId,
  sanitizeProp,
  sanitizeProps,
  clampBox,
  emptyPage,
  emptyDoc,
  sanitizeBlockName,
  sanitizeGuides,
  sanitizeDoc,
  publicDoc,
  docTooLarge,
  docSignature,
  publicSignature,
  docShape,
  hasLocalEdits,
  // Canvas upgrade: the outdated-editor guard (orgReportTemplateService
  // applies it to template writes too) and pre-upgrade signatures.
  EDITOR_SCHEMA,
  CANVAS_PROPS,
  usesCanvasFeatures,
  writerKeepsCanvas,
  isOutdatedEditorWrite,
  editorOutdatedError,
  preCanvasDoc,
  serializeDesign,
  listDesigns,
  getDesign,
  designExists,
  createDesign,
  createDesignFromOrgTemplate,
  loadOrgTemplate,
  unlinkTemplate,
  updateFromTemplate,
  updateDesign,
  setDefault,
  deleteDesign,
  duplicateDesign,
  getDefaultDesignId,
  getDesignForShare,
  getDesignFormat,
  // crq: per-report notes, publishing, template update merge and undo.
  NOTE_MAX,
  isValidPeriod,
  isFuturePeriod,
  periodLabel,
  effectiveNote,
  noteForShare,
  getPublishedForShare,
  saveNote,
  publishDesign,
  mergeKeepLocal,
  templateUpdatePreview,
  undoTemplateUpdate,
  blockSignatures,
  // Shared with orgReportTemplateService (same name rule as designs).
  cleanName: _cleanName,
  // Exposed for unit tests.
  _uniqueId,
  _normalizeTheme,
};
