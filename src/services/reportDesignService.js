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

const mongoose = require('mongoose');
const ReportDesign = require('../models/ReportDesign');
const SPEC = require('../config/reportWidgetSpec.json');

const FORMATS = SPEC.formats;
const DEFAULT_FORMAT = SPEC.defaultFormat;
const LIMITS = SPEC.limits;
const DEFAULT_FONT = SPEC.defaultFont;
const WIDGET_SPECS = SPEC.widgets;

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
 *     (unknown keys dropped, bad values -> defaults)
 *  6. zero pages -> one empty page "p1"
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
      blocks.push(block);
      totalBlocks += 1;
    }
    pages.push({ id, name, background, blocks });
  }

  if (pages.length === 0) pages.push(emptyPage('p1'));
  return { schemaVersion: 1, format, theme, pages };
}

/** JSON size check on a sanitized doc (the frontend runs the same check). */
function docTooLarge(doc) {
  return JSON.stringify(doc).length > LIMITS.maxDocBytes;
}

// ─── Serialization ──────────────────────────────────────────────

/** Fields the Reports home needs; `doc.pages.id` is enough to count pages. */
const SUMMARY_PROJECTION = 'name templateKey isDefault version createdAt updatedAt doc.format doc.pages.id';

/**
 * API shape (frontend ReportDesignSummary / ReportDesign). The doc is
 * re-sanitized on the way out (idempotent), so a design saved under an older
 * widget spec still renders. Without the doc, format and pageCount come
 * from the summary projection with the same fallbacks sanitizeDoc applies.
 */
function serializeDesign(d, { withDoc = false } = {}) {
  const raw = d && d.doc && typeof d.doc === 'object' && !Array.isArray(d.doc) ? d.doc : null;
  let doc = null;
  let format;
  let pageCount;
  if (withDoc) {
    doc = sanitizeDoc(raw);
    format = doc.format;
    pageCount = doc.pages.length;
  } else {
    format = raw && typeof raw.format === 'string' && _hasOwn(FORMATS, raw.format) ? raw.format : DEFAULT_FORMAT;
    const pages = raw && Array.isArray(raw.pages)
      ? raw.pages.filter((p) => p && typeof p === 'object' && !Array.isArray(p))
      : [];
    pageCount = Math.max(1, Math.min(pages.length, LIMITS.maxPages));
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
  };
  if (withDoc) out.doc = doc;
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

/** Summaries for the Reports home, most recently edited first (no docs). */
async function listDesigns(workspaceId) {
  if (!_isId(workspaceId)) return [];
  const rows = await ReportDesign.find({ workspaceId })
    .select(SUMMARY_PROJECTION)
    .sort({ updatedAt: -1, _id: -1 })
    .lean();
  return rows.map((d) => serializeDesign(d));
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

async function createDesign({ workspaceId, organizationId = null, userId = null, name, templateKey = null, doc } = {}) {
  if (!_isId(workspaceId)) throw _error(400, 'Invalid workspace');
  const cleanName = _cleanName(name);
  if (!cleanName) throw _nameError();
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
    createdBy: userId || null,
    updatedBy: userId || null,
  });
  return serializeDesign(created.toObject(), { withDoc: true });
}

/**
 * The workspace's ONE "Use for monthly emails" design. Clears the others
 * first, then sets this one: of two racing calls the last set survives, so a
 * race leaves at most a second default (getDefaultDesignId picks the newest),
 * never none. No version bump and no updatedAt change on the others: the
 * flag is not a layout edit, and bumping would hand an open editor on another
 * design a false conflict.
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
}

/**
 * Optimistic-concurrency update. `version` must be the version the client
 * loaded: the write matches { _id, workspaceId, version } and increments it.
 * A stale version answers 409 with the current version (err.version); the
 * editor shows a reload banner instead of silently overwriting another tab.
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
  if ($set.name === undefined && $set.doc === undefined && body.isDefault === undefined) {
    throw _error(400, 'Nothing to update');
  }
  if (!_isId(workspaceId) || !_isId(designId)) throw _notFound();
  if (body.isDefault !== undefined) $set.isDefault = body.isDefault;
  $set.updatedBy = userId || null;

  if ($set.name === undefined && $set.doc === undefined) {
    // Flag only: no version filter, no $inc. This write is also the
    // existence check, and it runs BEFORE setDefault: setDefault clears the
    // other defaults first, so an id that is not in this workspace must
    // never reach it.
    const flagged = await ReportDesign.findOneAndUpdate(
      { _id: designId, workspaceId },
      { $set },
      { new: true }
    ).lean();
    if (!flagged) throw _notFound();
    if (body.isDefault === true) {
      await setDefault(workspaceId, designId);
      flagged.isDefault = true;
    }
    return serializeDesign(flagged, { withDoc: true });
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

  if (body.isDefault === true) {
    await setDefault(workspaceId, designId);
    updated.isDefault = true;
  }
  return serializeDesign(updated, { withDoc: true });
}

/** Deletes the design; returns { id, name, isDefault } of what was removed. */
async function deleteDesign(workspaceId, designId) {
  if (!_isId(workspaceId) || !_isId(designId)) throw _notFound();
  const removed = await ReportDesign.findOneAndDelete({ _id: designId, workspaceId })
    .select('name isDefault')
    .lean();
  if (!removed) throw _notFound();
  return { id: String(removed._id), name: removed.name, isDefault: removed.isDefault === true };
}

/**
 * Copy of a design in the same workspace: "<name> copy" (cut to nameMax),
 * never the monthly default, version 1. The design cap applies.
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
 * out. Every page name is blanked after sanitizing: the design name and the
 * page names are editor labels the public page never renders, so they stay
 * with the agency (review fix). '' is the default page name on both sides,
 * so rendering does not change. Tenant check: the design must live in the
 * share's workspace. null when missing.
 */
async function getDesignForShare(designId, workspaceId) {
  if (!_isId(designId) || !_isId(workspaceId)) return null;
  const d = await ReportDesign.findOne({ _id: designId, workspaceId }).select('doc').lean();
  if (!d) return null;
  const doc = sanitizeDoc(d.doc);
  doc.pages = doc.pages.map((p) => ({ ...p, name: '' }));
  return { doc };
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
  sanitizeDoc,
  docTooLarge,
  serializeDesign,
  listDesigns,
  getDesign,
  designExists,
  createDesign,
  updateDesign,
  setDefault,
  deleteDesign,
  duplicateDesign,
  getDefaultDesignId,
  getDesignForShare,
  getDesignFormat,
  // Exposed for unit tests.
  _uniqueId,
  _normalizeTheme,
};
